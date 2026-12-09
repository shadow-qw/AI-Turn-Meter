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
    ['--experimental-sqlite', ...process.execArgv, ...process.argv.slice(1)],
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
  const { createMeterServer } = await import('../src/server.mjs');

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
  const jsonMode = args.has('--once') && args.has('--json');
  const logLine = jsonMode ? console.error : console.log;

  const meter = createMeterServer({ port });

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
  async function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    logLine(`[${ts()}] [ai-turn-meter] received ${sig}, shutting down daemon (pid ${process.pid})...`);
    try {
      await meter.stop();
      logLine(`[${ts()}] [ai-turn-meter] daemon stopped cleanly.`);
      process.exit(0);
    } catch (err) {
      console.error(`[${ts()}] [ai-turn-meter] error during shutdown: ${err?.message || err}`);
      process.exit(1);
    }
  }

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      shutdown(sig);
    });
  }

  try {
    await meter.start();
  } catch (err) {
    handleServerError(err);
  }

  logLine(`[${ts()}] [ai-turn-meter] daemon listening on http://127.0.0.1:${port} (pid ${process.pid})`);

  if (args.has('--once')) {
    const state = meter.store.getState(5);
    console.log(JSON.stringify(state, null, 2));
    await meter.stop();
    logLine(`[${ts()}] [ai-turn-meter] daemon --once complete, stopped cleanly.`);
    process.exit(0);
  }
}
