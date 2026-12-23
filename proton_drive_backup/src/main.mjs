/**
 * Entry point for the Proton Drive Backup add-on.
 *
 * Cleans stale staged archives, starts the ingress server, and arms the sync
 * scheduler (an initial sync shortly after startup, then recurring if configured).
 * Authentication is owned by the proton-drive CLI (browser sign-in via the Web
 * UI), so there is no crypto/login setup here. Logs to stdout with timestamps
 * and exits cleanly on SIGTERM.
 */

// Must be first import so console is patched before any other module logs.
import { setLogLevel } from './logger.mjs';

import { startIngressServer } from './ingress.mjs';
import { cleanStagingDir, getRuntimeConfig, loadLocation, MAX_SYNC_INTERVAL_HOURS, scheduleNextSync } from './orchestrator.mjs';
import { secureSessionStore } from './protonCli.mjs';
import { startWebdavServer } from './webdav.mjs';

// Everything this process and the Proton CLI create (sign-in session, staged
// archives) is private to the add-on's own user from the moment it exists.
process.umask(0o077);

async function main() {
    // One config source: orchestrator.getRuntimeConfig() (never carries the
    // backup password, so the debug dump below is safe).
    const config = getRuntimeConfig();
    // Non-throwing: HA's log_level dropdown offers values we only alias, and a
    // throw here used to crash-loop the add-on at boot.
    setLogLevel(config.logLevel);

    console.log('Starting Proton Drive Backup add-on');
    console.log(
        `Config: folder="${config.driveFolder}", check interval=${config.intervalHours}h, ` +
            `proton retention=${config.keepAutomaticInProton} automatic/${config.keepAppInProton} app, ` +
            `HA manual retention=${config.keepAutomaticInHA} automatic/${config.keepAppInHA} app`,
    );
    console.debug(`[main] Full config: ${JSON.stringify(config)}`);

    // Reclaim archives left behind by a stop/crash mid-transfer (staging is
    // outside /data and nothing else ever cleans it).
    console.debug(`[main] Staging dir: ${config.effectiveStagingDir}`);
    // Narrow the Proton session files (the CLI writes them world-readable).
    await secureSessionStore();
    await cleanStagingDir().catch((err) => console.warn(`[main] Staging clean-up failed: ${err.message}`));

    if ((await loadLocation())?.active) {
        console.log('Home Assistant manages the backups in Proton Drive (backup location): the add-on\'s own sync is off');
    }
    startIngressServer();
    startWebdavServer();

    if (config.intervalHours > MAX_SYNC_INTERVAL_HOURS) {
        console.warn(`[main] backup_interval_hours=${config.intervalHours} is longer than a timer can wait; `
            + `syncing every ${MAX_SYNC_INTERVAL_HOURS} h instead`);
    }
    // Initial sync shortly after startup; each sync then schedules the next one
    // `backup_interval_hours` after it finishes (none when that is 0).
    console.debug(`[main] Scheduler: first sync in 5 s, then every ${config.intervalHours}h (0 = none)`);
    scheduleNextSync(5000);

    const shutdown = (signal) => {
        console.log(`Received ${signal}, shutting down`);
        process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
    console.error(`Fatal startup error: ${err.message}`);
    process.exit(1);
});
