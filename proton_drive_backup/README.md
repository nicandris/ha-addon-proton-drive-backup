# Proton Drive Backup

Copies your Home Assistant backups to [Proton Drive](https://proton.me/drive)
with Proton's official `proton-drive` CLI: on boot, every N hours, and on
demand, with separate keep-limits for automatic and other backups. You sign in
through Proton's own browser login, so the app never sees your Proton password.

Requires Home Assistant OS or Supervised on amd64 or aarch64.

## Quick start

1. Install **Proton Drive Backup** and start it.
2. Open the panel, click **Connect to Proton Drive**, and finish sign-in from
   the link it shows, on any device.
3. Existing backups upload on the next sync, or press **Sync now**.

Or let Home Assistant manage the Proton copies itself, as a location under
Settings → System → Backups: press **Set up** on the panel's *Backup location*
card and follow the Documentation tab.

See the Documentation tab ([DOCS.md](DOCS.md)) for options, restore and
security notes. A community project, not affiliated with Proton AG.
