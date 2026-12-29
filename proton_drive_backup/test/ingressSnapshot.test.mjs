/**
 * The panel's cached snapshot, end to end: real ingress + orchestrator + CLI wrapper
 * against a fake Proton Drive that stores files (and takes 200 ms per call).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

for (const k of ['debug', 'log', 'warn', 'error']) console[k] = () => {};

const store = mkdtempSync(join(tmpdir(), 'pdb-snap-'));
const folder = join(store, 'my-files', 'B');
mkdirSync(folder, { recursive: true });
const NAMES = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map((s) => `Automatic backup (${s}).tar`);
for (const n of NAMES) writeFileSync(join(folder, n), 'x');
const cliPath = fileURLToPath(new URL('./fixtures/fake-drive-store.mjs', import.meta.url));
chmodSync(cliPath, 0o755);

let base;
let server;
let supervisor;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const status = async () => (await fetch(`${base}/api/status`)).json();
const post = (path, body) => fetch(base + path, { method: 'POST', body: body && JSON.stringify(body) });
const calls = () => readFileSync(join(store, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean);
const names = (s) => s.backups.map((b) => b.name).sort();
async function settled() {
    for (let i = 0; i < 100; i++) {
        const s = await status();
        if (!s.pending && !s.refreshing) return s;
        await sleep(50);
    }
    throw new Error('the snapshot never settled');
}

before(async () => {
    supervisor = createServer((q, r) => r.end(JSON.stringify({ result: 'ok', data: { backups: [] } }))).listen(0);
    await new Promise((r) => supervisor.once('listening', r));
    Object.assign(process.env, {
        SUPERVISOR_URL: `http://127.0.0.1:${supervisor.address().port}`, PROTON_DRIVE_BIN: cliPath,
        FAKE_STORE: store, FAKE_DELAY_MS: '200', DRIVE_FOLDER: 'B', DATA_DIR: store, PORT: '0',
    });
    server = (await import('../src/ingress.mjs')).startIngressServer();
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    for (const s of [server, supervisor]) { s.closeAllConnections?.(); s.close(); }
    rmSync(store, { recursive: true, force: true });
});

test('an idle panel lists once and does not ask again', async () => {
    assert.deepEqual(names(await settled()), NAMES);
    const before = calls().length;
    for (let i = 0; i < 5; i++) await status();
    await post('/api/clear-error');
    await status();
    await sleep(300);
    assert.equal(calls().length, before);
    assert.deepEqual(calls().filter((c) => c.startsWith('list')), ['list B']);
    assert.equal(calls().includes('info my-files'), false, 'a working listing needs no session check');
});

test('a deleted backup is gone at once, stays gone, and the rest stays visible', async () => {
    await post('/api/settings', { keepAppInProton: 11 }); // invalidates
    await status(); // starts a listing that still holds the backup
    await sleep(50);
    assert.equal((await post('/api/delete', { name: NAMES[0] })).status, 200);
    for (let i = 0; i < 12; i++) {
        const s = await status();
        assert.equal(s.pending, false);
        assert.deepEqual(names(s), NAMES.slice(1));
        await sleep(50);
    }
});

test('a failed listing shows an error and keeps the last known list', async () => {
    writeFileSync(join(store, 'fail-list'), '');
    await post('/api/settings', { keepAppInProton: 12 });
    let s = await settled();
    assert.equal(s.connected, true);
    assert.match(s.lastError || '', /list .* failed/);
    assert.deepEqual(names(s), NAMES.slice(1));
    rmSync(join(store, 'fail-list'));
    await post('/api/settings', { keepAppInProton: 13 });
    s = await settled();
    assert.equal(s.lastError, null);
});

test('a failed sign-out is reported', async () => {
    writeFileSync(join(store, 'fail-logout'), '');
    const r = await post('/api/disconnect');
    assert.equal(r.status, 500);
    assert.match((await r.json()).error, /logout failed/);
    rmSync(join(store, 'fail-logout'));
    assert.equal((await post('/api/disconnect')).status, 200);
});

test('Disconnect ends a sign-in that is waiting for the browser', async () => {
    writeFileSync(join(store, 'hang-login'), '');
    await post('/api/connect');
    await sleep(300);
    assert.equal((await status()).loginInProgress, true);
    assert.equal((await post('/api/disconnect')).status, 200);
    const s = await status();
    assert.equal(s.loginInProgress, false);
    assert.equal(s.loginError, null, 'ending it on purpose is not an error');
    rmSync(join(store, 'hang-login'));
});
