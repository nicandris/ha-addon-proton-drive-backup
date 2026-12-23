# Proton Drive Backup

This app **mirrors your Home Assistant backups** to
[Proton Drive](https://proton.me/drive) — much like the Google Drive backup
add-on. You make backups however you like in Home Assistant (the built-in
automatic backup, manual snapshots, other add-ons), and this app copies every
one of them offsite to your Proton Drive using Proton's official first-party
`proton-drive` CLI — on boot, on a check interval, and on demand — with
retention limits and an ingress web UI. It never creates backups on a schedule;
the panel's **Create backup** button makes one on demand.

**No Proton credentials are ever entered into or stored by the app** — you sign
in through Proton's own browser login (see [Authentication](#authentication)).

Requires Home Assistant **OS** or **Supervised** on **amd64** or **aarch64**
(Proton ships no CLI build for other architectures).

## How it works

1. On boot, on the `backup_interval_hours` check interval, and when you click
   **Sync now**, the app lists **all** Home Assistant backups (automatic and
   manual) and everything already in the Proton Drive folder.
2. Any HA backup not yet in Proton Drive is uploaded to the configured folder as
   `<name> (<slug>).tar` (e.g. `Automatic backup 2026.7.3 (a1b2c3d4).tar`). A
   backup counts as already there only if the remote file's **size** matches too,
   so an upload that was interrupted half-way is uploaded again rather than
   trusted. If the Proton folder can't be listed at all, the sync stops with an
   error instead of assuming it is empty.
3. Proton Drive is pruned automatically, in **two independent buckets**:
   `keep_automatic_in_proton` for the scheduled "Automatic backup" archives and
   `keep_app_in_proton` for everything else ("app" backups). Within each bucket
   the oldest (by the Home Assistant backup's date) beyond the keep-count are
   trashed, so a burst of small app backups can never evict the important
   automatic ones. A Home Assistant backup that is already older than the
   keep-count is not uploaded at all, and a copy whose size doesn't match its
   Home Assistant backup doesn't count towards the keep-count. Local Home Assistant
   backups are **only** cleaned up when you press **Clean up local backups**, and
   only when they are already in Proton (see below).

Backups are sorted into the **automatic** vs **app** bucket **by name**: any name
that starts with "Automatic backup" (Home Assistant's own scheduled backups) is
*automatic*; everything else — per-add-on backups, manual snapshots — is *app*.

The CLI has no metadata API, so remote backups are identified by **filename**
plus size. The `(slug)` suffix is the Home Assistant backup's stable, unique id —
it drives deduplication (a backup already in Proton, with a matching size, is
never re-uploaded) and lets restore map a Proton file back to a backup.

## Use Proton Drive as a backup location

Optional. Instead of this app copying your backups, Home Assistant can store them
in Proton Drive itself. Proton Drive is then a location under **Settings → System →
Backups**: you choose there what goes to it and how long it is kept, and restore
or delete from there. It works through Home Assistant's built-in **WebDAV**
integration; this app translates between that and Proton Drive, so it has to stay
installed, running and connected.

1. In this app's panel, on the **Backup location** card, press **Set up**. Copy the
   password: it is shown once.
2. Go to **Settings → Devices & services → Add integration → WebDAV**. Enter the
   URL, username and password from the card. Leave the backup path at `/`.
3. Go to **Settings → System → Backups**, open the backup settings and turn the new
   location (`proton@…`) on. Set how many backups to keep there. You can rename it
   under Devices & services.
4. Press **Back up now** there and choose the automatic backup, or wait for the next
   scheduled one. Once it has arrived, the card says Home Assistant is in charge.

**What changes.** Two parties deciding what belongs in Proton would undo each
other's work, so this app's own sync, its keep-counts, **Create backup**, **Sync
now** and **Clean up local backups** stop. That happens only after the first
**automatic** backup has really arrived (one you make by hand doesn't count); until
then the app keeps syncing as before. If no automatic backup arrives for over 8 days
after that, the app raises a notification. It checks on boot and every
`backup_interval_hours`.

- Only backups for which this location is selected go to Proton. A backup you make
  with only the local location stays local.
- Copies the app made earlier stay in Proton. They are listed in the app's panel
  (not in Home Assistant's list), where you can restore or delete them. They no
  longer get cleaned up automatically.
- `drive_folder` and `permanently_delete` still apply. If you change
  `drive_folder`, Home Assistant no longer sees the backups in the old folder.
- If this app stops exactly between storing an archive and its details, Home
  Assistant reports that backup as failed and doesn't list it. The archive then shows
  in this app's panel as interrupted, where you can delete it.
- Each transfer needs free disk space for one full copy of the backup, on top of
  what Home Assistant itself needs.
- Turn on encryption for the location in Home Assistant's backup settings if you
  want the archives encrypted before they reach this app. Proton encrypts them
  either way.

**Turning it off.** Press **Turn off** on the card and remove the WebDAV integration.
Nothing is deleted: the backups Home Assistant stored stay in the Proton folder, but
this app doesn't list them or clean them up. Its own sync starts again right away and
uploads the backups that are in Home Assistant, so some may be in Proton twice.

**Restoring on a new Home Assistant.** Install this app, connect it to Proton, and
set up the location again with the same `drive_folder`; your backups then appear
under Settings → System → Backups. You can also download the `.tar` from
[drive.proton.me](https://drive.proton.me) and upload it during onboarding.

**Lost the password?** Press **New password** and enter the new one in the WebDAV
integration; Home Assistant asks for it the next time it uses the location.

## Configuration

Set these on the app's **Configuration** tab, then **Save** and restart the app.

| Option                  | Default                  | Description                                                                                                                                                          |
| ----------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drive_folder`          | `Home Assistant Backups` | Folder path under your Proton Drive **My files** where backups are stored. Created if it does not exist.                                                             |
| `backup_interval_hours` | `24`                     | How often, in hours, to **check** Home Assistant for new backups to upload. The app also syncs on boot and whenever you click **Sync now**. `0` = check on boot and manually only. Values above `596` (about 24 days) are treated as `596`. |
| `keep_automatic_in_proton` | `10`                  | How many **automatic** backups (name starts with "Automatic backup") to keep in Proton Drive. Older ones beyond this, by date, are trashed automatically each sync. `0` keeps all. |
| `keep_app_in_proton`    | `10`                     | How many **app** backups (everything not named "Automatic backup" — per-add-on backups, manual snapshots) to keep in Proton Drive. `0` keeps all. Independent of the automatic bucket, so an app-backup burst can't evict automatic backups. |
| `keep_automatic_in_ha`  | `0`                      | Newest **automatic** backups to keep locally in Home Assistant. Used **only** by the manual **Clean up local backups** button — never automatically. `0` = keep all automatic (no local clean-up of that bucket). |
| `keep_app_in_ha`        | `0`                      | Newest **app** backups to keep locally in Home Assistant. Used **only** by the manual **Clean up local backups** button. `0` = keep all app backups (no local clean-up of that bucket). |
| `permanently_delete`    | `false`                  | When a backup is pruned or deleted from Proton Drive, also empty it out of the Drive **trash**. Trashed files still count against your storage quota until the trash is emptied. Off = backups go to the trash only, and can be restored from there. |
| `automatic_name_prefix` | `Automatic backup`       | Backups whose name starts with this count as **automatic** for the keep-counts above; everything else counts as **app**. Change it only if your automatic backups are named differently. |
| `backup_password`       | (empty)                  | Password used to **decrypt** your backups on **restore**, and to **encrypt** the backups the panel's **Create backup** makes. Use the same password as your Home Assistant backups; leave empty if they are not encrypted. |
| `log_level`             | `info`                   | Logging verbosity: one of `trace`, `debug`, `info`, `notice`, `warning`, `error`, or `fatal`. Four levels exist internally, so `trace` behaves as `debug`, `notice` as `info` and `fatal` as `error`. Can also be changed at runtime from the Web UI (which offers the four internal levels).  |

There is **no email / password / 2FA option** — authentication is handled by
Proton's browser sign-in.

### Staging area (and the advanced `STAGING_DIR` override)

When uploading or restoring, the app stages each backup archive as a temporary
`.tar` file. It stages this **outside `/data`** (in the container's ephemeral tmp
dir), because Home Assistant full-backups include the app's `/data` volume — a
multi-GB temp file left there would get swallowed into the next backup and roughly
double its size.

Housekeeping is automatic: any archive left behind by a stop or crash mid-transfer
is deleted the next time the app starts (it logs how much space that reclaimed),
and before downloading a backup the app checks there is enough free space, skipping
that backup with a clear error rather than filling the disk.

`STAGING_DIR` is an **advanced, environment-only override** of that location —
deliberately *not* a Configuration-tab option, since an app can only reach paths its
manifest maps in. Leave it unset unless you know you need it; if you do set it (to
an absolute path), make sure that path is **not** part of any Home Assistant
backup. When it is set, the Web UI's Settings card shows it.

## Authentication

You never type Proton credentials into this app. Sign-in is a browser flow
driven by Proton's own login:

1. In the **Web UI**, click **Connect to Proton Drive**. The app runs
   `proton-drive auth login`, which prints a Proton sign-in URL.
2. The UI shows that URL as a link. Open it **on any device** (phone or PC) and
   complete sign-in there. This is where your password and, if enabled, your
   normal **two-factor** are handled — by Proton's own login page, not by this app.
3. When you finish, the page switches to **Connected** automatically. The CLI
   persists its session under the app's `/data` directory, so it survives
   restarts without asking you to sign in again.

To sign out, click **Disconnect**, which runs `proton-drive auth logout` and
drops the persisted session.

If the session ever expires (see [Known limitations](#known-limitations)), just
click **Connect to Proton Drive** again.

## Web UI

Click **Open Web UI** (the ingress panel, also available in the sidebar as
"Proton Backup") to:

- **Connect to Proton Drive** / **Disconnect** — sign in or out (see
  [Authentication](#authentication)).
- View **status** — a connection badge, schedule, last backup time, next
  scheduled run, and any last error.
- Watch the **live status indicator** — while a sync is running the status card
  shows an animated **Syncing…** badge with the current step (for example
  *"Uploading 2 of 3: &lt;name&gt;"*) and a progress bar for the current
  backup: a percentage while it is copied out of Home Assistant, then — since
  the Proton Drive tool reports no upload progress — a moving bar with the size
  and time so far (*"Uploading to Proton Drive — 2.7 GB · 4 min"*), so a long
  multi-minute upload never looks frozen. When idle it shows a plain badge.
- See **statistics** — how many backups are in Home Assistant vs mirrored in
  Proton Drive, split by bucket ("N automatic, M app") with total sizes, host
  disk free, and last-backup / next-sync times.
- Edit **Settings** — drive folder, sync interval, the four keep-counts, the
  automatic name prefix and `permanently_delete`, saved with **Save settings**
  (the same options as the Configuration tab; a new interval applies at once). The backup password is only shown as set or not; change it
  in the Configuration tab. The status, statistics, and settings cards sit
  **side by side** on wide screens.
- **Backup location** — let Home Assistant manage the Proton copies itself, see
  [Use Proton Drive as a backup location](#use-proton-drive-as-a-backup-location).
  While it does, the statistics and the next three buttons are hidden.
- **Create backup** — make a new full Home Assistant backup now and upload it.
- **Sync now** — upload any existing Home Assistant backups not yet in Proton
  Drive. The button shows "Syncing…" and is disabled while a sync is already in
  progress.
- **Clean up local backups** — manually delete local Home Assistant backups
  beyond the newest `keep_automatic_in_ha` automatic / `keep_app_in_ha` app, but
  **only** ones already copied to Proton Drive **and verified there by size** (a
  partial or interrupted upload never counts as offsite). It asks for confirmation
  and then reports how many were deleted and how many were skipped because they
  aren't mirrored yet. This is the **only** way the app deletes local backups — it
  never does so automatically, and it will never delete a backup that isn't safely
  offsite (in either bucket). Disabled when **both** HA keep-counts are `0`.
- **Restore** — restore Home Assistant from one of the backups in Proton Drive.
  The app downloads the chosen archive from Proton, hands it to the Supervisor,
  and starts a full restore. This runs **in the background**: the button returns
  straight away and the status card shows the current step ("Restoring … downloading
  from Proton Drive", then "Home Assistant is restoring…"), so a multi-GB restore
  never looks idle. A restore and a sync can never run at the same time.
- The list shows 10 backups per page; choose 20, 30 or all below it.
- **Delete** — remove a backup from Proton Drive (moves it to the Drive trash, or deletes it for good with `permanently_delete`).
- Change the **log level** — applied at once and saved as the `log_level` option.

When a sync fails, or Proton Drive needs you to sign in again, the app also
raises a **Home Assistant notification**, so you find out without opening the
panel. It is cleared automatically by the next successful sync. (This is why the
app asks for access to the Home Assistant API.)

## Security

> **Backups made before 0.5.0 contain your Proton session.** The Proton CLI keeps
> its sign-in session in the add-on's `/data` directory, and Home Assistant's
> *full* backups include add-on data. Since 0.5.0 that directory is excluded from
> backups (the exclusion added in 0.4.9 never matched), so new backups no longer
> carry it — but **older** full backups, including the copies already uploaded to
> Proton, still hold a **usable Proton Drive session token**. Treat them as
> sensitive, or press **Disconnect** and **Connect** once to sign that session
> out and start a new one. After restoring a backup, press **Connect** again.


**What is protected:**

- Communication with Proton is over HTTPS.
- Backups are end-to-end encrypted client-side by Proton (via the `proton-drive`
  CLI) before upload, so Proton never sees their contents. If your Home Assistant
  backups are themselves encrypted, set `backup_password` so the app can decrypt
  them when restoring (it also encrypts the ones **Create backup** makes).
- **The app never stores your Proton password** or two-factor secrets — sign-in
  happens entirely in Proton's browser login. This is a significant improvement
  over the app's previous design.
- The Web UI is reachable only through Home Assistant ingress — the app refuses
  requests from anything else on the internal add-on network.
- The **backup location** is off until you set it up. It has no port on your
  network: only Home Assistant and other apps on the same machine can reach it, and
  every request needs its password. That password is random (192 bits), shown once,
  and kept by the app only as a hash.
- New files the app writes (session, archives in transfer) are readable by its own
  user only.
- The app runs under its own AppArmor profile (since 0.5.2): no mounts, no access
  to other processes, and only the few root capabilities it needs.

**What to be aware of:**

- The CLI's **session token** is written to the app's `/data` directory
  (Supervisor-managed storage) via the CLI's `unsafe_file` credentials store —
  the container has no OS keyring, so the session lives as a plain file there.
  Anyone with file-level access to your host could read that session (it is
  left out of Home Assistant backups since 0.5.0). This is how HA app storage works generally; be aware
  of it.

- **`backup_password` is stored in plain text** by Home Assistant's Supervisor, as
  every app option is, because the app needs the password itself to encrypt and
  decrypt. It is also inside Home Assistant backups that include this app, so encrypt
  those. The app never logs it, shows it or passes it to the Proton CLI. If you use
  only the backup location, leave it empty.
- **Home Assistant stores the backup location's password** in its own configuration,
  in plain text, as it does for every integration. It is therefore also in Home
  Assistant backups. It gives access to the backups in `drive_folder` through this
  app, not to your Proton account. Press **New password** if it may have leaked.
- Traffic between Home Assistant and the backup location is plain HTTP, inside the
  machine.

**Recommendations:** keep your HA host secure (disk encryption, restricted file
access, encrypted off-site backups), and use **Disconnect** to revoke the
session when you no longer need it.

This is a **third-party, community app**, **not** affiliated with, endorsed
by, or supported by Proton AG. It uses Proton's official, MIT-licensed
`proton-drive` CLI. Only install apps you trust.

## Known limitations

- **Early CLI.** The app bundles a pinned build of Proton's CLI (`proton-drive`
  v0.9.0), whose output format still changes between releases. The app parses it
  defensively and logs a warning if file sizes go missing. Debug logs list only
  the file names and sizes the app uses, not Proton's raw payload.
- **Session persists in `/data`.** The CLI session is stored as a plain file in
  the app's `/data` directory via the CLI's `unsafe_file` credentials store (the
  container has no OS keyring) — see [Security](#security).
- **Per-sync skip of un-servable backups.** If Home Assistant lists a backup but
  returns `404` when the app tries to download it (a stale/phantom entry), that
  backup is skipped with a warning on **every** sync until you delete the entry
  in Home Assistant.
- **Long-running session refresh.** Whether the CLI's session refreshes cleanly
  in a container that runs for a very long time is not yet confirmed. If the
  session ever expires, click **Connect to Proton Drive** again to re-establish it.
