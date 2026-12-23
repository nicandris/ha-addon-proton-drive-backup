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
const calls = () => readFileSync(join(store, 'calls.log'), 'utf8').trim().split('\n');

beforeEach(async () => {
    await o.whenIdle(async () => {});
    delete process.env.PERMANENTLY_DELETE;
    for (const d of [folder, join(store, 'trash'), join(data, 'webdav-metadata')]) rmSync(d, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    for (const f of readdirSync(store).filter((n) => n.startsWith('fail-'))) rmSync(join(store, f));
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
    assert.equal((await dav('PUT', '/Auto_1.metadata.json', { body: '{"a":1}' })).status, 201);
    assert.equal(o.getLocation().active, true);
    assert.deepEqual(readFileSync(join(folder, 'Auto_1.tar')), tar);

    assert.deepEqual(await hrefs(), ['/Auto_1.metadata.json', '/Auto_1.tar']);
    assert.deepEqual(await (await dav('GET', '/Auto_1.metadata.json')).json(), { a: 1 });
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
    assert.equal((await dav('PUT', '/lonely.metadata.json', { body: '{}' })).status, 201);
    assert.equal(o.getLocation().active, false);
});

test('an upload whose sender left while it waited for its turn is skipped', async () => {
    let release;
    const busy = o.whenIdle(() => new Promise((r) => { release = r; }));
    const abort = new AbortController();
    const put = dav('PUT', '/late.tar', { body: 'x', signal: abort.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    abort.abort();
    await put;
    await new Promise((r) => setTimeout(r, 100));
    release();
    await busy;
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(readdirSync(folder), []);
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
    await dav('PUT', '/a.metadata.json', { body: '{}' });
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
    for (const bad of ['/', '/x.txt', '/.tar', '/%zz.tar', `/${'a'.repeat(300)}.tar`]) assert.equal(fileNameFor(bad), null, bad);
});

test('applyRecent: our own changes outrank a lagging listing, but only for a while', () => {
    const e = { size: 1 };
    const recent = () => new Map([['new.tar', { at: 1000, entry: e }], ['old.tar', { at: 1000, entry: null }]]);
    assert.deepEqual([...applyRecent(new Map([['old.tar', e]]), recent(), 2000).keys()], ['new.tar']);
    assert.deepEqual([...applyRecent(new Map([['old.tar', e]]), recent(), 1e9).keys()], ['old.tar']);
});
