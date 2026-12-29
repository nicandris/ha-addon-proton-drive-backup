#!/usr/bin/env node
/**
 * A fake `proton-drive` that really stores files, in $FAKE_STORE/{my-files,trash}
 * (fake-proton-drive.mjs only plays back canned answers). FAKE_DELAY_MS slows
 * every call; a file $FAKE_STORE/fail-<command> makes that command fail, and
 * $FAKE_STORE/hang-login keeps a sign-in waiting for its browser.
 */
import fs from 'node:fs';
import { basename, join } from 'node:path';

const root = process.env.FAKE_STORE;
if (!root) process.exit(0); // `node --test` also runs the files in here
const [group, cmd, ...rest] = process.argv.slice(2);
const args = rest.filter((a, i) => a !== '-j' && a !== '-f' && rest[i - 1] !== '-f');
const local = (p) => join(root, p.replace(/^\/trash\/uid-/, '/trash/'));
const fail = (msg) => { process.stderr.write(`${msg}\n`); process.exit(1); };

for (const d of ['my-files', 'trash']) fs.mkdirSync(join(root, d), { recursive: true });
fs.appendFileSync(join(root, 'calls.log'), `${cmd} ${args.map((a) => basename(a)).join(' ')}\n`);
await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY_MS || 0)));
if (fs.existsSync(join(root, `fail-${cmd}`))) fail(`${cmd} failed`);
if (cmd === 'login' && fs.existsSync(join(root, 'hang-login'))) await new Promise((r) => setTimeout(r, 60000));
if (group !== 'filesystem') process.exit(0);

if (cmd === 'info') {
    if (!fs.existsSync(local(args[0]))) fail('not found');
} else if (cmd === 'create-folder') {
    fs.mkdirSync(join(local(args[0]), args[1]));
} else if (cmd === 'list') {
    process.stdout.write(JSON.stringify(fs.readdirSync(local(args[0])).map((n) => {
        const st = fs.statSync(join(local(args[0]), n));
        return {
            name: { ok: true, value: n },
            type: st.isDirectory() ? 'folder' : 'file',
            uid: `uid-${n}`,
            activeRevision: { ok: true, value: { claimedSize: st.size } },
            modificationTime: st.mtime.toISOString(),
        };
    })));
} else if (cmd === 'upload') {
    fs.copyFileSync(args[0], join(local(args[1]), basename(args[0])));
} else if (cmd === 'download') {
    for (const p of args.slice(0, -1)) fs.copyFileSync(local(p), join(args.at(-1), basename(p)));
} else if (cmd === 'trash' && fs.existsSync(join(root, 'refuse-trash'))) {
    console.log(`❌ ${basename(args[0])}: refused`); // and exit 0, like the real CLI
} else if (cmd === 'trash') {
    fs.renameSync(local(args[0]), join(root, 'trash', basename(args[0])));
} else if (cmd === 'delete') {
    for (const p of args) fs.rmSync(local(p));
} else {
    fail(`unknown command ${cmd}`);
}
