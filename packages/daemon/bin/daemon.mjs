#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { needsExperimentalSqliteFlag } from '../src/installer.mjs';

const hasSqliteFlag =
  process.execArgv.includes('--experimental-sqlite') ||
  /(?:^|\s)--experimental-sqlite(?:\s|$)/.test(String(process.env.NODE_OPTIONS || ''));

if (
  needsExperimentalSqliteFlag(process.versions.node) &&
  !hasSqliteFlag &&
  process.env.AI_TURN_METER_SQLITE_REEXEC !== '1'
) {
  const child = spawn(
    process.execPath,
    ['--experimental-sqlite', '--disable-warning=ExperimentalWarning', ...process.execArgv, ...process.argv.slice(1)],
    {
      stdio: 'inherit',
      env: { ...process.env, AI_TURN_METER_SQLITE_REEXEC: '1' },
    }
  );
  const signalHandlers = new Map();
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      try {
        child.kill(sig);
      } catch {}
    };
    signalHandlers.set(sig, handler);
    process.on(sig, handler);
  }
  child.on('exit', (code, signal) => {
    for (const [sig, handler] of signalHandlers) {
      process.off(sig, handler);
    }
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
} else {
  const { createMeterServer, installDaemonErrorGuards } = await import('../src/server.mjs');

  const args = new Set(process.argv.slice(2));
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const rawPort = portArg ? portArg.slice('--port='.length) : (process.env.AI_TURN_METER_PORT || '47831');
  const parsedPort = Number(rawPort);
  if (portArg && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
    console.error(`[ai-turn-meter] invalid --port value: ${rawPort}`);
    process.exit(1);
  }
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 47831;

  const ts = () => new Date().toISOString();
  const onceMode = args.has('--once');
  const jsonMode = onceMode && args.has('--json');
  const logLine = jsonMode ? console.error : console.log;

  // Cap launchd-managed stdout/stderr logs: they are opened in append mode, so
  // in-place truncation keeps writing correctly while bounding disk growth.
  try {
    const { statSync, openSync, ftruncateSync, closeSync, readFileSync, writeFileSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const logDir = join(homedir(), '.local', 'share', 'ai-turn-meter', 'logs');
    for (const name of ['daemon.out.log', 'daemon.err.log']) {
      try {
        const fp = join(logDir, name);
        const st = statSync(fp);
        if (st.size > 8 * 1024 * 1024) {
          const tail = readFileSync(fp).subarray(-1024 * 1024);
          writeFileSync(fp, tail);
          const fd = openSync(fp, 'r+');
          try { ftruncateSync(fd, tail.length); } finally { closeSync(fd); }
        }
      } catch {}
    }
  } catch {}

  // Periodic RSS/heap trend line so memory regressions are visible in daemon.out.log.
  setInterval(() => {
    const mem = process.memoryUsage();
    logLine(`[ai-turn-meter] mem rss=${Math.round(mem.rss / 1048576)}MB heap=${Math.round(mem.heapUsed / 1048576)}MB ext=${Math.round(mem.external / 1048576)}MB`);
  }, 15 * 60 * 1000).unref();

  let meter;
  try {
    meter = createMeterServer({ port, pricingFeed: true });
  } catch (err) {
    console.error(`[${ts()}] [ai-turn-meter] failed to initialize daemon: ${err?.stack || err}`);
    process.exit(1);
  }

  let fatalHandled = false;
  function handleServerError(err) {
    if (fatalHandled) return;
    fatalHandled = true;
    if (err?.code === 'EADDRINUSE') {
      console.error(
        `[${ts()}] [ai-turn-meter] port 127.0.0.1:${port} is already in use (EADDRINUSE); another daemon instance may already be running. Exiting.`
      );
    } else {
      console.error(`[${ts()}] [ai-turn-meter] daemon server error: ${err?.message || err}`);
    }
    try {
      meter.store?.close?.();
    } catch {}
    process.exit(1);
  }

  meter.server.on('error', handleServerError);

  let shuttingDown = false;
  async function shutdown(sig, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = exitCode;
    const forceExitTimer = setTimeout(() => process.exit(exitCode || 1), exitCode !== 0 ? 2000 : 4000);
    forceExitTimer.unref?.();
    logLine(`[${ts()}] [ai-turn-meter] received ${sig}, shutting down daemon (pid ${process.pid})...`);
    try {
      await meter.stop();
      clearTimeout(forceExitTimer);
      logLine(`[${ts()}] [ai-turn-meter] daemon stopped cleanly.`);
      process.exit(exitCode);
    } catch (err) {
      clearTimeout(forceExitTimer);
      console.error(`[${ts()}] [ai-turn-meter] error during shutdown: ${err?.message || err}`);
      process.exit(1);
    }
  }

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      shutdown(sig);
    });
  }

  if (!onceMode) {
    installDaemonErrorGuards({
      ts,
      onFatal: () => {
        if (shuttingDown) {
          process.exit(1);
        }
        shutdown('uncaughtException', 1);
      },
    });
  }

  try {
    await meter.start();
  } catch (err) {
    handleServerError(err);
  }

  logLine(`[${ts()}] [ai-turn-meter] daemon listening on http://127.0.0.1:${port} (pid ${process.pid})`);

  if (onceMode) {
    let onceExitCode = 0;
    try {
      const state = meter.store.getState(5);
      console.log(JSON.stringify(state, null, 2));
    } catch (err) {
      onceExitCode = 1;
      console.error(`[${ts()}] [ai-turn-meter] daemon --once failed: ${err?.stack || err}`);
    }
    process.exitCode = onceExitCode;
    const forceExitTimer = setTimeout(() => process.exit(1), 4000);
    forceExitTimer.unref?.();
    try {
      await meter.stop();
      if (onceExitCode === 0) {
        logLine(`[${ts()}] [ai-turn-meter] daemon --once complete, stopped cleanly.`);
      }
    } catch (err) {
      onceExitCode = 1;
      console.error(`[${ts()}] [ai-turn-meter] error stopping daemon --once: ${err?.stack || err}`);
    } finally {
      clearTimeout(forceExitTimer);
    }
    process.exit(onceExitCode);
  }
}
