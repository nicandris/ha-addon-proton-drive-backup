/**
 * Core sync logic: mirrors Home Assistant's OWN backups to Proton Drive via the
 * official `proton-drive` CLI (like the Google Drive backup add-on). It does NOT
 * create backups — it uploads whatever backups already exist in Home Assistant
 * (automatic + manual), skipping any already present in Proton.
 *
 * The CLI has NO metadata API, so remote backups are identified purely by
 * FILENAME. Each HA backup is stored remotely as `<sanitizedName> (<slug>).tar`;
 * the `(slug)` suffix is the HA backup's stable, unique id, which drives dedup.
 * A matching filename alone is NOT proof of a good copy — the remote SIZE must
 * also match the HA backup's size (`mirroredSlugs`), or a truncated upload would
 * be trusted as "offsite" and could justify deleting the last local copy.
 *
 * Retention (split into two independent buckets — AUTOMATIC vs APP — so a burst
 * of small per-add-on "app" backups can never evict the important scheduled
 * "Automatic backup" ones; buckets are decided BY NAME via isAutomaticBackup):
 *  - Proton side is enforced automatically each sync
 *    (`keep_automatic_in_proton` / `keep_app_in_proton`), sorting each bucket by
 *    the HA backup's date (`withResolvedDates`; names are not time-sortable).
 *  - HA side is MANUAL ONLY (the "Clean up local backups" button →
 *    `pruneHALocalNow`, `keep_automatic_in_ha` / `keep_app_in_ha`) and NEVER
 *    deletes a backup that isn't confirmed offsite.
 *
 * Authentication is owned entirely by the CLI (browser sign-in). This module
 * never handles credentials — it only reports a `needsLogin` flag when the CLI
 * has no usable session; the UI drives the actual sign-in.
 *
 * Resilient by design: per-backup errors are caught and logged, lastError is
 * recorded, and runSync never throws out (so it can't crash the scheduler or
 * the ingress server).
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

import * as supervisor from './supervisor.mjs';
import * as cli from './protonCli.mjs';

// Errors may carry the real cause on err.cause — surface it so failures are
// actually diagnosable.
function describeError(err) {
    let msg = err?.message || String(err);
    const cause = err?.cause;
    if (cause) {
        const detail = cause.code || cause.message || (typeof cause === 'string' ? cause : '');
        if (detail && !msg.includes(detail)) msg += ` (cause: ${detail})`;
    }
    return msg;
}

const state = {
    lastSync: null, // ISO string of last successful sync
    lastError: null, // string
    nextSyncEpoch: null, // ms epoch of next scheduled sync
    needsLogin: false, // true when the CLI has no usable session
    errors: [], // recent { at, message } — full history, not just the last
    activity: null, // human-readable current step while syncing (null = idle)
    // During uploads: { index, total, phase: 'download'|'upload', bytes, totalBytes,
    // startedAt } — bytes is null in the upload phase (the CLI reports no byte
    // progress), totalBytes null when HA didn't report a size; else null.
    progress: null,
};

const MAX_ERRORS = 20;

/**
 * Record an error for the UI. Keeps a short history — a sync with three failed
 * uploads used to leave only the last message visible.
 */
function recordError(message) {
    state.lastError = message;
    state.errors.push({ at: new Date().toISOString(), message });
    if (state.errors.length > MAX_ERRORS) state.errors.splice(0, state.errors.length - MAX_ERRORS);
}

/** Update the live activity/progress shown in the UI while a sync runs. */
export function setActivity(activity, progress = null) {
    state.activity = activity;
    state.progress = progress;
}

// Cache of the resolved remote folder path, keyed by drive_folder, so we don't
// re-run ensureFolder's CLI calls on every status poll.
let cachedFolderKey = null;
let cachedFolderPath = null;

// Guards against overlapping syncs. runSync is triggered from several places
// (startup, the scheduler, post-login, and "Sync now"); overlapping runs race
// on retention and re-upload. Only one sync runs at a time.
let syncing = false;

/** Home Assistant's own name for its scheduled backups (English UI). */
const DEFAULT_AUTOMATIC_PREFIX = 'Automatic backup';

// Single source of truth for env-derived config (main.mjs and the UI both read
// it through the exported wrappers below — there is no second copy).
function cfg() {
    return {
        driveFolder: process.env.DRIVE_FOLDER || 'Home Assistant Backups',
        intervalHours: parseInt(process.env.BACKUP_INTERVAL_HOURS || '0', 10) || 0,
        keepAutomaticInProton: parseInt(process.env.KEEP_AUTOMATIC_IN_PROTON || '0', 10) || 0,
        keepAppInProton: parseInt(process.env.KEEP_APP_IN_PROTON || '0', 10) || 0,
        keepAutomaticInHA: parseInt(process.env.KEEP_AUTOMATIC_IN_HA || '0', 10) || 0,
        keepAppInHA: parseInt(process.env.KEEP_APP_IN_HA || '0', 10) || 0,
        permanentlyDelete: process.env.PERMANENTLY_DELETE === 'true',
        automaticNamePrefix: process.env.AUTOMATIC_NAME_PREFIX || DEFAULT_AUTOMATIC_PREFIX,
        backupPassword: process.env.BACKUP_PASSWORD || undefined,
        stagingDir: process.env.STAGING_DIR || null,
    };
}

/**
 * Effective config for display in the Web UI. The backup password is NEVER
 * exposed — only a boolean saying whether one is set.
 */
export function getConfig() {
    const c = cfg();
    return {
        driveFolder: c.driveFolder,
        intervalHours: c.intervalHours,
        keepAutomaticInProton: c.keepAutomaticInProton,
        keepAppInProton: c.keepAppInProton,
        keepAutomaticInHA: c.keepAutomaticInHA,
        keepAppInHA: c.keepAppInHA,
        automaticNamePrefix: c.automaticNamePrefix,
        permanentlyDelete: c.permanentlyDelete,
        backupPasswordSet: !!c.backupPassword,
        stagingDir: c.stagingDir,
    };
}

/**
 * The settings the Web UI may change, mapped to their `config.yaml` option key
 * and the env var `cfg()` reads. `backup_password` is deliberately absent — a
 * secret is not editable from (or readable by) the panel.
 */
const EDITABLE_SETTINGS = {
    driveFolder: { option: 'drive_folder', env: 'DRIVE_FOLDER', type: 'string' },
    intervalHours: { option: 'backup_interval_hours', env: 'BACKUP_INTERVAL_HOURS', type: 'int' },
    keepAutomaticInProton: { option: 'keep_automatic_in_proton', env: 'KEEP_AUTOMATIC_IN_PROTON', type: 'int' },
    keepAppInProton: { option: 'keep_app_in_proton', env: 'KEEP_APP_IN_PROTON', type: 'int' },
    keepAutomaticInHA: { option: 'keep_automatic_in_ha', env: 'KEEP_AUTOMATIC_IN_HA', type: 'int' },
    keepAppInHA: { option: 'keep_app_in_ha', env: 'KEEP_APP_IN_HA', type: 'int' },
    automaticNamePrefix: { option: 'automatic_name_prefix', env: 'AUTOMATIC_NAME_PREFIX', type: 'string' },
    permanentlyDelete: { option: 'permanently_delete', env: 'PERMANENTLY_DELETE', type: 'bool' },
};

/**
 * Validate a settings patch from the UI and normalise it.
 *
 * Pure — unit-tested. Rejects unknown keys (so `backup_password` can't be slipped
 * in), non-integers, negative counts, and an empty/́traversing drive folder.
 *
 * @param {Record<string, unknown>} patch
 * @returns {{options: Record<string, string|number>, env: Record<string, string>}}
 * @throws {Error} on any invalid field
 */
export function validateSettingsPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('settings must be an object');
    }
    const options = {};
    const env = {};
    for (const [key, raw] of Object.entries(patch)) {
        const spec = EDITABLE_SETTINGS[key];
        if (!spec) throw new Error(`"${key}" is not an editable setting`);
        if (spec.type === 'int') {
            // Digits only: parseInt("1O") is 1, which silently set keep=1.
            const text = String(raw).trim();
            const n = typeof raw === 'number' ? raw : (/^\d+$/.test(text) ? Number(text) : NaN);
            if (!Number.isInteger(n) || n < 0) {
                throw new Error(`"${key}" must be a whole number >= 0`);
            }
            options[spec.option] = n;
            env[spec.env] = String(n);
        } else if (spec.type === 'bool') {
            if (raw !== true && raw !== false && raw !== 'true' && raw !== 'false') {
                throw new Error(`"${key}" must be true or false`);
            }
            const b = raw === true || raw === 'true';
            options[spec.option] = b;
            env[spec.env] = String(b);
        } else {
            const s = String(raw ?? '').trim();
            if (!s) throw new Error(`"${key}" must not be empty`);
            // The folder is joined into a Proton path; keep it a simple relative path.
            if (s.startsWith('/') || s.split('/').some((seg) => seg === '..' || seg === '.')) {
                throw new Error(`"${key}" must be a relative path without "." or ".."`);
            }
            options[spec.option] = s;
            env[spec.env] = s;
        }
    }
    if (Object.keys(options).length === 0) throw new Error('no settings supplied');
    return { options, env };
}

/**
 * Apply a settings change from the Web UI: persist it to the add-on's own options
 * via the Supervisor (so it survives restarts and matches HA's Configuration tab)
 * AND update this process's env so it takes effect immediately — `run.sh` only
 * maps config→env at start-up, so without this a restart would be required.
 *
 * @param {Record<string, unknown>} patch
 * @returns {Promise<ReturnType<typeof getConfig>>} the new effective config
 */
export async function applySettings(patch) {
    const { options, env } = validateSettingsPatch(patch);
    // Persist first — if the Supervisor rejects it (schema validation), nothing
    // has changed and the error goes back to the UI.
    await supervisor.setSelfOptions(options);
    const folderChanged = 'DRIVE_FOLDER' in env && env.DRIVE_FOLDER !== process.env.DRIVE_FOLDER;
    const intervalChanged = 'BACKUP_INTERVAL_HOURS' in env
        && env.BACKUP_INTERVAL_HOURS !== process.env.BACKUP_INTERVAL_HOURS;
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    if (intervalChanged) scheduleNextSync();
    if (folderChanged) {
        // Drop the resolved-folder cache so the new folder is created/looked up.
        cachedFolderKey = null;
        cachedFolderPath = null;
    }
    console.log(`[orchestrator] Settings updated: ${Object.keys(options).join(', ')}`);
    return getConfig();
}

/**
 * Everything `main.mjs` needs at boot: the UI-safe config plus the two
 * process-level settings. Never contains the backup password (main logs the
 * whole object at debug level).
 */
export function getRuntimeConfig() {
    return {
        ...getConfig(),
        logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
        port: parseInt(process.env.PORT || '8099', 10),
        effectiveStagingDir: tmpDir(),
    };
}

/**
 * Where archives are staged. `STAGING_DIR` is an **advanced, env-only override**
 * (deliberately not a config.yaml option — an add-on can't `map:` an arbitrary
 * host path, so exposing it in the UI would only invite broken values).
 *
 * Stage downloads OUTSIDE /data. HA full-backups include the add-on's /data
 * volume, so a backup created while a temp `.tar` sat in /data/tmp would swallow
 * it (observed: a 4.87 GB backup ballooning to 9.74 GB). The container's tmpdir
 * is ephemeral and is never part of an HA backup.
 */
function tmpDir() {
    return process.env.STAGING_DIR || join(tmpdir(), 'proton-drive-backup');
}

/** Where a restore downloads to (one at a time: `exclusively`). */
function restoreDir() {
    return join(tmpDir(), 'restore');
}

/** Where the WebDAV server stages files, one sub-directory per request. */
export function webdavStagingDir() {
    return join(tmpDir(), 'webdav');
}

// --- Backup location (webdav.mjs) --------------------------------------------
// When it is set up, Home Assistant can store backups here itself. Two parties
// deciding what belongs in Proton would undo each other's work (HA deletes an
// old copy, the mirror uploads it again), so the mirror sync, its retention and
// the local clean-up stop — but only once HA has really stored an AUTOMATIC
// backup: a one-off manual one says nothing about the next scheduled one.

export const WEBDAV_PORT = 8098;
export const WEBDAV_USER = 'proton';

/** Longer than HA's rarest schedule (weekly) without a backup = tell the user. */
const LOCATION_STALE_MS = 8 * 24 * 3600 * 1000;

/** { passwordHash, active, lastStored } or null. The password itself is never stored. */
let location = null;
const locationFile = () => join(process.env.DATA_DIR || '/data', 'location.json');

const LOCATION_MESSAGE = 'Home Assistant manages the backups in Proton Drive (backup location). '
    + 'Use Settings → System → Backups, or turn the backup location off in the panel.';

async function saveLocation(next) {
    const tmp = `${locationFile()}.tmp`;
    await writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
    await rename(tmp, locationFile());
    location = next;
}

/** Read the saved state at boot. Unreadable = off: the mirror sync then carries on. */
export async function loadLocation() {
    location = null;
    try {
        const saved = JSON.parse(await readFile(locationFile(), 'utf8'));
        if (!/^[0-9a-f]{64}$/.test(saved?.passwordHash)) throw new Error('no password hash');
        location = { passwordHash: saved.passwordHash, active: saved.active === true, lastStored: Number(saved.lastStored) || 0 };
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error(`[orchestrator] ${locationFile()} is unusable (${err.message}) — the backup location is off, set it up again in the panel`);
        }
    }
    return location;
}

/** SHA-256 is enough here: the input is 192 random bits, not a human's password. */
export function hashPassword(password) {
    return createHash('sha256').update(String(password)).digest('hex');
}

/**
 * Turn the location on, or replace its password. Returns the new password, the
 * only time it exists outside Home Assistant: only its hash is kept.
 */
export async function createLocation() {
    const password = randomBytes(24).toString('base64url');
    await saveLocation({ active: false, lastStored: 0, ...location, passwordHash: hashPassword(password) });
    return password;
}

/** Turn it off; the mirror sync is back in charge. Backups in Proton stay. */
export async function removeLocation() {
    await rm(locationFile(), { force: true });
    location = null;
}

/** Called when an automatic backup has arrived whole through the location. */
export async function activateLocation() {
    if (!location) return;
    const first = !location.active;
    await saveLocation({ ...location, active: true, lastStored: Date.now() });
    if (first) console.log('[orchestrator] Home Assistant now stores its backups in Proton Drive itself — the add-on\'s own sync and clean-up are off');
}

/** The hash to check requests against, or null when the location is off. */
export function locationPasswordHash() {
    return location?.passwordHash ?? null;
}

/** For the panel (no hash): null when the location is off. */
export function getLocation() {
    return location && { active: location.active, port: WEBDAV_PORT, username: WEBDAV_USER };
}

function fmtBytes(n) {
    if (!Number.isFinite(n)) return String(n);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(1)} ${units[i]}`;
}

/**
 * Delete leftover staged archives on boot.
 *
 * Nothing cleaned the staging dir before 0.4.1: SIGTERM exits immediately, so an
 * add-on stop/restart mid-upload left a multi-GB `.tar` behind. On HA OS the
 * container tmpdir survives a restart, so those orphans accumulated until the
 * host disk filled.
 *
 * @returns {Promise<{removed:number, bytes:number}>}
 */
export async function cleanStagingDir() {
    const dir = tmpDir();
    await mkdir(dir, { recursive: true }).catch(() => {});
    await rm(restoreDir(), { recursive: true, force: true }).catch(() => {}); // an interrupted restore
    await rm(webdavStagingDir(), { recursive: true, force: true }).catch(() => {}); // interrupted transfers
    let names = [];
    try {
        names = await readdir(dir);
    } catch (err) {
        console.warn(`[orchestrator] Staging clean-up: cannot read "${dir}" (${err.message})`);
        return { removed: 0, bytes: 0 };
    }
    let removed = 0;
    let bytes = 0;
    for (const name of names) {
        if (!name.endsWith('.tar')) continue;
        const p = join(dir, name);
        try {
            const st = await stat(p);
            await rm(p, { force: true });
            removed++;
            bytes += st.size;
            console.log(`[orchestrator] Removed stale staged archive "${name}" (${fmtBytes(st.size)})`);
        } catch (err) {
            console.warn(`[orchestrator] Could not remove stale staged archive "${name}": ${err.message}`);
        }
    }
    console.log(removed
        ? `[orchestrator] Staging clean-up: removed ${removed} stale archive(s), reclaimed ${fmtBytes(bytes)} from ${dir}`
        : `[orchestrator] Staging clean-up: nothing stale in ${dir}`);
    return { removed, bytes };
}

/** Free bytes on the filesystem holding `dir`, or null if it can't be read. */
export async function freeSpaceBytes(dir) {
    try {
        const st = await statfs(dir);
        return Number(st.bsize) * Number(st.bavail);
    } catch (err) {
        console.debug(`[orchestrator] statfs("${dir}") failed: ${err.message}`);
        return null;
    }
}

/** A download error for a backup HA lists but no longer serves (stale/phantom). */
export function isNotFoundError(err) {
    return err?.status === 404;
}

/**
 * Is `name` a safe remote backup filename?
 *
 * `name` arrives from an HTTP body (ingress only answers HA's proxy since 0.5.0,
 * but keep the check as defence in depth), and it is interpolated into both a Drive path and a local staging path. A
 * `../../…` payload escaped the Drive folder AND the staging dir — and the
 * restore `finally` `rm()` ran even on failure, i.e. arbitrary file deletion in
 * the container. Only a bare `*.tar` filename is accepted. A `\` is an ordinary
 * character here (Linux, and the CLI's paths): uploads before 0.5.3.5 kept it.
 */
export function isValidRemoteName(name) {
    if (typeof name !== 'string') return false;
    if (name.length === 0 || name.length > 255) return false;
    if (name.includes('/')) return false;
    if (/[\x00-\x1f\x7f]/.test(name)) return false; // control chars incl. NUL
    if (name === '.' || name === '..') return false;
    if (basename(name) !== name) return false;
    return name.endsWith('.tar');
}

function assertValidRemoteName(name) {
    if (!isValidRemoteName(name)) {
        throw new Error(`Invalid backup name "${name}" — must be a plain ".tar" filename with no path separators.`);
    }
}

/** Resolve (and create if needed) the remote backup folder under /my-files. */
export async function remoteFolder() {
    const { driveFolder } = cfg();
    if (cachedFolderKey === driveFolder && cachedFolderPath) return cachedFolderPath;
    const path = await cli.ensureFolder(`/my-files/${driveFolder}`);
    cachedFolderKey = driveFolder;
    cachedFolderPath = path;
    return path;
}

/**
 * A Supervisor backup slug: `create_slug()` in supervisor/backups/utils.py is
 * `sha1(...).hexdigest()[:8]`. (Its schema only says `str`, so an imported backup
 * can carry another slug — hence `knownSlugs` below.)
 */
const HA_SLUG_RE = /^[0-9a-f]{8}$/;

/**
 * Is this remote file one of OURS — `<name> (<slug>).tar`, as `remoteNameFor`
 * writes it? Any other `.tar` the user keeps in the folder is theirs and must
 * never be pruned: a bare `.tar` used to count, and so did any `(…)` suffix,
 * e.g. `Holiday photos (2023).tar`. The slug must look like a Supervisor slug,
 * or be one we actually know (`knownSlugs`: in HA now, or remembered).
 * @param {string} name
 * @param {Set<string>} [knownSlugs]
 */
export function isOurRemoteFile(name, knownSlugs) {
    const slug = slugFromRemoteName(name);
    return slug !== null && (HA_SLUG_RE.test(slug) || !!knownSlugs?.has(slug));
}

/**
 * Classify a backup by NAME into the "automatic" bucket vs the "app" bucket.
 * Home Assistant names its scheduled full backups "Automatic backup <version>";
 * per-add-on and manual backups get other names. Works on BOTH an HA backup's
 * `name` and a Proton remote filename (`<sanitizedName> (<slug>).tar`) — the
 * ` (slug).tar` suffix can't affect a `^`-anchored prefix match, and
 * sanitizeName preserves the leading "Automatic backup" text.
 * @returns {boolean} true = automatic bucket; false = app bucket.
 */
export function isAutomaticBackup(name, prefix) {
    const p = (prefix ?? cfg().automaticNamePrefix).trim();
    if (!p) return false;
    return String(name ?? '').trim().toLowerCase().startsWith(p.toLowerCase());
}

/**
 * Sanitise an HA backup name for use in a remote filename: replace `/`, `\`, any
 * control chars and the glob characters `* ? [ ] { }` with `_`, collapse whitespace,
 * and trim. The CLI expands globs in the LOCAL path it uploads, so an archive staged
 * as `Backup [weekly] (slug).tar` matched no file and never uploaded.
 */
export function sanitizeName(name) {
    return String(name ?? '')
        .replace(/[/\\*?[\]{}\x00-\x1f\x7f]/g, '_') // slashes, globs, control chars
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * The remote filename for an HA backup: `<sanitizedName> (<slug>).tar`. The
 * `(slug)` suffix guarantees uniqueness and enables dedup on the next sync.
 */
export function remoteNameFor(backup) {
    // An unnamed HA backup (seen from a backup job that died mid-creation) used
    // to produce a leading-space filename like " (abc123).tar". The slug is the
    // part that matters, but the name must not be empty.
    const name = sanitizeName(backup?.name) || 'Unnamed backup';
    // The archive is staged under this name and filesystems stop at 255 BYTES:
    // a longer one failed with ENAMETOOLONG on every sync.
    const suffix = ` (${backup?.slug}).tar`;
    const chars = Array.from(name);
    while (chars.length && Buffer.byteLength(chars.join('') + suffix) > 255) chars.pop();
    return `${chars.join('')}${suffix}`;
}

/**
 * Extract the HA backup slug from a remote filename produced by remoteNameFor,
 * i.e. the trailing `(slug).tar`. Returns null if there is no such suffix.
 */
export function slugFromRemoteName(remoteName) {
    if (typeof remoteName !== 'string') return null;
    const m = remoteName.match(/\(([^()]+)\)\.tar$/);
    return m ? m[1] : null;
}

// --- Pure decision logic (no I/O) — unit-tested in test/orchestrator.test.mjs ---

/**
 * Default relative size tolerance when matching an HA backup against its Proton
 * copy, plus an absolute floor.
 *
 * UNITS: the Supervisor reports a backup's `size` in **MB** (`st_size / 1048576`,
 * rounded to 2 dp) and, on recent versions, also `size_bytes`. Proton's
 * `activeRevision.value.claimedSize` is in **bytes**. We normalise HA to bytes
 * (`size_bytes` when present, else `size * 1048576`), so the only intrinsic
 * imprecision is HA's 2-dp rounding (±~5 KiB). The 64 KiB floor covers that with
 * room to spare. There is deliberately NO default relative term: the old 1% let
 * a copy ~51 MB short of a 5 GB backup pass as verified — and a verified copy is
 * what lets "Clean up local backups" delete the only good one.
 */
export const SIZE_TOLERANCE = 0;
const SIZE_TOLERANCE_FLOOR_BYTES = 64 * 1024;

/**
 * An HA backup's size in BYTES, or null if HA didn't report one.
 * @param {{size?:number, size_bytes?:number}} backup
 */
export function haBackupSizeBytes(backup) {
    const direct = Number(backup?.size_bytes ?? backup?.sizeBytes);
    if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
    const mb = Number(backup?.size);
    if (Number.isFinite(mb) && mb > 0) return Math.round(mb * 1024 * 1024);
    return null;
}

/** Do an expected size and a remote size agree within `tolerance` (both bytes)? */
export function sizesMatch(expectedBytes, remoteBytes, tolerance = SIZE_TOLERANCE) {
    if (!Number.isFinite(expectedBytes) || expectedBytes <= 0) return false;
    if (!Number.isFinite(remoteBytes) || remoteBytes <= 0) return false;
    const allowed = Math.max(expectedBytes * Math.abs(tolerance), SIZE_TOLERANCE_FLOOR_BYTES);
    return Math.abs(remoteBytes - expectedBytes) <= allowed;
}

/** Map slug → the Proton entry that claims it (largest size wins on duplicates). */
function remoteEntriesBySlug(remoteEntries) {
    const bySlug = new Map();
    for (const e of remoteEntries || []) {
        const slug = slugFromRemoteName(e?.name);
        if (!slug) continue;
        const prev = bySlug.get(slug);
        if (!prev || (Number(e?.size) || 0) > (Number(prev?.size) || 0)) bySlug.set(slug, e);
    }
    return bySlug;
}

/**
 * Which HA backups are VERIFIABLY mirrored in Proton?
 *
 * A remote file whose name carries `(slug)` is not proof on its own: an upload
 * interrupted after the node became visible under its final name leaves a
 * short/empty file. Before 0.4.1 that counted as "safely offsite", so the next
 * sync skipped it AND "Clean up local backups" could delete the last good local
 * copy — the one data-loss path. A slug is only mirrored when the remote entry
 * also reports a size matching the HA backup's size.
 *
 * A remote entry with **no size**, or an HA backup with **no reported size**, is
 * treated as NOT verified (fail closed: re-upload rather than risk deleting).
 *
 * @param {Array<{slug:string,size?:number,size_bytes?:number}>} haBackups
 * @param {Array<{name:string,size?:number}>} remoteEntries
 * @param {{tolerance?:number}} [opts]
 * @returns {Set<string>} slugs confirmed present AND size-matched in Proton.
 */
export function mirroredSlugs(haBackups, remoteEntries, { tolerance = SIZE_TOLERANCE } = {}) {
    const bySlug = remoteEntriesBySlug(remoteEntries);
    const verified = new Set();
    for (const b of haBackups || []) {
        if (!b || !b.slug) continue;
        const entry = bySlug.get(b.slug);
        if (!entry) continue;
        const expected = haBackupSizeBytes(b);
        const remote = Number(entry.size);
        if (sizesMatch(expected, remote, tolerance)) {
            verified.add(b.slug);
        } else {
            console.warn(
                `[orchestrator] Proton copy of ${b.slug} ("${entry.name}") is NOT verified: `
                + `remote size ${Number.isFinite(remote) ? remote : 'unknown'} vs HA ${expected ?? 'unknown'} bytes `
                + '— treating it as not mirrored (will re-upload; never counted as a reason to delete the local copy).',
            );
        }
    }
    return verified;
}

/**
 * Which HA backups are not yet mirrored in Proton? Dedup by the HA backup slug
 * (parsed from each Proton entry's filename) AND by size (`mirroredSlugs`), so a
 * truncated/partial remote copy is re-uploaded instead of trusted. Returns ALL
 * HA backups — automatic and manual — that aren't verifiably mirrored.
 * @param {Array<{slug:string,name:string,size?:number,size_bytes?:number}>} haBackups
 * @param {Array<{name:string,size?:number}>} remoteEntries - Proton folder entries.
 * @param {{tolerance?:number}} [opts]
 * @returns {Array<{slug:string, name:string, remoteName:string, sizeBytes:number|null}>}
 */
export function selectToUpload(haBackups, remoteEntries, opts) {
    const verified = mirroredSlugs(haBackups, remoteEntries, opts);
    return (haBackups || [])
        .filter((b) => b && b.slug)
        .map((b) => ({
            slug: b.slug,
            name: b.name,
            remoteName: remoteNameFor(b),
            sizeBytes: haBackupSizeBytes(b),
        }))
        .filter((x) => !verified.has(x.slug));
}

/**
 * Which remote files to trash to satisfy Proton retention. Retention is split
 * into two INDEPENDENT buckets by name (isAutomaticBackup): the automatic bucket
 * keeps the newest `keepAutomatic`, the app bucket the newest `keepApp`. Within
 * each bucket, sort by DATE (newest first, `withResolvedDates`) and return
 * everything beyond that bucket's keep. keep<=0 for a bucket keeps ALL of it, so
 * an app-backup burst can never evict the automatic backups. Only our own
 * `(slug).tar` files are considered (`isOurRemoteFile`).
 * @param {Array<{name:string,date?:string}>} entries
 * @param {number} keepAutomatic - newest automatic backups to keep; <=0 = keep all.
 * @param {number} keepApp - newest app backups to keep; <=0 = keep all.
 * @param {Set<string>} [knownSlugs] - HA/remembered slugs, see `isOurRemoteFile`.
 * @returns {string[]} remote filenames to trash (from both buckets).
 */
export function selectProtonToPrune(entries, keepAutomatic, keepApp, knownSlugs) {
    const ours = (entries || []).filter((e) => isOurRemoteFile(e.name, knownSlugs));
    const ts = (e) => {
        const t = new Date(e?.date ?? NaN).getTime();
        return Number.isNaN(t) ? null : t;
    };
    const pruneBucket = (bucket, keep) => {
        if (!keep || keep <= 0) return [];
        // Entries whose date we could not establish are NEVER pruned — we cannot
        // say which is newest, and guessing means deleting the wrong backup. They
        // still occupy keep slots, so retention stays roughly honest.
        // They do NOT take keep slots: they are typically old, and letting them
        // count meant the just-uploaded (dated) backup was trashed every sync.
        const dated = bucket.filter((e) => ts(e) !== null);
        const undated = bucket.length - dated.length;
        if (undated > 0) {
            console.warn(`[orchestrator] ${undated} Proton backup(s) have no usable date — keeping them (cannot order safely)`);
        }
        return dated
            .slice()
            .sort((a, b) => ts(b) - ts(a)) // newest first
            .slice(keep)
            .map((e) => e.name);
    };
    const automatic = ours.filter((e) => isAutomaticBackup(e.name));
    const app = ours.filter((e) => !isAutomaticBackup(e.name));
    return [...pruneBucket(automatic, keepAutomatic), ...pruneBucket(app, keepApp)];
}

/**
 * Fill in each Proton entry's date from the matching Home Assistant backup, which
 * is authoritative — the CLI sometimes omits `modificationTime`/`creationTime`,
 * and an upload rewrites the remote timestamp anyway. A backup no longer in HA
 * uses the HA date remembered while it was (`known`). With neither, the entry
 * is left UNDATED — never the Proton-reported date: that is the UPLOAD time, and
 * mixing it in made a late (backlog) upload look newest, so the really newest
 * backups were trashed. Undated entries are never pruned and take no keep slot.
 * Pure.
 *
 * @param {Array<{name:string,date?:string}>} entries
 * @param {Array<{slug:string,date?:string}>} haBackups
 * @param {Record<string,{date?:string,size?:number|null}>} [known] - from `rememberBackups`.
 */
export function withResolvedDates(entries, haBackups, known = {}) {
    const bySlug = new Map((haBackups || []).filter((b) => b?.slug).map((b) => [b.slug, b.date]));
    return (entries || []).map((e) => {
        const slug = slugFromRemoteName(e?.name);
        const date = bySlug.get(slug) || (slug && Object.hasOwn(known, slug) ? known[slug]?.date : undefined);
        return { ...e, date: date || undefined };
    });
}

/**
 * The Proton entries retention may count and prune: dates resolved, and copies
 * that FAIL verification left out — against their HA backup, or against the
 * size remembered for a backup that has since left HA. Counted, a broken copy
 * took a keep slot and the oldest GOOD copy was pruned instead. So did a broken
 * copy next to its good re-upload under another name: one entry per slug. Pure.
 */
export function retentionEntries(remoteEntries, haBackups, known = {}) {
    const haSlugs = new Set((haBackups || []).filter((b) => b?.slug).map((b) => b.slug));
    // Reference sizes: HA's own, plus the remembered size of backups HA no longer has.
    const references = [
        ...(haBackups || []),
        ...Object.entries(known)
            .filter(([slug, k]) => !haSlugs.has(slug) && k?.size)
            .map(([slug, k]) => ({ slug, size_bytes: k.size })),
    ];
    const checkable = new Set(references.map((b) => b?.slug));
    const verified = mirroredSlugs(references, remoteEntries);
    const best = remoteEntriesBySlug(remoteEntries);
    const countable = (remoteEntries || []).filter((e) => {
        const slug = slugFromRemoteName(e?.name);
        return !checkable.has(slug) || (verified.has(slug) && best.get(slug) === e);
    });
    const resolved = withResolvedDates(countable, haBackups, known);
    const unknown = resolved.filter((e) => !e.date && isOurRemoteFile(e.name, knownSlugsOf(haBackups, known)));
    if (unknown.length) {
        console.warn(`[orchestrator] ${unknown.length} Proton backup(s) have no known Home Assistant date `
            + `(uploaded before 0.5.0 and since deleted from HA): ${unknown.map((e) => e.name).join(', ')} — `
            + 'retention keeps them and does not count them; delete them from the panel if you no longer need them.');
    }
    return resolved;
}

/**
 * Drop the uploads that Proton retention would trash straight after: an HA
 * backup older than the newest `keep` is otherwise uploaded, pruned, and
 * uploaded again on every sync, forever. Pure.
 *
 * @param {ReturnType<typeof selectToUpload>} toUpload
 * @returns {ReturnType<typeof selectToUpload>} the uploads worth doing.
 */
export function selectUploadsWithinRetention(toUpload, remoteEntries, haBackups, known, keepAutomatic, keepApp) {
    if (!(keepAutomatic > 0) && !(keepApp > 0)) return toUpload;
    const pending = new Set(toUpload.map((x) => x.slug));
    // Proton after this sync: every copy not about to be (re)uploaded, plus the uploads.
    const after = [
        ...(remoteEntries || []).filter((e) => !pending.has(slugFromRemoteName(e?.name))),
        ...toUpload.map((x) => ({ name: x.remoteName })),
    ];
    const doomed = new Set(selectProtonToPrune(
        withResolvedDates(after, haBackups, known), keepAutomatic, keepApp, knownSlugsOf(haBackups, known),
    ));
    return toUpload.filter((x) => !doomed.has(x.remoteName));
}

/** Every slug we know is an HA backup: in HA now, or remembered from before. */
function knownSlugsOf(haBackups, known) {
    return new Set([...(haBackups || []).map((b) => b?.slug).filter(Boolean), ...Object.keys(known || {})]);
}

/** Where the slug → {date, size} map lives (persistent, survives HA-side deletion). */
function datesFile() {
    return join(process.env.DATA_DIR || '/data', 'backup-dates.json');
}

/**
 * Remember each HA backup's date and size, so retention can still order a
 * backup by its REAL date — and size-check its Proton copy — after it has been
 * deleted from HA. Entries whose backup is in neither HA nor Proton are dropped,
 * so the file stays small. Best-effort: a read/write failure only means those
 * copies count as undated.
 * @returns {Promise<Record<string,{date?:string,size:number|null}>>} by slug
 */
async function rememberBackups(haBackups, remoteEntries) {
    const file = datesFile();
    let known = {};
    try {
        known = JSON.parse(await readFile(file, 'utf8')) || {};
    } catch (err) {
        // Missing on the first run is normal; anything else loses every
        // remembered date, so say so rather than resetting silently.
        if (err.code !== 'ENOENT') {
            console.warn(`[orchestrator] ${file} is unreadable (${err.message}) — starting it afresh; `
                + 'backups already gone from HA will count as undated');
        }
    }
    for (const b of haBackups || []) {
        if (b?.slug && b.date) known[b.slug] = { date: b.date, size: haBackupSizeBytes(b) };
    }
    const live = new Set([
        ...(haBackups || []).map((b) => b?.slug),
        ...(remoteEntries || []).map((e) => slugFromRemoteName(e?.name)),
    ]);
    for (const slug of Object.keys(known)) if (!live.has(slug)) delete known[slug];
    // Temp file + rename: a crash mid-write must not leave a truncated file.
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(known))
        .then(() => rename(tmp, file))
        .catch((err) => console.warn(`[orchestrator] Could not save backup dates to ${file}: ${err.message}`));
    return known;
}

/**
 * Split HA backups into the two retention buckets and report the counts, so a
 * misconfigured `automatic_name_prefix` (e.g. a non-English Home Assistant) is
 * visible instead of silently dumping every scheduled backup into the app bucket.
 */
export function bucketCounts(haBackups) {
    const ours = (haBackups || []).filter((b) => b && b.slug);
    const automatic = ours.filter((b) => isAutomaticBackup(b.name)).length;
    return { automatic, app: ours.length - automatic, total: ours.length };
}

/** Clear the last error shown in the UI. */
export function clearError() {
    state.lastError = null;
    state.errors = [];
}

/**
 * Plan the manual HA clean-up: which backups retention wants gone (`candidates`),
 * which of those are safe to delete because they're confirmed in Proton
 * (`toDelete`), and how many were held back (`skippedNotInProton`).
 *
 * Split into two INDEPENDENT buckets by name (isAutomaticBackup): per bucket,
 * candidates are the oldest beyond that bucket's keep (keep<=0 = none of it).
 *
 * SAFETY: `toDelete` is always a subset of `candidates` filtered by
 * `protonSlugs` — an un-mirrored backup is NEVER returned, in either bucket, no
 * matter how old. Callers MUST pass a size-verified set (`mirroredSlugs`), never
 * one built from filenames alone.
 *
 * @param {Array<{slug:string,name?:string,date?:string}>} haBackups
 * @param {Set<string>|string[]} protonSlugs - slugs confirmed present in Proton.
 * @param {number} keepAutomatic - newest automatic backups to keep; <=0 = delete none.
 * @param {number} keepApp - newest app backups to keep; <=0 = delete none.
 */
export function planHALocalPrune(haBackups, protonSlugs, keepAutomatic, keepApp) {
    const inProton = protonSlugs instanceof Set ? protonSlugs : new Set(protonSlugs || []);
    const ours = (haBackups || []).filter((b) => b && b.slug);
    // Oldest first. A missing/unparseable date sorts as NEWEST, so it is never
    // picked for deletion first (and the comparator can't return NaN, which
    // made the order — and so what got deleted — arbitrary).
    const ts = (b) => {
        const t = new Date(b.date ?? NaN).getTime();
        return Number.isNaN(t) ? Infinity : t;
    };
    const byDateAsc = (a, b) => (ts(a) > ts(b)) - (ts(a) < ts(b));
    const excess = (bucket, keep) => {
        if (!keep || keep <= 0) return [];
        const sorted = bucket.slice().sort(byDateAsc);
        const n = sorted.length - keep;
        return n > 0 ? sorted.slice(0, n) : [];
    };
    const automatic = ours.filter((b) => isAutomaticBackup(b.name));
    const app = ours.filter((b) => !isAutomaticBackup(b.name));
    const candidates = [...excess(automatic, keepAutomatic), ...excess(app, keepApp)];
    const toDelete = candidates.filter((b) => inProton.has(b.slug)).map((b) => b.slug);
    return { candidates, toDelete, skippedNotInProton: candidates.length - toDelete.length };
}

// setTimeout's ceiling: a longer delay (> ~596 h) silently becomes 1 ms, which
// used to run syncs back to back forever.
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Longer intervals are clamped to this (no schema cap: it would stop existing installs starting). */
export const MAX_SYNC_INTERVAL_HOURS = Math.floor(MAX_TIMER_MS / 3600000);
let syncTimer = null;

/**
 * (Re)arm the single sync timer. Chained timeouts rather than setInterval, so
 * the next sync is always one interval after the last one FINISHED (no drift
 * from `nextSyncEpoch`) and a changed interval takes effect at once.
 *
 * @param {number} [delayMs] - default: the configured interval; with an
 *   interval of 0 nothing further is scheduled.
 */
export function scheduleNextSync(delayMs) {
    clearTimeout(syncTimer);
    syncTimer = null;
    let delay = delayMs;
    if (delay == null) {
        const hours = cfg().intervalHours;
        if (hours <= 0) {
            state.nextSyncEpoch = null;
            return;
        }
        delay = hours * 3600 * 1000;
    }
    delay = Math.min(delay, MAX_TIMER_MS);
    state.nextSyncEpoch = Date.now() + delay;
    syncTimer = setTimeout(() => {
        syncTimer = null;
        if (syncing) { // e.g. a backup-location transfer: soon, not an interval later
            scheduleNextSync(60 * 1000);
            return;
        }
        runSync()
            .catch((err) => console.error(`[orchestrator] Scheduled sync error: ${err.message}`))
            // A settings change during the sync may already have re-armed it.
            .finally(() => { if (!syncTimer) scheduleNextSync(); });
    }, delay);
    syncTimer.unref?.(); // the ingress server keeps the process alive
}

export function getStatus() {
    return {
        lastSync: state.lastSync,
        lastError: state.lastError,
        nextSyncEpoch: state.nextSyncEpoch,
        needsLogin: state.needsLogin,
        errors: state.errors.slice(),
        syncing,
        activity: state.activity,
        // Elapsed computed here, not in the browser, so a skewed client clock can't distort it.
        progress: state.progress && { ...state.progress, elapsedMs: Date.now() - state.progress.startedAt },
    };
}

/** The filename Home Assistant gives an archive in the backup location. */
const HA_ARCHIVE_RE = /_\d{4}-\d\d-\d\d_\d\d\.\d\d_\d{8}\.tar$/;

/**
 * List the mirrored backups currently in Proton Drive (for the UI), plus
 * archives from the backup location without their metadata (`incomplete`): the
 * add-on stopped between the two uploads, so HA doesn't list them. Shown rather
 * than deleted, because HA's `webdav.upload_file` action can put one there on
 * purpose. Returns [{ name, size?, date?, incomplete? }] where `name` is the remote filename (the id used by
 * restore/delete) and `date` comes from the Proton entry. Throws when the folder
 * can't be read: the panel used to show that as "No backups in Proton Drive".
 */
export async function listProtonBackups() {
    const folder = await remoteFolder();
    const entries = await cli.listStrict(folder);
    const names = new Set(entries.map((e) => e.name));
    const incomplete = (name) => HA_ARCHIVE_RE.test(name) && !names.has(name.replace(/\.tar$/, '.metadata.json'));
    return entries
        .filter((e) => isOurRemoteFile(e.name) || incomplete(e.name))
        .map((e) => ({ name: e.name, size: e.size, date: e.date, ...(incomplete(e.name) && { incomplete: true }) }));
}

/**
 * Trash one remote backup and, with `permanently_delete` on, purge it from the
 * Proton trash too — trashed files still count against the storage quota.
 */
async function removeRemote(folder, name) {
    const purge = await trashRemote(folder, name);
    await purge();
}

/**
 * The first half of `removeRemote`: trash the file, and return the function that
 * purges it from the trash (a no-op without `permanently_delete`).
 */
export async function trashRemote(folder, name) {
    const permanently = cfg().permanentlyDelete;
    // Only the node trashed HERE is purged — not older same-named trash.
    const alreadyTrashed = permanently ? await cli.trashedUids(name) : [];
    await cli.trash(`${folder}/${name}`);
    return async () => {
        if (permanently) await cli.deleteFromTrash(name, { keep: alreadyTrashed });
    };
}

/** Delete one mirrored backup (trash, or permanently) by its remote filename. */
export async function deleteProtonBackup(remoteName) {
    assertValidRemoteName(remoteName); // never let a caller escape the folder
    return exclusively(async () => {
        setActivity(`Deleting ${remoteName} from Proton Drive…`);
        const folder = await remoteFolder();
        // Validated as a bare filename above, so no escaping is needed here.
        await removeRemote(folder, remoteName);
    });
}

/**
 * Ensure we have a working CLI session. Does NOT auto-login — the UI drives
 * sign-in. Sets state.needsLogin when disconnected and returns false; clears it
 * and returns true when connected.
 */
export async function ensureSession() {
    const connected = await cli.isConnected();
    state.needsLogin = !connected;
    if (!connected) {
        console.debug('[orchestrator] ensureSession: not logged in (needsLogin=true)');
    } else {
        console.debug('[orchestrator] ensureSession: session OK');
    }
    return connected;
}

/** Report `path`'s size to `onSize` every 2 s until the returned stop() is called. */
function watchFileSize(path, onSize) {
    let stopped = false;
    const timer = setInterval(() => {
        stat(path).then((st) => { if (!stopped) onSize(st.size); }, () => {});
    }, 2000);
    return () => { stopped = true; clearInterval(timer); };
}

async function syncBackupsToProton() {
    const folder = await remoteFolder();
    console.debug('[orchestrator] syncBackupsToProton: listing HA and Proton backups...');
    // STRICT list: a failed/unparseable listing must abort the sync. Treated as
    // "empty" it would look like nothing is mirrored and re-upload EVERYTHING
    // with `-c replace` (tens of GB) while resetting every modificationTime,
    // which is what Proton retention sorts by.
    const [haBackups, remoteEntries] = await Promise.all([
        supervisor.listBackups(),
        cli.listStrict(folder),
    ]);

    // Dedup by HA slug + size — every HA backup (automatic + manual) that isn't
    // verifiably mirrored in Proton — minus the ones retention would trash at once.
    const known = await rememberBackups(haBackups, remoteEntries);
    const { keepAutomaticInProton, keepAppInProton } = cfg();
    const missing = selectToUpload(haBackups, remoteEntries);
    const toUpload = selectUploadsWithinRetention(
        missing, remoteEntries, haBackups, known, keepAutomaticInProton, keepAppInProton,
    );
    if (toUpload.length < missing.length) {
        console.log(`[orchestrator] Not uploading ${missing.length - toUpload.length} backup(s) older than the Proton keep-count (they would be pruned straight away)`);
    }
    const buckets = bucketCounts(haBackups);
    if (buckets.total > 0 && buckets.automatic === 0) {
        console.warn(`[orchestrator] None of the ${buckets.total} Home Assistant backups match the automatic prefix `
            + `"${cfg().automaticNamePrefix}" — they are all being treated as "app" `
            + 'backups, so keep_automatic_* does nothing. Set automatic_name_prefix to match your backup names.');
    }
    console.debug(`[orchestrator] HA backups: ${haBackups.length}, Proton files: ${remoteEntries.length}, to upload: ${toUpload.length}`);

    await mkdir(tmpDir(), { recursive: true });

    let uploaded = 0;
    let errors = 0;
    let skipped = 0;
    for (const [i, item] of toUpload.entries()) {
        // Step + byte progress, so a multi-GB transfer visibly moves.
        let step = { phase: null, startedAt: 0 };
        const show = (phase, bytes) => {
            if (step.phase !== phase) step = { phase, startedAt: Date.now() };
            setActivity(`Uploading ${i + 1} of ${toUpload.length}: ${item.name}`, {
                index: i + 1, total: toUpload.length, phase, bytes, totalBytes: item.sizeBytes || null,
                startedAt: step.startedAt,
            });
        };
        show('download', 0);
        // Stage the local file under its final remote name so the CLI upload
        // (which derives the remote name from the local basename) produces
        // `<sanitizedName> (<slug>).tar` remotely.
        const tmpPath = join(tmpDir(), item.remoteName);
        try {
            // Don't start a multi-GB download that can't fit — a half-written
            // archive would fail the upload and fill the host disk.
            if (item.sizeBytes) {
                const free = await freeSpaceBytes(tmpDir());
                if (free != null && free < item.sizeBytes) {
                    errors++; // not backed up — a failure, not a benign skip
                    recordError(`Not enough space to stage ${item.slug} ("${item.name}"): needs ${fmtBytes(item.sizeBytes)}, only ${fmtBytes(free)} free in ${tmpDir()}.`);
                    continue;
                }
            }
            console.log(`[orchestrator] Uploading HA backup ${item.slug} ("${item.name}") to Proton`);
            console.debug(`[orchestrator] Downloading from Supervisor → ${tmpPath}`);
            const stopWatch = watchFileSize(tmpPath, (bytes) => show('download', bytes));
            try {
                await supervisor.downloadBackup(item.slug, tmpPath);
            } finally {
                stopWatch();
            }
            console.debug(`[orchestrator] Uploading "${item.remoteName}" to Drive folder "${folder}"...`);
            // The CLI prints no byte progress, so the upload shows elapsed time, not a %.
            show('upload', null);
            await cli.uploadFile(tmpPath, folder, { conflictStrategy: 'replace' });
            uploaded++;
            console.debug(`[orchestrator] Upload of "${item.remoteName}" complete`);
        } catch (err) {
            if (isNotFoundError(err)) {
                // HA lists this backup but no longer serves it (stale/phantom
                // entry). Nothing we can upload — skip quietly, don't raise a
                // hard error that dominates the UI on every sync.
                skipped++;
                console.warn(`[orchestrator] Skipping ${item.slug} ("${item.name}") — HA no longer serves this backup (404); likely a stale/removed entry, delete it in HA to silence this.`);
            } else {
                errors++;
                recordError(`Upload of ${item.slug} failed: ${describeError(err)}`);
            }
        } finally {
            await rm(tmpPath, { force: true }).catch(() => {});
        }
    }
    console.debug(`[orchestrator] syncBackupsToProton done: ${uploaded} uploaded, ${skipped} skipped, ${errors} errors`);
    return { uploaded, skipped, errors };
}

export async function pruneProton() {
    const { keepAutomaticInProton, keepAppInProton } = cfg();
    if (keepAutomaticInProton <= 0 && keepAppInProton <= 0) {
        console.debug('[orchestrator] pruneProton: retention disabled (both buckets keep all), skipping');
        return 0;
    }

    const folder = await remoteFolder();
    // STRICT: pruning off a false-empty listing is a no-op, but pruning off a
    // PARTIAL one would trash the wrong files — fail the sync loudly instead.
    // The HA listing is required too: without it every date falls back to the
    // Proton upload time and retention would trash by the wrong order.
    const [rawEntries, haBackups] = await Promise.all([
        cli.listStrict(folder),
        supervisor.listBackups(),
    ]);
    const known = await rememberBackups(haBackups, rawEntries);
    const entries = retentionEntries(rawEntries, haBackups, known);
    const toPrune = selectProtonToPrune(entries, keepAutomaticInProton, keepAppInProton, knownSlugsOf(haBackups, known));
    console.debug(`[orchestrator] pruneProton: keep_automatic=${keepAutomaticInProton} keep_app=${keepAppInProton} to_prune=${toPrune.length}`);
    let failed = 0;
    for (const name of toPrune) {
        try {
            console.log(`[orchestrator] Pruning Proton backup "${name}"`);
            await removeRemote(folder, name);
        } catch (err) {
            failed++;
            recordError(`Proton prune failed: ${describeError(err)}`);
        }
    }
    return failed;
}

/**
 * Manually delete local HA backups beyond the newest keep-count PER BUCKET
 * (`keep_automatic_in_ha` / `keep_app_in_ha`), but ONLY ones confirmed present
 * in Proton (SAFETY: never delete an un-mirrored backup, in either bucket).
 * Never runs automatically. Returns { deleted, skippedNotInProton }.
 */
export function pruneHALocalNow() {
    return exclusively(async () => {
        // Its safety check knows only the mirror's own copies.
        if (location?.active) throw new Error(LOCATION_MESSAGE);
        setActivity('Cleaning up local Home Assistant backups…');
        return pruneHALocal();
    });
}

async function pruneHALocal() {
    const { keepAutomaticInHA, keepAppInHA } = cfg();
    if (keepAutomaticInHA <= 0 && keepAppInHA <= 0) {
        console.debug('[orchestrator] pruneHALocalNow: HA retention disabled (both buckets 0)');
        return { deleted: 0, skippedNotInProton: 0 };
    }

    const folder = await remoteFolder();
    // STRICT: this path DELETES local backups, so it must never run on a
    // half-read listing.
    const [haBackups, remoteEntries] = await Promise.all([
        supervisor.listBackups(),
        cli.listStrict(folder),
    ]);
    // Remember dates/sizes before anything leaves HA, so retention can still
    // order and verify the Proton copies of the backups deleted below.
    await rememberBackups(haBackups, remoteEntries);
    // SIZE-VERIFIED slugs only: a remote file that exists but doesn't match the
    // HA backup's size is not proof the backup is safely offsite (H4).
    const protonSlugs = mirroredSlugs(haBackups, remoteEntries);

    // Candidates per bucket = the oldest backups beyond that bucket's keep (what
    // retention wants gone). Of those, we only actually delete ones in Proton;
    // the difference is reported as "skipped, not yet in Proton".
    const { candidates, toDelete, skippedNotInProton } =
        planHALocalPrune(haBackups, protonSlugs, keepAutomaticInHA, keepAppInHA);
    const candidateCount = candidates.length;

    console.debug(`[orchestrator] pruneHALocalNow: keep_automatic=${keepAutomaticInHA} keep_app=${keepAppInHA} total_ha=${(haBackups || []).length} candidates=${candidateCount} to_delete=${toDelete.length} skipped_not_in_proton=${skippedNotInProton}`);

    let deleted = 0;
    let failed = 0;
    for (const slug of toDelete) {
        try {
            console.log(`[orchestrator] Deleting local HA backup ${slug} (confirmed present in Proton)`);
            await supervisor.deleteBackup(slug);
            deleted++;
        } catch (err) {
            failed++;
            recordError(`HA clean-up failed for ${slug}: ${describeError(err)}`);
        }
    }
    // Report what actually happened, not what was planned.
    return { deleted, failed, skippedNotInProton };
}

const BUSY_MESSAGE = 'A sync, backup or restore is already running — try again when it finishes.';

/**
 * Run `fn` holding the single operation lock (`syncing`) — every operation that
 * touches backups goes through here, so none can overlap another (a delete or
 * local clean-up used to run straight through a sync). Throws an error with
 * `busy: true` instead of waiting when the lock is taken. The check and the
 * take happen synchronously, before the first await, so two callers can't both
 * get in.
 */
async function exclusively(fn) {
    if (syncing) throw Object.assign(new Error(BUSY_MESSAGE), { busy: true });
    syncing = true;
    try {
        return await fn();
    } finally {
        syncing = false;
        setActivity(null);
    }
}

/**
 * `exclusively`, but waiting for the lock instead of failing when it is taken.
 * ponytail: polling, no queue — order among waiters is not guaranteed; make it a
 * promise queue if that ever matters.
 */
export async function whenIdle(fn) {
    while (syncing) await new Promise((resolve) => setTimeout(resolve, 100));
    return exclusively(fn);
}

/** The connection check every sync-like operation starts with. */
async function requireSession() {
    setActivity('Checking connection…');
    if (await ensureSession()) return true;
    state.lastError = 'Not connected to Proton Drive — sign in from the Web UI.';
    console.warn('[orchestrator] Not connected — skipping (awaiting login)');
    return false;
}

/**
 * Upload what's missing, then prune Proton; records lastSync only when both
 * went through without an error (lastSync = last SUCCESSFUL sync).
 * @returns {Promise<number>} failures
 */
async function mirrorAndPrune() {
    setActivity('Checking Proton Drive…');
    const { errors } = await syncBackupsToProton();
    setActivity('Pruning old Proton backups…');
    const failures = errors + await pruneProton();
    if (!failures) state.lastSync = new Date().toISOString();
    return failures;
}

const ALERT_ID = 'proton_drive_backup';
// The message currently notified, so it isn't re-sent each sync. Starts
// UNKNOWN (undefined), not "none": a notification raised before a restart is
// still in HA, so the first good sync dismisses it.
let alertShown;

/**
 * Raise a Home Assistant notification when a sync failed or the add-on needs a
 * sign-in, and clear it once a sync succeeds. Without it, a broken backup was
 * only visible to someone who happened to open the panel. Best-effort.
 */
async function updateAlert() {
    const problem = state.needsLogin
        ? 'Proton Drive is not connected, so backups are not being copied. Open the Proton Backup panel and press **Connect**.'
        : (state.lastError ? `The last sync to Proton Drive failed: ${state.lastError}` : null);
    try {
        if (problem && problem !== alertShown) {
            await supervisor.notify(ALERT_ID, 'Proton Drive Backup', problem);
            alertShown = problem;
        } else if (!problem && alertShown !== null) {
            await supervisor.dismissNotification(ALERT_ID);
            alertShown = null;
        }
    } catch (err) {
        console.warn(`[orchestrator] Could not update the Home Assistant notification: ${err.message}`);
    }
}

export async function runSync() {
    if (syncing) {
        console.warn('[orchestrator] runSync: a sync is already running — skipping this trigger');
        return;
    }
    await exclusively(async () => {
        try {
            state.lastError = null;
            if (!(await requireSession())) return;
            // Home Assistant is in charge. What's left is telling the user when that
            // stopped working: the session check above, and backups not arriving
            // (location switched off for automatic backups, integration removed…).
            if (location?.active) {
                if (Date.now() - location.lastStored > LOCATION_STALE_MS) {
                    throw new Error('Home Assistant has not stored an automatic backup in Proton Drive for over 8 days. '
                        + 'Check the location under Settings → System → Backups, or turn the backup location off in the panel.');
                }
                return;
            }
            const failures = await mirrorAndPrune();
            if (failures) {
                console.error(`[orchestrator] Sync finished with ${failures} error(s) — last successful sync stays ${state.lastSync || 'never'}`);
            } else {
                console.log(`[orchestrator] Sync complete at ${state.lastSync}`);
            }
        } catch (err) {
            state.lastError = describeError(err);
            console.error(`[orchestrator] Sync failed: ${state.lastError}`);
        } finally {
            await updateAlert(); // also after the early returns above
        }
    });
}

/**
 * Manually create a new full HA backup on demand, then mirror it to Proton.
 * On-demand only (no automatic/scheduled creation). Never throws out — records
 * state.lastError like runSync, and honours the single-operation lock.
 */
export async function createBackupNow() {
    if (syncing) {
        console.warn('[orchestrator] createBackupNow: a sync/backup is already running — skipping');
        return;
    }
    await exclusively(async () => {
        try {
            state.lastError = null;
            if (!(await requireSession())) return;
            if (location?.active) throw new Error(LOCATION_MESSAGE);
            const { backupPassword } = cfg();
            const name = `Manual backup ${new Date().toISOString()}`;
            setActivity('Creating Home Assistant backup…');
            console.log(`[orchestrator] Creating manual HA backup "${name}"`);
            try {
                await supervisor.createBackup({ name, password: backupPassword });
                console.debug('[orchestrator] Manual backup created');
            } catch (err) {
                const msg = describeError(err);
                state.lastError = /freeze|not running|blocked from execution/i.test(msg)
                    ? 'Home Assistant is busy (a backup/operation is already running) — try again shortly.'
                    : `Backup creation failed: ${msg}`;
                console.error(`[orchestrator] ${state.lastError}`);
                return;
            }
            // Mirror the just-created backup (and any others) to Proton.
            const failures = await mirrorAndPrune();
            if (failures) console.error(`[orchestrator] Manual backup created, but syncing it had ${failures} error(s)`);
            else console.log('[orchestrator] Manual backup created and synced');
        } catch (err) {
            state.lastError = describeError(err);
            console.error(`[orchestrator] Manual backup failed: ${state.lastError}`);
        } finally {
            await updateAlert(); // also after the early returns above
        }
    });
}

/**
 * Restore a Proton backup (identified by its remote filename) into HA:
 * download it, upload it to the Supervisor, then start a full restore. When HA
 * still has the same backup, its own copy is restored and nothing is downloaded.
 *
 * Takes the same single-operation guard as a sync and publishes `activity`, so
 * the UI no longer says "Idle" through a multi-GB restore and a concurrent sync
 * can't stage into the same tmp dir. Records `state.lastError` on failure (the
 * caller is fire-and-forget) and rethrows for callers that do await.
 */
export async function restoreToHA(remoteName) {
    assertValidRemoteName(remoteName); // path traversal guard (also in the route)
    return exclusively(() => restore(remoteName));
}

/**
 * The slug of HA's own copy of this Proton backup, or null. Same slug and same size:
 * the test that also lets "Clean up local backups" trust the Proton copy.
 */
async function localCopyOf(folder, remoteName) {
    const slug = slugFromRemoteName(remoteName);
    const local = slug && (await supervisor.listBackups()).find((b) => b.slug === slug);
    if (!local) return null;
    const remote = (await cli.listStrict(folder)).find((e) => e.name === remoteName);
    return sizesMatch(haBackupSizeBytes(local), remote?.size) ? slug : null;
}

async function restore(remoteName) {
    const { backupPassword } = cfg();
    console.debug(`[orchestrator] restoreToHA: remoteName="${remoteName}"`);
    try {
        state.lastError = null;
        setActivity(`Restoring ${remoteName}: checking connection…`);
        const connected = await ensureSession();
        if (!connected) throw new Error('Not connected to Proton Drive — sign in from the Web UI.');

        const folder = await remoteFolder();
        // Any trouble with the local copy falls through to the download: a damaged
        // one may be the very reason for restoring from Proton.
        try {
            const slug = await localCopyOf(folder, remoteName);
            if (slug) {
                console.log(`[orchestrator] Restoring "${remoteName}" from Home Assistant's own copy (slug ${slug})`);
                setActivity(`Restoring ${remoteName}: Home Assistant is restoring its own copy…`);
                await supervisor.restoreBackup(slug, backupPassword);
                return { slug };
            }
        } catch (err) {
            console.warn(`[orchestrator] Local copy of "${remoteName}" not usable (${describeError(err)}), downloading it from Proton Drive`);
        }

        // A folder of its own, emptied first: a leftover must not be what gets
        // restored, and the CLI saves `: < > " | ? * \` as `_`, so the local
        // filename is whatever turns up here, not remoteName.
        const dir = restoreDir();
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });

        console.log(`[orchestrator] Restoring Proton backup "${remoteName}"`);
        setActivity(`Restoring ${remoteName}: downloading from Proton Drive…`);
        console.debug('[orchestrator] restoreToHA: downloading from Drive...');
        await cli.downloadPath(`${folder}/${remoteName}`, dir);
        const [file] = await readdir(dir);
        if (!file) throw new Error('Proton Drive reported success but downloaded nothing.');
        setActivity(`Restoring ${remoteName}: uploading to Home Assistant…`);
        console.debug('[orchestrator] restoreToHA: uploading to Supervisor...');
        const slug = await supervisor.uploadBackup(join(dir, file));
        setActivity(`Restoring ${remoteName}: Home Assistant is restoring…`);
        console.debug(`[orchestrator] restoreToHA: starting HA restore for slug=${slug}...`);
        await supervisor.restoreBackup(slug, backupPassword);
        console.log(`[orchestrator] Restore of "${remoteName}" started (slug ${slug})`);
        return { slug };
    } catch (err) {
        recordError(`Restore of "${remoteName}" failed: ${describeError(err)}`);
        throw err;
    } finally {
        await rm(restoreDir(), { recursive: true, force: true }).catch(() => {});
    }
}
