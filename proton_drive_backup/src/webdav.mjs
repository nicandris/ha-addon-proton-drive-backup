/**
 * A small WebDAV server, so Home Assistant's built-in WebDAV integration can use
 * Proton Drive as a backup LOCATION (Settings → System → Backups). HA then owns
 * schedule, retention and restore; this only moves files.
 *
 * It implements what that integration uses and nothing more: PROPFIND, GET, PUT
 * and DELETE of `*.tar` / `*.metadata.json` in ONE flat folder (`drive_folder`).
 * Off until it is set up in the panel. No port is published: it is reachable
 * from Home Assistant and other add-ons only, and every request needs the
 * generated password, of which the add-on keeps only a hash.
 *
 * Things that shaped it:
 *  - HA gives every request except the archive transfers 30 s. So listings and
 *    metadata come from a cache (metadata also on disk under /data), and only
 *    trashing — not emptying the trash — happens before a DELETE is answered.
 *  - A PUT is answered only once Proton has the file. Answering earlier would
 *    let HA report a backup as stored when it is not.
 *  - HA can give up on a request at any moment. What it then believes must stay
 *    harmless: no archive nobody lists, no listed backup without its archive.
 *  - CLI calls that change something take the add-on's operation lock.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import * as cli from './protonCli.mjs';
import * as orchestrator from './orchestrator.mjs';

const { WEBDAV_PORT, WEBDAV_USER } = orchestrator;

const LIST_TTL_MS = 5 * 60 * 1000;
/** How long our own PUT/DELETE outranks a listing (Proton can lag behind). */
const RECENT_MS = 2 * 60 * 1000;
/** Answer before HA's 30 s request timeout does it for us. */
const LIST_WAIT_MS = 25 * 1000;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;

const TAR = '.tar';
const META = '.metadata.json';

/** The name both files of one backup share. */
const stemOf = (name) => name.slice(0, -(name.endsWith(META) ? META : TAR).length);

const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * The Drive filename for a request path, or null if it isn't one we serve.
 *
 * HA builds the filename from the backup's name, so it can hold anything. `/`
 * would make a sub-folder, the CLI expands `* ? [ {` in local paths, and it
 * saves `: < > " | ? * \` as `_` when downloading. All of them become `_` here;
 * HA always asks with the same path, so it always finds its file again.
 */
export function fileNameFor(pathname) {
    let name;
    try {
        name = decodeURIComponent(pathname).replace(/^\/+/, '');
    } catch {
        return null; // malformed %-escape
    }
    // eslint-disable-next-line no-control-regex
    name = name.replace(/[/\\*?[\]{}<>:"|\x00-\x1f\x7f]/g, '_');
    if (!name.endsWith(TAR) && !name.endsWith(META)) return null;
    // Filesystems stop at 255 bytes. Judged on the metadata name for both, or a
    // long archive would be stored and its metadata then refused.
    const stem = stemOf(name);
    if (!stem || Buffer.byteLength(stem + META) > 255) return null;
    return name;
}

/** Basic auth check against the stored hash, in constant time. */
export function isAuthorized(header, passwordHash) {
    if (!passwordHash) return false;
    const [scheme, encoded] = String(header || '').split(' ');
    if (scheme.toLowerCase() !== 'basic' || !encoded) return false;
    const credentials = Buffer.from(encoded, 'base64').toString('utf8');
    if (!credentials.startsWith(`${WEBDAV_USER}:`)) return false;
    const given = orchestrator.hashPassword(credentials.slice(WEBDAV_USER.length + 1));
    return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(passwordHash, 'hex'));
}

const xml = (s) => String(s).replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** One `<response>` of a PROPFIND answer; no `entry` = the folder itself. */
function responseXml(href, entry) {
    const modified = new Date(entry?.date ?? NaN);
    const props = entry
        ? `<D:resourcetype/><D:getcontentlength>${Number(entry.size) || 0}</D:getcontentlength>`
            + (Number.isNaN(modified.getTime()) ? '' : `<D:getlastmodified>${modified.toUTCString()}</D:getlastmodified>`)
        : '<D:resourcetype><D:collection/></D:resourcetype>';
    return `<D:response><D:href>${xml(href)}</D:href><D:propstat><D:prop>${props}</D:prop>`
        + '<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
}

// --- What is in the Drive folder --------------------------------------------

let listing = null; // { folder, at, files: Map<name, {size, date}> }
let refreshing = null; // dedupes concurrent refreshes
const recent = new Map(); // name → { at, entry|null } — our own writes and deletes

function metadataDir() {
    return join(process.env.DATA_DIR || '/data', 'webdav-metadata');
}

/** Record our own change, so the next listing can't contradict it. */
function remember(name, entry) {
    recent.set(name, { at: Date.now(), entry });
    if (!listing) return;
    if (entry) listing.files.set(name, entry);
    else listing.files.delete(name);
}

/** Lay our recent changes over a fresh listing. Exported for its test. */
export function applyRecent(files, changes, now = Date.now()) {
    for (const [name, { at, entry }] of changes) {
        if (now - at > RECENT_MS) changes.delete(name);
        else if (!entry) files.delete(name);
        else if (!files.has(name)) files.set(name, entry);
    }
    return files;
}

async function saveMetadata(name, content) {
    await mkdir(metadataDir(), { recursive: true });
    const tmp = join(metadataDir(), `${randomUUID()}.tmp`);
    await writeFile(tmp, content);
    await rename(tmp, join(metadataDir(), name));
}

/**
 * Bring the on-disk metadata in line with the listing: drop what is gone, and
 * fetch what is missing in ONE CLI call (HA asks for the files one by one, with
 * 30 s each, and a call per file would not make that after a reinstall).
 */
async function syncMetadata(folder, files) {
    await mkdir(metadataDir(), { recursive: true });
    const cached = new Set(await readdir(metadataDir()));
    for (const name of cached) {
        if (!files.has(name)) await rm(join(metadataDir(), name), { force: true });
    }
    const missing = [...files.keys()].filter((n) => n.endsWith(META) && !cached.has(n));
    if (!missing.length) return;
    await withStagingDir(async (dir) => {
        try {
            await cli.downloadPath(missing.map((n) => `${folder}/${n}`), dir);
        } catch (err) {
            // Some may have arrived; the rest are tried again next time.
            console.warn(`[webdav] Could not read all backup metadata: ${err.message}`);
        }
        for (const name of await readdir(dir)) {
            if (files.has(name)) await saveMetadata(name, await readFile(join(dir, name)));
        }
    });
}

async function refresh() {
    const folder = await orchestrator.remoteFolder();
    // Changes made in another `drive_folder` say nothing about this one.
    if (listing && listing.folder !== folder) resetCache();
    // STRICT: a failed listing read as "empty" would tell HA its backups are gone.
    const entries = await cli.listStrict(folder);
    const files = applyRecent(new Map(entries
        .filter((e) => e.type !== 'folder' && fileNameFor(encodeURIComponent(e.name)) === e.name)
        .map((e) => [e.name, { size: e.size, date: e.date }])), recent);
    await syncMetadata(folder, files);
    listing = { folder, at: Date.now(), files };
    return files;
}

const refreshLocked = () => orchestrator.whenIdle(refresh);

/**
 * The folder's files. While another operation (a multi-GB upload) holds the
 * lock, the previous listing is served: our own changes are already in it.
 */
async function files() {
    const usable = listing && listing.folder === await orchestrator.remoteFolder();
    if (usable && (Date.now() - listing.at < LIST_TTL_MS || orchestrator.getStatus().syncing)) return listing.files;
    refreshing ??= refreshLocked().finally(() => { refreshing = null; });
    refreshing.catch(() => {}); // may outlive the race below
    let timer;
    try {
        return await Promise.race([
            refreshing,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(httpError(503, 'Proton Drive is busy, try again')), LIST_WAIT_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Forget everything remembered in memory. */
export function resetCache() {
    listing = null;
    recent.clear();
}

// --- Requests ---------------------------------------------------------------

/** Run `fn` with a private, always-removed staging directory (outside /data). */
async function withStagingDir(fn) {
    const dir = join(orchestrator.webdavStagingDir(), randomUUID());
    await mkdir(dir, { recursive: true });
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

async function requireSpace(dir, bytes) {
    const free = await orchestrator.freeSpaceBytes(dir);
    if (free != null && bytes && free < bytes) {
        throw httpError(507, `Not enough free disk space: needs ${bytes} bytes, ${free} free`);
    }
}

async function propfind(req, res, url) {
    const body = [];
    if (url.pathname === '/') {
        body.push(responseXml('/'));
        if (req.headers.depth !== '0') {
            const all = await files();
            for (const [name, entry] of all) {
                // Metadata alone is a half-deleted backup; HA would offer it for restore.
                if (name.endsWith(META) && !all.has(stemOf(name) + TAR)) continue;
                body.push(responseXml(`/${encodeURIComponent(name)}`, entry));
            }
        }
    } else {
        const name = fileNameFor(url.pathname);
        const entry = name && (await files()).get(name);
        if (!entry) throw httpError(404, 'Not found');
        body.push(responseXml(url.pathname, entry));
    }
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body.join('')}</D:multistatus>`);
}

async function get(req, res, name) {
    const entry = (await files()).get(name);
    if (!entry) throw httpError(404, 'Not found');
    if (name.endsWith(META)) {
        const cached = await readFile(join(metadataDir(), name)).catch(() => null);
        if (!cached) {
            listing = null; // the next listing fetches it again
            throw httpError(503, 'Backup metadata could not be read from Proton Drive');
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': cached.length });
        res.end(cached);
        return;
    }
    await withStagingDir(async (dir) => {
        await requireSpace(dir, entry.size);
        await orchestrator.whenIdle(async () => {
            orchestrator.setActivity(`Home Assistant is fetching ${name} from Proton Drive…`);
            await cli.downloadPath(`${await orchestrator.remoteFolder()}/${name}`, dir);
        });
        const [file] = await readdir(dir);
        if (!file) throw httpError(502, 'Proton Drive reported success but downloaded nothing');
        const { size } = await stat(join(dir, file));
        res.writeHead(200, { 'Content-Type': 'application/x-tar', 'Content-Length': size });
        await pipeline(createReadStream(join(dir, file)), res);
    });
}

/** Was this backup made by HA's automatic backups (not by hand)? */
function isAutomatic(metadata) {
    try {
        return JSON.parse(metadata).extra_metadata?.with_automatic_settings === true;
    } catch {
        return false;
    }
}

async function put(req, res, name) {
    const isTar = name.endsWith(TAR);
    const declared = Number(req.headers['content-length']);
    const expected = Number.isFinite(declared) ? declared : null;
    if (!isTar && expected > MAX_METADATA_BYTES) throw httpError(413, 'Metadata too large');

    await withStagingDir(async (dir) => {
        const local = join(dir, name); // the CLI takes the remote name from this
        await requireSpace(dir, expected);
        // Rejects if HA goes away half-way, so a cut-off archive is never uploaded.
        await pipeline(req, createWriteStream(local));
        const { size } = await stat(local);
        if (expected != null && size !== expected) throw httpError(400, `Received ${size} of ${expected} bytes`);
        if (!isTar && size > MAX_METADATA_BYTES) throw httpError(413, 'Metadata too large');

        await orchestrator.whenIdle(async () => {
            // Only for archives: without its metadata (30 s, and it may have had to
            // wait) a stored archive would be invisible to HA and the panel.
            if (isTar && res.destroyed) throw httpError(499, 'Home Assistant closed the connection before the upload');
            orchestrator.setActivity(`Uploading ${name}`, isTar ? {
                index: 1, total: 1, phase: 'upload', bytes: null, totalBytes: size, startedAt: Date.now(),
            } : null);
            const folder = await orchestrator.remoteFolder();
            await cli.uploadFile(local, folder, { conflictStrategy: 'replace' });
            if (isTar && res.destroyed) {
                // HA stopped waiting and has recorded a failure. An archive it
                // doesn't know about would only take up quota, unseen.
                await (await orchestrator.trashRemote(folder, name))();
                remember(name, null);
                throw httpError(499, 'Home Assistant closed the connection during the upload');
            }
            remember(name, { size, date: new Date().toISOString() });
            if (isTar) return;
            const content = await readFile(local);
            await saveMetadata(name, content);
            // An automatic backup is in Proton, archive and metadata: from now on
            // HA is in charge and the mirror sync stands down.
            const tar = stemOf(name) + TAR;
            if (isAutomatic(content) && (recent.get(tar)?.entry || listing?.files.has(tar))) {
                await orchestrator.activateLocation();
            }
        });
    });
    console.log(`[webdav] Stored "${name}" in Proton Drive`);
    res.writeHead(201);
    res.end();
}

async function del(req, res, name) {
    // Already gone counts as deleted: HA deletes the archive and then its
    // metadata, and gives up on an error. A 404 on the archive would keep a
    // half-deleted backup in its list forever.
    let known = (await files()).has(name);
    if (!known && !recent.has(name)) { // the listing may be minutes old: look again
        listing = null;
        known = (await files()).has(name);
    }
    if (!known) {
        res.writeHead(204);
        res.end();
        return;
    }
    await orchestrator.whenIdle(async () => {
        // HA recorded a failure and still lists the backup: don't delete it behind its back.
        if (res.destroyed) throw httpError(499, 'Home Assistant closed the connection before the delete');
        const purge = await orchestrator.trashRemote(await orchestrator.remoteFolder(), name);
        remember(name, null);
        await rm(join(metadataDir(), name), { force: true });
        console.log(`[webdav] Deleted "${name}" at Home Assistant's request`);
        res.writeHead(204);
        res.end();
        // Slow, and HA waits at most 30 s: after the answer, still under the lock.
        await purge().catch((err) => console.warn(`[webdav] "${name}" is still in the Proton trash: ${err.message}`));
    });
}

async function handle(req, res) {
    if (!isAuthorized(req.headers.authorization, orchestrator.locationPasswordHash())) {
        // Read the body and drop it: closing on a half-sent archive looks like a
        // network error to HA, which then doesn't ask for the new password.
        req.resume();
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Proton Drive Backup"' });
        res.end();
        return;
    }
    const url = new URL(req.url, 'http://localhost');
    console.debug(`[webdav] ${req.method} ${url.pathname}`);
    if (req.method === 'OPTIONS') {
        res.writeHead(200, { DAV: '1', Allow: 'OPTIONS, PROPFIND, GET, PUT, DELETE' });
        res.end();
        return;
    }
    if (req.method === 'PROPFIND') return propfind(req, res, url);
    const action = { GET: get, PUT: put, DELETE: del }[req.method];
    if (!action) throw httpError(405, 'Method not allowed');
    const name = fileNameFor(url.pathname);
    if (!name) throw httpError(req.method === 'PUT' ? 403 : 404, 'Only backup archives and their metadata are stored here');
    return action(req, res, name);
}

let server = null;

/** Stop listening and drop open connections (the location was turned off). */
export function stopWebdavServer() {
    server?.close();
    server?.closeAllConnections();
    server = null;
}

/** Start listening, if the location is set up and it isn't already. */
export function startWebdavServer() {
    if (server || !orchestrator.getLocation()) return server;
    server = createServer((req, res) => {
        handle(req, res).catch((err) => {
            console.error(`[webdav] ${req.method} failed: ${err.message}`);
            if (res.headersSent) res.destroy(); // mid-download: must not look complete
            else if (!res.destroyed) {
                req.resume(); // as for the 401: let HA see the answer
                res.writeHead(err.status || 502, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(`${err.message}\n`);
            }
        });
    });
    // Node cuts a request off after 5 minutes by default; a big backup takes longer.
    server.requestTimeout = 0;
    server.on('error', (err) => console.error(`[webdav] Cannot serve on port ${WEBDAV_PORT}: ${err.message}`));
    server.listen(parseInt(process.env.WEBDAV_PORT || WEBDAV_PORT, 10), () => {
        console.log('[webdav] Backup location ready');
    });
    return server;
}
