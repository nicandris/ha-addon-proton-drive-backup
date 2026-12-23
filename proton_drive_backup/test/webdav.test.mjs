/**
 * The WebDAV backup location over real HTTP, with a fake CLI that really stores
 * files. Requests are the ones Home Assistant's WebDAV integration sends.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const logged = [];
for (const m of ['debug', 'log', 'warn', 'error']) console[m] = (...a) => { logged.push(a.join(' ')); };

const base = await mkdtemp(join(tmpdir(), 'pdb-webdav-'));
const store = join(base, 'store');
const data = join(base, 'data');
Object.assign(process.env, {
    FAKE_STORE: store,
    DATA_DIR: data,
    STAGING_DIR: join(base, 'staging'),
    PROTON_DRIVE_BIN: fileURLToPath(new URL('./fixtures/fake-drive-store.mjs', import.meta.url)),
    SUPERVISOR_URL: 'http://127.0.0.1:1',
    WEBDAV_PORT: '0',
});
const o = await import('../src/orchestrator.mjs');
const { applyRecent, fileNameFor, isAuthorized, resetCache, startWebdavServer, stopWebdavServer } = await import('../src/webdav.mjs');

const folder = join(store, 'my-files', 'Home Assistant Backups');
await mkdir(data, { recursive: true });
await mkdir(folder, { recursive: true });
assert.equal(startWebdavServer(), null, 'not set up: nothing listens');
let password = await o.createLocation();
const server = startWebdavServer();
await new Promise((r) => server.once('listening', r));
const { port } = server.address();
after(async () => { stopWebdavServer(); await rm(base, { recursive: true, force: true }); });

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const dav = (method, path, { headers, ...opts } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Authorization: basic('proton', password), ...headers }, ...opts,
});
const hrefs = async () => {
    const r = await dav('PROPFIND', '/', { headers: { Depth: '1' } });
    assert.equal(r.status, 207);
    return [...(await r.text()).matchAll(/<D:href>(.*?)<\/D:href>/g)].map((m) => decodeURIComponent(m[1])).slice(1).sort();
};
/** HA's metadata of an automatic backup. */
const AUTO = JSON.stringify({ extra_metadata: { with_automatic_settings: true } });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Send a request, let its sender give up while the lock is held, then let it run. */
async function abandoned(method, path, body) {
    let release;
    const busy = o.whenIdle(() => new Promise((r) => { release = r; }));
    const abort = new AbortController();
    const request = dav(method, path, { body, signal: abort.signal }).catch(() => {});
    await pause(200);
    abort.abort();
    await request;
    await pause(100);
    release();
    await busy;
    await pause(400);
    await o.whenIdle(async () => {});
}
const calls = () => readFileSync(join(store, 'calls.log'), 'utf8').trim().split('\n');

beforeEach(async () => {
    await o.whenIdle(async () => {});
    delete process.env.PERMANENTLY_DELETE;
    for (const d of [folder, join(store, 'trash'), join(data, 'webdav-metadata')]) rmSync(d, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    for (const f of readdirSync(store).filter((n) => n.startsWith('fail-') || n.startsWith('refuse-'))) rmSync(join(store, f));
    await o.removeLocation();
    password = await o.createLocation();
    resetCache();
});

test('every request needs the username and password', async () => {
    for (const Authorization of ['', 'Bearer x', basic('proton', 'nope'), basic('proton', ''), basic('admin', password)]) {
        assert.equal((await dav('PROPFIND', '/', { headers: { Authorization } })).status, 401, Authorization);
        assert.equal((await dav('PUT', '/a.tar', { headers: { Authorization }, body: 'x' })).status, 401);
    }
    assert.equal(isAuthorized(basic('proton', ''), null), false, 'nothing opens a location that is off');
});

test('the password is random, stored only as a hash in a private file, and never logged', async () => {
    const saved = readFileSync(join(data, 'location.json'), 'utf8');
    assert.ok(password.length >= 32);
    assert.ok(!saved.includes(password));
    assert.equal(statSync(join(data, 'location.json')).mode & 0o777, 0o600);
    await dav('PROPFIND', '/', { headers: { Depth: '1' } });
    assert.ok(!logged.some((l) => l.includes(password) || l.includes(o.hashPassword(password))));
    assert.ok(!JSON.stringify([o.getLocation(), o.getRuntimeConfig(), o.getStatus()]).includes(o.hashPassword(password)));

    const old = password;
    password = await o.createLocation();
    assert.equal((await dav('PROPFIND', '/', { headers: { Authorization: basic('proton', old) } })).status, 401, 'replaced');
    assert.equal((await dav('PROPFIND', '/')).status, 207);
});

test('a backup makes the round trip: store, list, read, delete', async () => {
    const tar = Buffer.alloc(3_000_000, 'backup');
    assert.equal((await dav('PUT', '/Auto_1.tar', { body: tar })).status, 201);
    assert.equal(o.getLocation().active, false, 'an archive without metadata is not a stored backup yet');
    assert.equal((await dav('PUT', '/Auto_1.metadata.json', { body: AUTO })).status, 201);
    assert.equal(o.getLocation().active, true);
    assert.deepEqual(readFileSync(join(folder, 'Auto_1.tar')), tar);

    assert.deepEqual(await hrefs(), ['/Auto_1.metadata.json', '/Auto_1.tar']);
    assert.deepEqual(await (await dav('GET', '/Auto_1.metadata.json')).json(), JSON.parse(AUTO));
    assert.deepEqual(Buffer.from(await (await dav('GET', '/Auto_1.tar')).arrayBuffer()), tar);

    assert.equal((await dav('DELETE', '/Auto_1.tar')).status, 204);
    assert.equal((await dav('DELETE', '/Auto_1.metadata.json')).status, 204);
    assert.deepEqual(await hrefs(), []);
    assert.equal(readdirSync(join(store, 'trash')).length, 2);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(readdirSync(join(base, 'staging', 'webdav')), [], 'nothing left staged');
});

test('deleting something already gone succeeds, so HA can finish a half-done delete', async () => {
    assert.equal((await dav('DELETE', '/gone.tar')).status, 204);
});

test('permanently_delete also empties it from the trash', async () => {
    process.env.PERMANENTLY_DELETE = 'true';
    await dav('PUT', '/x.tar', { body: 'x' });
    assert.equal((await dav('DELETE', '/x.tar')).status, 204);
    await o.whenIdle(async () => {});
    assert.deepEqual(readdirSync(join(store, 'trash')), []);
});

test('a failed upload is reported and does not switch the mirror off', async () => {
    writeFileSync(join(store, 'fail-upload'), '');
    assert.equal((await dav('PUT', '/x.tar', { body: 'x' })).status, 502);
    assert.equal((await dav('PUT', '/x.metadata.json', { body: '{}' })).status, 502);
    assert.equal(o.getLocation().active, false);
    rmSync(join(store, 'fail-upload'));
    assert.deepEqual(await hrefs(), []);
});

test('an archive cut off half-way is never uploaded', async () => {
    const socket = connect(port, '127.0.0.1');
    socket.write(`PUT /cut.tar HTTP/1.1\r\nHost: x\r\nAuthorization: ${basic('proton', password)}\r\nContent-Length: 1000\r\n\r\nonly this`);
    await new Promise((r) => setTimeout(r, 200));
    socket.destroy();
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(readdirSync(folder), []);
    assert.deepEqual(readdirSync(join(base, 'staging', 'webdav')), []);
});

test('metadata without its archive does not switch the mirror off', async () => {
    assert.equal((await dav('PUT', '/lonely.metadata.json', { body: AUTO })).status, 201);
    assert.equal(o.getLocation().active, false);
});

test('an archive whose sender left while it waited for its turn is skipped', async () => {
    await abandoned('PUT', '/late.tar', 'x');
    assert.deepEqual(readdirSync(folder), []);
});

test('metadata is stored even if HA stopped waiting, so its archive is never orphaned', async () => {
    await dav('PUT', '/a.tar', { body: 'x' });
    await abandoned('PUT', '/a.metadata.json', AUTO);
    assert.deepEqual(await hrefs(), ['/a.metadata.json', '/a.tar']);
});

test('a delete HA gave up on does not run later', async () => {
    await dav('PUT', '/a.tar', { body: 'x' });
    await dav('PUT', '/a.metadata.json', { body: AUTO });
    await abandoned('DELETE', '/a.tar');
    assert.equal((await dav('GET', '/a.tar')).status, 200);
});

test('an archive left without metadata shows up in the panel, and can be deleted there', async () => {
    const orphan = 'Automatic_backup_2026.12.3_2026-12-23_14.57_24219353.tar';
    const whole = 'Automatic_backup_2026.12.3_2026-12-24_14.57_24219353';
    for (const n of [orphan, `${whole}.tar`, `${whole}.metadata.json`, 'my photos.tar']) writeFileSync(join(folder, n), 'x');
    assert.deepEqual((await o.listProtonBackups()).map((b) => [b.name, b.incomplete]), [[orphan, true]]);
    await o.deleteProtonBackup(orphan);
    assert.ok(!readdirSync(folder).includes(orphan));
});

test('metadata whose archive is gone is not listed', async () => {
    writeFileSync(join(folder, 'half.metadata.json'), AUTO);
    assert.deepEqual(await hrefs(), []);
});

test('a delete Proton refuses is an error', async () => {
    await dav('PUT', '/a.tar', { body: 'x' });
    writeFileSync(join(store, 'refuse-trash'), '');
    assert.equal((await dav('DELETE', '/a.tar')).status, 502);
    assert.deepEqual(await hrefs(), ['/a.tar']);
});

test('a delete does not trust an old listing', async () => {
    await hrefs();
    writeFileSync(join(folder, 'new.tar'), 'x');
    assert.equal((await dav('DELETE', '/new.tar')).status, 204);
    assert.deepEqual(readdirSync(folder), []);
});

test('a wrong password on a big upload is still answered with 401', async () => {
    const r = await dav('PUT', '/a.tar', { headers: { Authorization: basic('proton', 'old') }, body: Buffer.alloc(30_000_000) });
    assert.equal(r.status, 401);
});

test('a backup made by hand does not switch the mirror off', async () => {
    await dav('PUT', '/a.tar', { body: 'x' });
    await dav('PUT', '/a.metadata.json', { body: '{"extra_metadata":{"with_automatic_settings":false}}' });
    assert.equal(o.getLocation().active, false);
});

test('HA in charge but no automatic backup for over 8 days is reported', async () => {
    await o.activateLocation();
    await o.runSync();
    assert.equal(o.getStatus().lastError, null);
    const file = join(data, 'location.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), lastStored: Date.now() - 9 * 86400e3 }));
    await o.loadLocation();
    await o.runSync();
    assert.match(o.getStatus().lastError, /over 8 days/);
});

test('after a change of drive_folder only the new folder is listed', async () => {
    await hrefs();
    await dav('PUT', '/old.tar', { body: 'x' });
    process.env.DRIVE_FOLDER = 'Elsewhere';
    try {
        assert.deepEqual(await hrefs(), []);
    } finally {
        delete process.env.DRIVE_FOLDER;
    }
    assert.deepEqual(await hrefs(), ['/old.tar']);
});

test('a failed listing is an error, never an empty list', async () => {
    writeFileSync(join(store, 'fail-list'), '');
    assert.equal((await dav('PROPFIND', '/', { headers: { Depth: '1' } })).status, 502);
});

test('after a reinstall all metadata is fetched in one CLI call', async () => {
    for (const n of [1, 2, 3]) {
        writeFileSync(join(folder, `b${n}.tar`), 'x');
        writeFileSync(join(folder, `b${n}.metadata.json`), `{"n":${n}}`);
    }
    writeFileSync(join(folder, 'my notes.txt'), 'mine');
    const before = calls().length;
    assert.equal((await hrefs()).length, 6, 'other files are not shown');
    assert.deepEqual(await (await dav('GET', '/b3.metadata.json')).json(), { n: 3 });
    assert.equal(calls().slice(before).filter((c) => c.startsWith('download')).length, 1);
});

test('a listing is still answered while an upload holds the lock', async () => {
    await dav('PUT', '/a.tar', { body: 'x' });
    await hrefs(); // a full listing is now cached
    let release;
    const busy = o.whenIdle(() => new Promise((r) => { release = r; }));
    assert.deepEqual(await hrefs(), ['/a.tar']);
    release();
    await busy;
});

test('once HA is in charge the mirror stands down, also after a restart; turning it off brings it back', async () => {
    await dav('PUT', '/a.tar', { body: 'x' });
    await dav('PUT', '/a.metadata.json', { body: AUTO });
    const before = calls().length;
    await o.runSync(); // would fail on the unreachable Supervisor if it mirrored
    assert.equal(o.getStatus().lastError, null);
    assert.ok(!calls().slice(before).some((c) => /^(list|upload|trash)/.test(c)));
    await assert.rejects(o.pruneHALocalNow(), /Home Assistant manages/);

    assert.equal((await o.loadLocation()).active, true, 'survives a restart');
    await o.createLocation();
    assert.equal(o.getLocation().active, true, 'a new password does not restart the mirror');
    await o.removeLocation();
    assert.equal(await o.loadLocation(), null);
    await o.runSync();
    assert.ok(o.getStatus().lastError, 'the mirror runs again (and finds no Supervisor here)');
});

test('fileNameFor maps awkward names to one safe filename and refuses the rest', () => {
    assert.equal(fileNameFor('/a%20b%3A%5Bc%5D%2Fd.tar'), 'a b__c__d.tar');
    assert.equal(fileNameFor('/%2E%2E/%2E%2E/etc.tar'), '.._.._etc.tar');
    for (const bad of ['/', '/x.txt', '/.tar', '/%zz.tar', `/${'a'.repeat(300)}.tar`, `/${'a'.repeat(249)}.tar`]) assert.equal(fileNameFor(bad), null, bad);
});

test('applyRecent: our own changes outrank a lagging listing, but only for a while', () => {
    const e = { size: 1 };
    const recent = () => new Map([['new.tar', { at: 1000, entry: e }], ['old.tar', { at: 1000, entry: null }]]);
    assert.deepEqual([...applyRecent(new Map([['old.tar', e]]), recent(), 2000).keys()], ['new.tar']);
    assert.deepEqual([...applyRecent(new Map([['old.tar', e]]), recent(), 1e9).keys()], ['old.tar']);
});
