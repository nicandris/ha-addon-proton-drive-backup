/**
 * Tests for the proton-drive CLI wrapper. We point PROTON_DRIVE_BIN at a fake
 * binary (test/fixtures/fake-proton-drive.mjs) and drive scenarios via FAKE_*
 * env vars, so these exercise the REAL spawn/parse code paths — no mocking.
 *
 * protonCli reads its binary path once at import, so env must be set before the
 * dynamic import below, and per-test behaviour comes from env vars that
 * run()/login() pass through to the child process.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chmodSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fixtures', 'fake-proton-drive.mjs');
chmodSync(FAKE, 0o755); // ensure executable regardless of checkout perms

process.env.PROTON_DRIVE_BIN = FAKE;
// Silence the module's debug/warn chatter during tests.
console.debug = () => {};
console.warn = () => {};

const cli = await import('../src/protonCli.mjs');

// Reset the FAKE_* knobs between tests so they don't leak.
function clearFake() {
    for (const k of Object.keys(process.env)) if (k.startsWith('FAKE_')) delete process.env[k];
}

test('run() resolves (never rejects) on a nonzero exit', async () => {
    clearFake();
    process.env.FAKE_EXIT = '3';
    process.env.FAKE_STDERR = 'boom';
    const res = await cli.run(['whatever']);
    assert.equal(res.code, 3);
    assert.match(res.stderr, /boom/);
});

test('run() returns 124 when it times out (SIGKILL)', async () => {
    clearFake();
    process.env.FAKE_SLEEP_MS = '5000'; // fake hangs 5s
    const res = await cli.run(['slow'], { timeoutMs: 200 });
    assert.equal(res.code, 124);
    assert.match(res.stderr, /timeout/);
});

test('run() with timeoutMs<=0 disables the timer', async () => {
    clearFake();
    process.env.FAKE_EXIT = '0';
    const res = await cli.run(['noop'], { timeoutMs: 0 });
    assert.equal(res.code, 0);
});

test('isConnected() true on info exit 0, false otherwise', async () => {
    clearFake();
    process.env.FAKE_INFO_CODE = '0';
    assert.equal(await cli.isConnected(), true);
    process.env.FAKE_INFO_CODE = '1';
    assert.equal(await cli.isConnected(), false);
});

test('login() surfaces the sign-in URL and resolves ok on exit 0', async () => {
    clearFake();
    const url = 'https://account.proton.me/desktop/login?app=drive#payload=abc123:cli-drive';
    process.env.FAKE_LOGIN_URL = url;
    process.env.FAKE_LOGIN_CODE = '0';
    let seen = null;
    const res = await cli.login({ onUrl: (u) => { seen = u; }, timeoutMs: 10000 });
    assert.deepEqual(res, { ok: true });
    assert.equal(seen, url);
});

test('login() resolves {ok:false, error} on nonzero exit', async () => {
    clearFake();
    process.env.FAKE_LOGIN_URL = ''; // no URL emitted
    process.env.FAKE_LOGIN_CODE = '7';
    process.env.FAKE_LOGIN_STDERR = 'sign-in rejected';
    const res = await cli.login({ onUrl: () => {}, timeoutMs: 10000 });
    assert.equal(res.ok, false);
    assert.match(res.error, /sign-in rejected|7/);
});

// --- list(): the explicitly-unverified JSON shape. Parse defensively. ---

test('P22: a failed login never puts the sign-in URL in its error text', async () => {
    clearFake();
    process.env.FAKE_LOGIN_CODE = '1';
    process.env.FAKE_LOGIN_STDERR = 'session expired';
    const r = await cli.login({ onUrl: () => {} });
    assert.equal(r.ok, false);
    assert.match(r.error, /session expired/);
    assert.doesNotMatch(r.error, /account\.proton\.me/);
    assert.match(r.error, /<sign-in link>/);
});

test('list() parses a bare array', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([
        { name: 'a.tar', type: 'file', uid: 'U1', size: 10 },
        { name: 'sub', type: 'folder' },
    ]);
    const r = await cli.list('/my-files/x');
    assert.equal(r.length, 2);
    assert.deepEqual(r[0], { name: 'a.tar', type: 'file', uid: 'U1', size: 10, date: undefined });
});

test('list() tolerates a nested array under items/entries/data/children', async () => {
    for (const key of ['items', 'entries', 'data', 'children']) {
        clearFake();
        process.env.FAKE_LIST_JSON = JSON.stringify({ [key]: [{ name: `${key}.tar` }] });
        const r = await cli.list('/my-files/x');
        assert.equal(r.length, 1, `key=${key}`);
        assert.equal(r[0].name, `${key}.tar`, `key=${key}`);
    }
});

test('list() tolerates capitalised field names', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([{ Name: 'B.tar', Type: 'file', Size: 5 }]);
    const r = await cli.list('/my-files/x');
    assert.equal(r[0].name, 'B.tar');
    assert.equal(r[0].size, 5);
});

test('list() finds the first array value in an unknown-shaped object', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify({ meta: 1, nodes: [{ name: 'C.tar' }] });
    const r = await cli.list('/my-files/x');
    assert.equal(r[0].name, 'C.tar');
});

test('list() drops entries without a name', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([{ name: 'ok.tar' }, { type: 'file' }, {}]);
    const r = await cli.list('/my-files/x');
    assert.deepEqual(r.map((e) => e.name), ['ok.tar']);
});

test('list() extracts name from a Result object and size from activeRevision (real Proton shape)', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([
        {
            uid: 'u1',
            name: { ok: true, value: 'Proton Drive Backup 2026-07-24T13:14:45.098Z.tar' },
            type: 'file',
            activeRevision: { ok: true, value: { claimedSize: 4096 } },
        },
    ]);
    const r = await cli.list('/my-files/x');
    assert.equal(r.length, 1);
    assert.deepEqual(r[0], {
        name: 'Proton Drive Backup 2026-07-24T13:14:45.098Z.tar',
        type: 'file',
        uid: 'u1',
        size: 4096,
        date: undefined,
    });
});

test('list() extracts date from modificationTime, falling back to creationTime', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([
        {
            name: { ok: true, value: 'A (s1).tar' },
            type: 'file',
            activeRevision: { ok: true, value: { claimedSize: 10 } },
            modificationTime: '2026-07-24T03:00:00.000Z',
            creationTime: '2026-07-24T01:00:00.000Z',
        },
        {
            name: { ok: true, value: 'B (s2).tar' },
            type: 'file',
            creationTime: '2026-07-24T02:00:00.000Z', // no modificationTime → fall back
        },
        {
            name: { ok: true, value: 'C (s3).tar' },
            type: 'file', // neither timestamp → undefined
        },
    ]);
    const r = await cli.list('/my-files/x');
    assert.equal(r.find((e) => e.name === 'A (s1).tar').date, '2026-07-24T03:00:00.000Z');
    assert.equal(r.find((e) => e.name === 'B (s2).tar').date, '2026-07-24T02:00:00.000Z');
    assert.equal(r.find((e) => e.name === 'C (s3).tar').date, undefined);
});

test('list() drops entries whose name Result failed (ok:false)', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([
        { name: { ok: false, error: { code: 1 } }, type: 'file' },
        { name: { ok: true, value: 'ok.tar' }, type: 'file' },
    ]);
    const r = await cli.list('/my-files/x');
    assert.deepEqual(r.map((e) => e.name), ['ok.tar']);
});

test('list() coerces an array of bare filename strings', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify(['a.tar', 'b.tar']);
    const r = await cli.list('/my-files/x');
    assert.deepEqual(r.map((e) => e.name), ['a.tar', 'b.tar']);
});

test('list() drops entries whose name is not a string', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([{ name: 123 }, { name: { nested: 1 } }, { name: 'ok.tar' }]);
    const r = await cli.list('/my-files/x');
    assert.deepEqual(r.map((e) => e.name), ['ok.tar']);
});

test('listStrict() reads a listing bigger than the output cap, names intact', async () => {
    clearFake();
    process.env.FAKE_LIST_COUNT = '600'; // ~600 KB, like a large folder or a full /trash
    const entries = await cli.listStrict('/my-files/x');
    assert.equal(entries.length, 600);
    assert.ok(entries.every((e, i) => e.name === `Αντίγραφο ${i}.tar`));
});

test('list() returns [] on invalid JSON', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = 'not json at all {';
    assert.deepEqual(await cli.list('/my-files/x'), []);
});

test('list() returns [] on a nonzero exit (e.g. not logged in)', async () => {
    clearFake();
    process.env.FAKE_LIST_CODE = '1';
    assert.deepEqual(await cli.list('/my-files/x'), []);
});

// --- H3: strict vs lenient list. A false-empty listing must not look like
// "nothing is mirrored" to the sync path (that re-uploaded everything). ---

test('listStrict() THROWS on a nonzero exit instead of returning []', async () => {
    clearFake();
    process.env.FAKE_LIST_CODE = '1';
    await assert.rejects(() => cli.listStrict('/my-files/x'), /list "\/my-files\/x" failed.*login/is);
    await assert.rejects(() => cli.list('/my-files/x', { strict: true }), /failed/);
});

test('listStrict() THROWS on unparseable output and on a non-array shape', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = 'not json at all {';
    await assert.rejects(() => cli.listStrict('/my-files/x'), /JSON parse failed/);
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify({ meta: 1, nested: { a: 2 } }); // no array anywhere
    await assert.rejects(() => cli.listStrict('/my-files/x'), /unexpected schema/);
});

test('P20: listStrict() refuses the loose shapes the lenient list() tolerates', async () => {
    for (const json of [
        { items: [{ name: 'a (s1).tar' }] },            // wrapped array
        { errors: [], nodes: [{ name: 'a (s1).tar' }] }, // "first array" would be errors: []
        ['a (s1).tar'],                                   // bare strings
    ]) {
        clearFake();
        process.env.FAKE_LIST_JSON = JSON.stringify(json);
        await assert.rejects(() => cli.listStrict('/my-files/x'), /unexpected schema/, JSON.stringify(json));
        assert.ok(Array.isArray(await cli.list('/my-files/x')), 'lenient list still tolerates it');
    }
});

test('listStrict() returns the parsed entries on success (incl. a genuinely empty folder)', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([{ name: { ok: true, value: 'a (s1).tar' }, activeRevision: { ok: true, value: { claimedSize: 7 } } }]);
    const r = await cli.listStrict('/my-files/x');
    assert.deepEqual(r.map((e) => [e.name, e.size]), [['a (s1).tar', 7]]);
    clearFake();
    process.env.FAKE_LIST_JSON = '[]'; // empty folder is NOT an error
    assert.deepEqual(await cli.listStrict('/my-files/x'), []);
});

// --- 0.4.12: a size that moved must still be found. Unknown sizes verify
// nothing, so every backup gets re-uploaded on every sync. ---

test('list() finds the size wherever the CLI puts it', async () => {
    const shapes = {
        'activeRevision Result + claimedSize (0.6.x)': { name: 'a.tar', activeRevision: { ok: true, value: { claimedSize: 11 } } },
        'activeRevision Result + size': { name: 'a.tar', activeRevision: { ok: true, value: { size: 11 } } },
        'activeRevision unwrapped': { name: 'a.tar', activeRevision: { size: 11 } },
        'flat size': { name: 'a.tar', size: 11 },
        'flat sizeBytes': { name: 'a.tar', sizeBytes: 11 },
        'Result-wrapped size': { name: 'a.tar', size: { ok: true, value: 11 } },
        'numeric string': { name: 'a.tar', size: '11' },
    };
    for (const [label, entry] of Object.entries(shapes)) {
        clearFake();
        process.env.FAKE_LIST_JSON = JSON.stringify([entry]);
        const [got] = await cli.list('/my-files/x');
        assert.equal(got.size, 11, `size not found for: ${label}`);
    }
});

test('list() reports no size rather than 0 when the payload has none', async () => {
    clearFake();
    process.env.FAKE_LIST_JSON = JSON.stringify([{ name: 'folder', type: 'folder' }]);
    const [got] = await cli.list('/my-files/x');
    // undefined (= "unverified", re-upload) is safe; 0 would falsely match a
    // 0-byte expectation and could justify deleting a local backup.
    assert.equal(got.size, undefined);
});

// --- 0.4.10: a failure must SAY why. Two ways the reason went missing. ---

test('a CLI error reports BOTH streams, not just stderr', async () => {
    clearFake();
    process.env.FAKE_LIST_CODE = '1';
    process.env.FAKE_LIST_STDERR = '===============================================';
    process.env.FAKE_LIST_STDOUT = 'Error: node 42 could not be decrypted';
    // The banner alone (old `stderr || stdout`) said nothing at all.
    await assert.rejects(() => cli.listStrict('/my-files/x'), /could not be decrypted/);
});

test('a signal-killed CLI is reported as killed, not as a plain exit 1', async () => {
    clearFake();
    process.env.FAKE_LIST_SIGKILL = '1';
    const res = await cli.run(['filesystem', 'list', '/my-files/x', '-j']);
    assert.notEqual(res.code, 1, 'an OOM kill must not masquerade as an ordinary exit 1');
    assert.match(res.stderr, /killed by SIGKILL/);
    await assert.rejects(() => cli.listStrict('/my-files/x'), /out-of-memory/);
});

// --- #54: decided by exit code, never by the (localised) error text ---
// Tests based on the ones contributed by @Ayuus in #54.

test('ensureFolder uses an existing folder without creating it (any account language)', async () => {
    clearFake();
    process.env.FAKE_INFO_CODE = '0'; // the folder is there
    // A create would fail with the real Dutch "already exists" — it must not be attempted.
    process.env.FAKE_CREATE_CODE = '1';
    process.env.FAKE_CREATE_MSG = 'Er bestaat reeds een bestand of map met deze naam';
    assert.equal(await cli.ensureFolder('/my-files/Home Assistant Backups'), '/my-files/Home Assistant Backups');
});

test('ensureFolder creates a missing folder', async () => {
    clearFake();
    process.env.FAKE_INFO_CODE = '1'; // not there yet
    process.env.FAKE_CREATE_CODE = '0';
    assert.equal(await cli.ensureFolder('/my-files/Backups'), '/my-files/Backups');
});

test('ensureFolder fails with the CLI error when a missing folder cannot be created', async () => {
    clearFake();
    process.env.FAKE_INFO_CODE = '1';
    process.env.FAKE_CREATE_CODE = '1';
    process.env.FAKE_CREATE_MSG = 'Er bestaat reeds een bestand of map met deze naam';
    await assert.rejects(() => cli.ensureFolder('/my-files/Backups'), /Er bestaat reeds/);
    process.env.FAKE_CREATE_MSG = 'parent folder does not exist';
    await assert.rejects(() => cli.ensureFolder('/my-files/Backups'), /does not exist/);
});

// --- L4: the third-party binary must not receive the add-on's secrets ---

test('the CLI child gets a filtered env (no BACKUP_PASSWORD / SUPERVISOR_TOKEN)', async () => {
    clearFake();
    process.env.BACKUP_PASSWORD = 'super-secret';
    process.env.SUPERVISOR_TOKEN = 'tok-123';
    process.env.PROTON_DRIVE_CREDENTIALS_STORE = 'unsafe_file';
    try {
        process.env.FAKE_DUMP_ENV = '1';
        const res = await cli.run(['dump-env']);
        const seen = res.stdout.split('\n').filter(Boolean);
        assert.ok(!seen.includes('BACKUP_PASSWORD'), 'BACKUP_PASSWORD must not reach the CLI');
        assert.ok(!seen.includes('SUPERVISOR_TOKEN'), 'SUPERVISOR_TOKEN must not reach the CLI');
        assert.ok(seen.includes('PROTON_DRIVE_CREDENTIALS_STORE'), 'the CLI still needs its own settings');
        assert.ok(seen.includes('PATH'), 'PATH is still passed through');
        assert.ok(!res.stdout.includes('super-secret'));
    } finally {
        delete process.env.BACKUP_PASSWORD;
        delete process.env.SUPERVISOR_TOKEN;
    }
});

// --- upload/download/trash throw on failure, resolve on success ---

test('uploadFile/downloadPath/trash throw with stderr on nonzero exit', async () => {
    clearFake();
    process.env.FAKE_FS_CODE = '1';
    process.env.FAKE_FS_MSG = 'quota exceeded';
    await assert.rejects(() => cli.uploadFile('/tmp/x.tar', '/my-files/f'), /quota exceeded/);
    await assert.rejects(() => cli.downloadPath('/my-files/f/x.tar', '/tmp'), /quota exceeded/);
    await assert.rejects(() => cli.trash('/my-files/f/x.tar'), /quota exceeded/);
});

test('uploadFile/downloadPath/trash resolve on success', async () => {
    clearFake();
    process.env.FAKE_FS_CODE = '0';
    await cli.uploadFile('/tmp/x.tar', '/my-files/f');
    await cli.downloadPath('/my-files/f/x.tar', '/tmp');
    await cli.trash('/my-files/f/x.tar');
});

test('trash and delete fail when Proton refuses the item, although the CLI exits 0', async () => {
    clearFake();
    process.env.FAKE_REFUSE = '❌ x.tar: not allowed\n';
    process.env.FAKE_LIST_JSON = JSON.stringify([{ name: { ok: true, value: 'x.tar' }, type: 'file', uid: 'u1' }]);
    await assert.rejects(() => cli.trash('/my-files/f/x.tar'), /not allowed/);
    await assert.rejects(() => cli.deleteFromTrash('x.tar'), /not allowed/);
    process.env.FAKE_REFUSE = '✅ x.tar\n';
    await cli.trash('/my-files/f/x.tar');
    delete process.env.FAKE_REFUSE;
    clearFake();
});

test('P11: a hung upload/download is killed by its timeout instead of hanging forever', async () => {
    clearFake();
    process.env.FAKE_FS_HANG_MS = '20000';
    assert.ok(cli.TRANSFER_STALL_MS > 0 && cli.TRANSFER_CEILING_MS > 0, 'transfers must have timeouts by default');
    await assert.rejects(() => cli.uploadFile('/tmp/x.tar', '/my-files/f', { timeoutMs: 200 }), /timeout/);
    await assert.rejects(() => cli.downloadPath('/my-files/f/x.tar', '/tmp', { timeoutMs: 200 }), /timeout/);
});

test('a transfer is killed when it stalls, not while it is making progress', async () => {
    clearFake();
    // Silent and hung: killed by the stall timeout, long before the ceiling.
    process.env.FAKE_FS_HANG_MS = '20000';
    await assert.rejects(() => cli.uploadFile('/tmp/x.tar', '/my-files/f', { stallMs: 300 }), /without progress/);
    // Slow but alive (output every 50 ms for 1.2 s, i.e. 4x the stall window): finishes.
    process.env.FAKE_FS_HANG_MS = '1200';
    process.env.FAKE_FS_TICK_MS = '50';
    await cli.uploadFile('/tmp/x.tar', '/my-files/f', { stallMs: 300 });
    await cli.downloadPath('/my-files/f/x.tar', '/tmp', { stallMs: 300 });
});

test('uploadFile passes the 0.8.0 conflict flag (-f), not the removed -c', async () => {
    clearFake();
    process.env.FAKE_FS_CODE = '0';
    // The fixture rejects -c exactly as CLI 0.8.0 does ("Unknown option '-c'"),
    // which is what silently stopped every upload after the 0.6.0 → 0.8.0 bump.
    await cli.uploadFile('/tmp/x.tar', '/my-files/f');
});

test('run() caps captured output so a long upload cannot grow memory', async () => {
    clearFake();
    // ~2 MB of chatter; the wrapper keeps only a head+tail window.
    process.env.FAKE_BIG_STDOUT = String(2 * 1024 * 1024);
    const res = await cli.run(['noisy'], { timeoutMs: 30000 });
    assert.equal(res.code, 0);
    assert.ok(res.stdout.length < 300 * 1024,
        `stdout not capped: ${res.stdout.length} bytes`);
    assert.match(res.stdout, /output truncated/);
    // The head and tail are both retained (useful for diagnosing).
    assert.match(res.stdout.slice(0, 200), /progress/);
    assert.match(res.stdout.slice(-200), /progress/);
});

// --- session store hardening -------------------------------------------------

test('secureSessionStore narrows the CLI\'s world-readable session files to 0600/0700', async () => {
    const { mkdtemp, writeFile, chmod, stat, mkdir } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const saved = process.env.XDG_DATA_HOME;
    const home = await mkdtemp(join(tmpdir(), 'pdb-sess-'));
    try {
        process.env.XDG_DATA_HOME = home;
        const dir = join(home, 'proton-drive-cli');
        await mkdir(dir, { recursive: true });
        // Exactly what the real CLI leaves behind: 0644 files in a 0755 dir.
        await chmod(dir, 0o755);
        for (const f of ['auth-session.json', 'clientUid.json']) {
            await writeFile(join(dir, f), '{}');
            await chmod(join(dir, f), 0o644);
        }
        const res = await cli.secureSessionStore();
        assert.equal(res.dir, dir);
        assert.equal(res.files, 2);
        assert.equal(res.changed, 2);
        assert.equal((await stat(dir)).mode & 0o777, 0o700, 'directory not restricted');
        for (const f of ['auth-session.json', 'clientUid.json']) {
            assert.equal((await stat(join(dir, f))).mode & 0o777, 0o600, `${f} not restricted`);
        }
        // Idempotent: a second run has nothing to change.
        assert.equal((await cli.secureSessionStore()).changed, 0);
    } finally {
        if (saved === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved;
    }
});

test('secureSessionStore never throws when the store cannot be created', async () => {
    // Point XDG_DATA_HOME at a FILE, so mkdir fails with ENOTDIR. (Using an
    // unwritable system path like /proc is avoided: it hangs under a sandboxed
    // test runner rather than failing fast.)
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const saved = process.env.XDG_DATA_HOME;
    const dir = await mkdtemp(join(tmpdir(), 'pdb-sess-bad-'));
    const asFile = join(dir, 'not-a-directory');
    await writeFile(asFile, 'x');
    try {
        process.env.XDG_DATA_HOME = asFile;
        const res = await cli.secureSessionStore(); // must resolve, not reject
        assert.equal(res.changed, 0);
        assert.equal(res.files, 0);
        assert.ok(res.dir.startsWith(asFile));
    } finally {
        if (saved === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved;
    }
});

// --- deleteFromTrash: trash is flat, so same-named nodes go by UID ---

test('deleteFromTrash deletes every same-named trashed node by UID', async () => {
    process.env.FAKE_LIST_JSON = JSON.stringify([
        { name: { ok: true, value: 'x (s1).tar' }, uid: 'v~a' },
        { name: { ok: true, value: 'x (s1).tar' }, uid: 'v~b' },
        { name: { ok: true, value: 'other.tar' }, uid: 'v~c' },
    ]);
    process.env.FAKE_DELETE_EXPECT = '/trash/v~a /trash/v~b';
    assert.equal(await cli.deleteFromTrash('x (s1).tar'), 2);
});

test('P13: deleteFromTrash leaves the nodes in `keep` (trashed earlier) alone', async () => {
    process.env.FAKE_LIST_JSON = JSON.stringify([
        { name: { ok: true, value: 'x (s1).tar' }, uid: 'v~old' },
        { name: { ok: true, value: 'x (s1).tar' }, uid: 'v~new' },
    ]);
    process.env.FAKE_DELETE_EXPECT = '/trash/v~new';
    assert.deepEqual(await cli.trashedUids('x (s1).tar'), ['v~old', 'v~new']);
    assert.equal(await cli.deleteFromTrash('x (s1).tar', { keep: ['v~old'] }), 1);
});

test('deleteFromTrash throws when the name is not in the trash', async () => {
    process.env.FAKE_LIST_JSON = '[]';
    await assert.rejects(() => cli.deleteFromTrash('x (s1).tar'), /not found in \/trash/);
});
