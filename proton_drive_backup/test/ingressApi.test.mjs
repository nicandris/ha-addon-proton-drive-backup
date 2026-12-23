/**
 * Ingress HTTP endpoint tests — previously untested entirely, so the traversal
 * rejections, the settings validation and the status shape were only ever verified
 * by hand.
 *
 * The server is started on port 0 (`PORT=0`) and driven with real HTTP. `/api/status`
 * is answered from the cache without blocking (stale-while-revalidate, 0.4.7), so
 * these tests don't need the Proton CLI or a Supervisor to be reachable.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

console.debug = () => {};
console.log = () => {};
console.warn = () => {};
console.error = () => {};

process.env.PORT = '0';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pdb-ingress-'));
process.env.WEBDAV_PORT = '0';
process.env.PROTON_DRIVE_BIN = '/nonexistent-proton-drive'; // never resolves; must not hang a request
process.env.SUPERVISOR_URL = 'http://127.0.0.1:1';          // refused; must not hang a request

const { startIngressServer, isAllowedClient } = await import('../src/ingress.mjs');

let base;
let server;

before(async () => {
    server = startIngressServer();
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server.closeAllConnections?.();
    server.close();
    rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
});

test('GET / serves the page', async () => {
    const r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.ok(html.includes('Proton Drive Backup'));
});

test('GET /api/status answers immediately with the documented shape', async () => {
    const t0 = Date.now();
    const r = await fetch(`${base}/api/status`);
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 200);
    const s = await r.json();
    // Must not block on the CLI/Supervisor (both unreachable here).
    assert.ok(elapsed < 1000, `status took ${elapsed}ms — it must not block`);
    for (const k of ['status', 'pending', 'connected', 'needsLogin', 'logLevel', 'schedule',
                     'settings', 'lastSync', 'nextSyncEpoch', 'syncing', 'backups']) {
        assert.ok(k in s, `missing key ${k}`);
    }
    assert.ok(Array.isArray(s.backups));
    // The password must never leave the process.
    assert.equal('backupPassword' in s.settings, false);
    assert.equal(typeof s.settings.backupPasswordSet, 'boolean');
});

test('unknown routes 404 as JSON', async () => {
    const r = await fetch(`${base}/api/nope`);
    assert.equal(r.status, 404);
    assert.equal((await r.json()).ok, false);
});

test('delete/restore require a name', async () => {
    for (const p of ['/api/delete', '/api/restore']) {
        const r = await post(p, {});
        assert.equal(r.status, 400, p);
        assert.match((await r.json()).error, /name required/i);
    }
});

test('delete/restore reject traversal and non-.tar names', async () => {
    const payloads = ['../../etc/passwd.tar', 'a/b.tar', '..', 'x.txt', '/abs/path.tar', './x.tar'];
    for (const p of ['/api/delete', '/api/restore']) {
        for (const name of payloads) {
            const r = await post(p, { name });
            assert.equal(r.status, 400, `${p} accepted ${name}`);
            assert.match((await r.json()).error, /invalid backup name/i, `${p} ${name}`);
        }
    }
});

test('POST /api/settings rejects invalid values and the backup password', async () => {
    const cases = [
        [{ keepAppInProton: -1 }, /whole number/],
        [{ keepAppInProton: 1.5 }, /whole number/],
        [{ backupPassword: 'secret' }, /not an editable setting/],
        [{ driveFolder: '' }, /must not be empty/],
        [{ driveFolder: '../escape' }, /relative path/],
        [{}, /no settings supplied/],
    ];
    for (const [body, re] of cases) {
        const r = await post('/api/settings', body);
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.match((await r.json()).error, re, JSON.stringify(body));
    }
});

test('POST /api/log-level validates, and a good value takes effect', async () => {
    const bad = await post('/api/log-level', { level: 'bogus' });
    assert.equal(bad.status, 400);
    const ok = await post('/api/log-level', { level: 'debug' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).level, 'debug');
    // Every level HA offers must be accepted here too (0.4.1 crash-loop lesson).
    for (const level of ['trace', 'notice', 'fatal', 'warning', 'error', 'info']) {
        const r = await post('/api/log-level', { level });
        assert.equal(r.status, 200, `HA level ${level} rejected`);
    }
    await post('/api/log-level', { level: 'error' }); // quiet again
});

test('POST /api/clear-error is accepted and clears', async () => {
    const r = await post('/api/clear-error');
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
    const s = await (await fetch(`${base}/api/status`)).json();
    assert.equal(s.lastError, null);
});

test('sync-now / create-backup return immediately rather than blocking on the CLI', async () => {
    for (const p of ['/api/sync-now', '/api/create-backup']) {
        const t0 = Date.now();
        const r = await post(p);
        // 409 = the first call's sync is still running: also an immediate answer.
        assert.ok([200, 409].includes(r.status), `${p}: ${r.status}`);
        assert.ok(Date.now() - t0 < 1000, `${p} blocked`);
    }
});

test('only the HA ingress proxy (and loopback) may call the server', () => {
    assert.equal(isAllowedClient('172.30.32.2'), true);
    assert.equal(isAllowedClient('::ffff:172.30.32.2'), true);
    assert.equal(isAllowedClient('127.0.0.1'), true);
    assert.equal(isAllowedClient('::1'), true);
    // Any other container on the hassio network.
    assert.equal(isAllowedClient('172.30.33.5'), false);
    assert.equal(isAllowedClient('::ffff:172.30.32.1'), false);
    assert.equal(isAllowedClient(undefined), false);
});

test('a request from another host is refused before any route runs', async (t) => {
    // Reach the server over a non-loopback interface so the source address is
    // not 127.0.0.1 — the way another add-on container would.
    const lan = Object.values(networkInterfaces()).flat()
        .find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!lan) { t.skip('no non-loopback IPv4 interface'); return; }
    const url = `http://${lan.address}:${server.address().port}`;
    let r;
    try {
        r = await fetch(`${url}/api/connect`, { method: 'POST' });
    } catch (err) {
        // Some sandboxes drop self-connections over a LAN address.
        t.skip(`cannot reach own LAN address (${err.cause?.message || err.message})`);
        return;
    }
    assert.equal(r.status, 403);
    const s = await fetch(`${url}/api/status`);
    assert.equal(s.status, 403, 'status (and its loginUrl) must not leak either');
});

test('P22: an oversized request body is refused with 413', async () => {
    const r = await post('/api/settings', { driveFolder: 'x'.repeat(100 * 1024) });
    assert.equal(r.status, 413);
    assert.equal((await r.json()).ok, false);
});

test('backup location: password returned once, actions refused while HA is in charge, off again', async () => {
    const orchestrator = await import('../src/orchestrator.mjs');
    const location = async () => (await (await fetch(`${base}/api/status`)).json()).location;
    assert.equal(await location(), null);

    const r = await post('/api/location/create');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const { password } = await r.json();
    assert.ok(password.length >= 32);
    const status = await (await fetch(`${base}/api/status`)).text();
    assert.ok(!status.includes(password) && !status.includes(orchestrator.hashPassword(password)));
    assert.equal((await location()).active, false);

    await orchestrator.activateLocation();
    for (const action of ['create-backup', 'sync-now', 'prune-ha']) {
        assert.equal((await post(`/api/${action}`)).status, 409, action);
    }
    assert.equal((await post('/api/location/remove')).status, 200);
    assert.equal(await location(), null);
});
