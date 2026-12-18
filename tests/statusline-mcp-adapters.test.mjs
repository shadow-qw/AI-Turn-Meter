import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { renderStatusline } from '../packages/daemon/src/statusline.mjs';
import {
  buildRemoteToolSetup,
  inspectClaudeStatusline,
  installClaudeStatusline,
  resolvePackageRoot,
  uninstallClaudeStatusline,
} from '../packages/daemon/src/installer.mjs';
import { handleMcpMessage, runMcpServer } from '../packages/daemon/src/mcp-server.mjs';
import { OpenCodeAdapter } from '../packages/daemon/src/adapters/opencode.mjs';
import { GeminiCliAdapter } from '../packages/daemon/src/adapters/gemini-cli.mjs';
import { ClineAdapter } from '../packages/daemon/src/adapters/cline.mjs';
import { TurnStore } from '../packages/daemon/src/store.mjs';
import { createMeterServer } from '../packages/daemon/src/server.mjs';
import { TOOL_LABELS } from '../packages/daemon/src/format.mjs';
import { APP_SPECS, resolveAppPaths } from '../packages/daemon/src/apps.mjs';

const execFileAsync = promisify(execFile);

test('statusline rendering supports Claude stdin JSON, standalone defaults, and collapses missing segments', () => {
  const claudeOut = renderStatusline({
    stdinData: {
      model: { display_name: 'Claude Sonnet 4.5' },
      context_window: { used_percentage: 42 },
      cost: { total_cost_usd: 1.25 },
      rate_limits: { five_hour: { used_percentage: 18 } },
    },
    usage: {
      today: { estimatedCostUsd: 4.5, turnCount: 12, outputTokens: 8200 },
      cards: {},
    },
  });
  assert.match(claudeOut.text, /Claude Sonnet 4\.5/);
  assert.match(claudeOut.text, /ctx 42%/);
  assert.match(claudeOut.text, /ses \$1\.25/);
  assert.match(claudeOut.text, /today \$4\.50/);
  assert.match(claudeOut.text, /82% left/);

  const standaloneOut = renderStatusline({
    usage: {
      today: { estimatedCostUsd: 2.345, turnCount: 7, outputTokens: 1500 },
      cards: { all: { quotaWindows: [] } },
    },
  });
  assert.equal(standaloneOut.text, 'AI $2.35/today | 7 turns | out 1.5k');

  const customFmt = renderStatusline({
    format: '{tool} | {today_cost} | {tps}',
    usage: { today: { estimatedCostUsd: 0.12, turnCount: 1, outputTokens: 50 }, cards: {} },
    latestTurn: { tps: 55.2 },
    tool: 'codex',
  });
  assert.equal(customFmt.text, 'codex | $0.12 | 55.2 tok/s');
});

test('installClaudeStatusline preserves existing non-managed statusLine unless forced and uninstall removes only managed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-claude-sl-'));
  try {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    const settingsPath = join(dir, '.claude', 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: 'dark',
        statusLine: { type: 'command', command: 'echo custom-status' },
      }),
      'utf8'
    );

    const before = inspectClaudeStatusline({ homeDir: dir });
    assert.equal(before.installed, true);
    assert.equal(before.managed, false);

    assert.throws(
      () => installClaudeStatusline({ homeDir: dir, cliCommand: 'ai-turn-meter statusline' }),
      /已有其他 statusLine/
    );

    const forced = installClaudeStatusline({
      homeDir: dir,
      cliCommand: 'ai-turn-meter statusline',
      format: '{model} | {today_cost}',
      force: true,
    });
    assert.equal(forced.installed, true);
    assert.equal(forced.managed, true);
    assert.match(forced.command, /--format=/);

    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(saved.theme, 'dark');
    assert.equal(saved.statusLine._managedBy, 'ai-turn-meter');

    const removed = uninstallClaudeStatusline({ homeDir: dir });
    assert.equal(removed.removed, true);
    assert.equal(removed.installed, false);
    const afterUninstall = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterUninstall.theme, 'dark');
    assert.equal(afterUninstall.statusLine, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-server handles initialize, tools/list, and all 10 read-only tools over stdio', async () => {
  const mockClient = {
    async getUsageSummary({ days, tool }) {
      return { days, tool, totals: { turnCount: 5, estimatedCostUsd: 1.5 } };
    },
    async getQuotas({ tool }) {
      return { tool, cards: { codex: { quotaWindows: [{ remainingPct: 80 }] } } };
    },
    async getRecentTurns({ limit, q }) {
      return { limit, q, turns: [{ turnUid: 't1', model: 'gpt-5' }] };
    },
    async getStatusline({ tool }) {
      return { text: `AI $1.50/today | ${tool || 'all'}` };
    },
    async getProviderIncidents() {
      return { incidents: { codex: { status: 'operational', incidents: [] } } };
    },
    async getRecentSessions({ tool, limit }) {
      return { sessions: [{ sessionId: 'ses-1', tool: tool || 'codex', limit }] };
    },
    async getSessionTimeline({ tool, sessionId, limit }) {
      return { tool, sessionId, limit, turns: [{ index: 1 }], summary: { turnCount: 1 } };
    },
    async getAnalytics({ days, tool }) {
      return { days, tool, activeMinutes: 42.5 };
    },
    async getQuotaHistory({ tool, hours }) {
      return { tool, hours, series: [], cycles: [] };
    },
    async getPricingOverview() {
      return { builtInModelCount: 10, unpricedModels: [] };
    },
  };

  const initRes = await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { client: mockClient, version: '0.3.2' }
  );
  assert.equal(initRes.result.serverInfo.name, 'ai-turn-meter');

  const notif = await handleMcpMessage(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { client: mockClient }
  );
  assert.equal(notif, null);

  const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { client: mockClient });
  assert.equal(listRes.result.tools.length, 10);
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    [
      'get_usage_summary',
      'get_quotas',
      'get_recent_turns',
      'get_statusline',
      'get_provider_incidents',
      'get_recent_sessions',
      'get_session_timeline',
      'get_analytics',
      'get_quota_history',
      'get_pricing_overview',
    ]
  );

  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks = [];
  output.on('data', (d) => outChunks.push(String(d)));

  const serverDone = runMcpServer({ input, output, client: mockClient, version: '0.3.2' });
  const calls = [
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_usage_summary', arguments: { days: 7, tool: 'codex' } } },
    { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_quotas', arguments: { tool: 'codex' } } },
    { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'get_recent_turns', arguments: { limit: 10, q: 'gpt' } } },
    { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'get_statusline', arguments: { tool: 'claude' } } },
    { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'get_provider_incidents', arguments: {} } },
    { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'get_recent_sessions', arguments: { tool: 'codex', limit: 5 } } },
    { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'get_session_timeline', arguments: { tool: 'codex', sessionId: 'ses-1' } } },
    { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'get_analytics', arguments: { days: 7 } } },
    { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'get_quota_history', arguments: { tool: 'codex', hours: 24 } } },
    { jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'get_pricing_overview', arguments: {} } },
    { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'get_session_timeline', arguments: { tool: 'codex' } } },
    { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'get_quota_history', arguments: {} } },
    { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } },
  ];
  for (const c of calls) {
    input.write(`${JSON.stringify(c)}\n`);
  }
  input.end();
  await serverDone;

  const lines = outChunks
    .join('')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 13);
  assert.equal(JSON.parse(lines[0].result.content[0].text).totals.turnCount, 5);
  assert.equal(JSON.parse(lines[1].result.content[0].text).cards.codex.quotaWindows[0].remainingPct, 80);
  assert.equal(JSON.parse(lines[2].result.content[0].text).turns[0].turnUid, 't1');
  assert.equal(JSON.parse(lines[3].result.content[0].text).text, 'AI $1.50/today | claude');
  assert.equal(JSON.parse(lines[4].result.content[0].text).incidents.codex.status, 'operational');
  assert.equal(JSON.parse(lines[5].result.content[0].text).sessions[0].sessionId, 'ses-1');
  assert.equal(JSON.parse(lines[6].result.content[0].text).summary.turnCount, 1);
  assert.equal(JSON.parse(lines[7].result.content[0].text).activeMinutes, 42.5);
  assert.equal(JSON.parse(lines[8].result.content[0].text).hours, 24);
  assert.equal(JSON.parse(lines[9].result.content[0].text).builtInModelCount, 10);
  assert.equal(lines[10].result.isError, true);
  assert.equal(lines[11].result.isError, true);
  assert.equal(lines[12].error.code, -32601);
});

test('OpenCodeAdapter parses opencode.db SQLite and legacy JSON storage files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-opencode-'));
  const dbPath = join(dir, 'opencode.db');
  const legacyDir = join(dir, 'storage', 'message', 'ses-legacy');
  mkdirSync(legacyDir, { recursive: true });

  const ocDb = new DatabaseSync(dbPath);
  ocDb.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  `);
  ocDb.prepare('INSERT INTO session (id, directory) VALUES (?, ?)').run('ses-sql', '/tmp/my-repo');
  ocDb
    .prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)')
    .run(
      'msg-1',
      'ses-sql',
      1774000000000,
      JSON.stringify({
        id: 'msg-1',
        sessionID: 'ses-sql',
        role: 'assistant',
        model: { modelID: 'claude-sonnet-4-5' },
        time: { created: 1774000000000, completed: 1774000005000 },
        tokens: { input: 300, output: 120, reasoning: 40, cache: { read: 200, write: 50 } },
        cost: 0.0123,
      })
    );
  ocDb.close();

  writeFileSync(
    join(legacyDir, 'msg-2.json'),
    JSON.stringify({
      id: 'msg-2',
      sessionID: 'ses-legacy',
      role: 'assistant',
      modelID: 'gpt-5',
      time: { created: 1774000100000, completed: 1774000102000 },
      tokens: { input: 100, output: 50, cache: { read: 0, write: 0 } },
    }),
    'utf8'
  );

  const store = new TurnStore(':memory:');
  try {
    const adapter = new OpenCodeAdapter({ store, opencodeRoot: dir });
    const changed = await adapter.scan();
    assert.equal(changed.length, 2);
    const byUid = Object.fromEntries(changed.map((t) => [t.turnUid, t]));
    assert.equal(byUid['opencode:ses-sql:msg-1'].tool, 'opencode');
    assert.equal(byUid['opencode:ses-sql:msg-1'].workspacePath, '/tmp/my-repo');
    assert.equal(byUid['opencode:ses-sql:msg-1'].totalInputTokens, 550);
    assert.equal(byUid['opencode:ses-sql:msg-1'].thinkingTokens, 40);
    assert.equal(byUid['opencode:ses-legacy:msg-2'].model, 'gpt-5');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GeminiCliAdapter parses JSONL & JSON chats and skips checkpoint files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-geminicli-'));
  const chatsDir = join(dir, 'tmp', 'proj1', 'chats');
  mkdirSync(chatsDir, { recursive: true });

  writeFileSync(
    join(chatsDir, 'checkpoint-skip.json'),
    JSON.stringify({
      sessionId: 'chk-1',
      messages: [
        { id: 'c1', type: 'gemini', model: 'gemini-2.5-pro', tokens: { input: 999, output: 99 }, timestamp: '2026-04-01T10:00:00Z' },
      ],
    }),
    'utf8'
  );
  writeFileSync(
    join(chatsDir, 'session-1.jsonl'),
    [
      JSON.stringify({ type: 'user', content: 'Help fix bug', timestamp: '2026-04-01T10:01:00Z' }),
      JSON.stringify({
        id: 'g1',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: '2026-04-01T10:01:05Z',
        tokens: { input: 500, output: 180, cached: 120, thoughts: 60 },
        content: 'Fixed it.',
      }),
    ].join('\n'),
    'utf8'
  );

  const store = new TurnStore(':memory:');
  try {
    const adapter = new GeminiCliAdapter({ store, geminiRoot: dir });
    const changed = await adapter.scan();
    assert.equal(changed.length, 1);
    assert.equal(changed[0].tool, 'gemini-cli');
    assert.equal(changed[0].model, 'gemini-2.5-pro');
    assert.equal(changed[0].totalInputTokens, 500);
    assert.equal(changed[0].cacheReadTokens, 120);
    assert.equal(changed[0].thinkingTokens, 60);
    assert.equal(changed[0].replyPreview, 'Fixed it.');
    assert.equal(changed[0].durationMs, 5000);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ClineAdapter parses api_req_started messages for Cline and Roo Code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-cline-'));
  const clineTaskDir = join(dir, 'cline-tasks', 'task-101');
  const rooTaskDir = join(dir, 'roo-tasks', 'task-202');
  mkdirSync(clineTaskDir, { recursive: true });
  mkdirSync(rooTaskDir, { recursive: true });

  writeFileSync(
    join(clineTaskDir, 'ui_messages.json'),
    JSON.stringify([
      {
        ts: 1774100000000,
        say: 'api_req_started',
        text: JSON.stringify({ model: 'claude-sonnet-4-5', tokensIn: 400, tokensOut: 150, cacheWrites: 100, cacheReads: 50, cost: 0.025 }),
      },
      { ts: 1774100001000, say: 'text', text: 'Done refactoring' },
    ]),
    'utf8'
  );
  writeFileSync(
    join(rooTaskDir, 'ui_messages.json'),
    JSON.stringify([
      {
        ts: 1774100050000,
        say: 'api_req_started',
        text: JSON.stringify({ modelId: 'deepseek-chat', tokensIn: 200, tokensOut: 80 }),
      },
    ]),
    'utf8'
  );

  const store = new TurnStore(':memory:');
  try {
    const adapter = new ClineAdapter({
      store,
      storageRoots: [
        { dir: join(dir, 'cline-tasks'), host: 'cline' },
        { dir: join(dir, 'roo-tasks'), host: 'roo-code' },
      ],
    });
    const changed = await adapter.scan();
    assert.equal(changed.length, 2);
    const byHost = Object.fromEntries(changed.map((t) => [t.host, t]));
    assert.equal(byHost.cline.tool, 'cline');
    assert.equal(byHost.cline.totalInputTokens, 550);
    assert.equal(byHost.cline.explicitCostUsd, 0.025);
    assert.equal(byHost.cline.replyPreview, 'Done refactoring');
    assert.equal(byHost['roo-code'].model, 'deepseek-chat');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('examples/providers templates install cleanly via server API and remote batch /v1/ingest works with ingestToken', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-srv-m3-'));
  const providersDir = join(dir, 'providers');
  mkdirSync(providersDir, { recursive: true });
  assert.equal(TOOL_LABELS.opencode, 'OpenCode');
  assert.equal(TOOL_LABELS['gemini-cli'], 'Gemini CLI');
  assert.equal(TOOL_LABELS.cline, 'Cline / Roo');
  assert.equal(resolveAppPaths(APP_SPECS.opencode, { homeDir: dir }).installed, false);

  const srv = createMeterServer({
    port: 0,
    dbPath: join(dir, 'meter.db'),
    stateDir: dir,
    providersDir,
    geminiRoot: join(dir, 'gemini'),
    claudeRoot: join(dir, 'claude'),
    devinRoot: join(dir, 'devin'),
    opencodeRoot: join(dir, 'opencode'),
    clineRoots: [],
    enableWatchers: false,
    enableCdp: false,
    enableAntigravityRpc: false,
    enableQuotaProbe: false,
    enableStatusProbe: false,
    enableExternalProviders: false,
    useKeychain: false,
    authToken: 'test-daemon-token',
  });
  try {
    const addr = await srv.start();
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { 'X-ATM-Token': 'test-daemon-token', 'Content-Type': 'application/json' };

    const tplRes = await fetch(`${base}/v1/providers/templates`, { headers });
    assert.equal(tplRes.status, 200);
    const tplJson = await tplRes.json();
    assert.equal(tplJson.ok, true);
    assert.equal(tplJson.templates.length, 7);
    assert.deepEqual(
      tplJson.templates.map((t) => t.fileName).sort(),
      [
        'deepseek.mjs',
        'github-copilot.mjs',
        'kimi.mjs',
        'minimax.mjs',
        'new-api.mjs',
        'openrouter.mjs',
        'zai.mjs',
      ]
    );

    const installRes = await fetch(`${base}/v1/providers/templates/install`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileName: 'openrouter.mjs' }),
    });
    assert.equal(installRes.status, 200);
    const installJson = await installRes.json();
    assert.equal(installJson.ok, true);
    assert.equal(installJson.imported.key, 'ext:openrouter');
    assert.equal(installJson.imported.providerId, 'openrouter');

    // Batch ingest using ingestToken (simulating Remote-SSH Codex/Claude hook)
    const batchRes = await fetch(`${base}/v1/ingest`, {
      method: 'POST',
      headers: {
        'X-ATM-Token': srv.ingestToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        turns: [
          {
            turnUid: 'remote-1',
            tool: 'codex',
            host: 'remote-ssh',
            sessionId: 'rs-1',
            turnId: 't1',
            model: 'gpt-5',
            completedAtMs: 1774000000000,
            totalInputTokens: 100,
            outputTokens: 50,
          },
          {
            turnUid: 'remote-2',
            tool: 'claude',
            host: 'remote-ssh',
            sessionId: 'rs-2',
            turnId: 't2',
            model: 'claude-sonnet-4-5',
            completedAtMs: 1774000010000,
            uncachedInputTokens: 200,
            outputTokens: 80,
          },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.accepted, 2);
    assert.equal(batchJson.changedCount, 2);

    const sshRes = await fetch(`${base}/v1/remote/ssh-info?host=devbox&tool=all`, { headers });
    assert.equal(sshRes.status, 200);
    const sshJson = await sshRes.json();
    assert.equal(sshJson.ok, true);
    assert.match(sshJson.sshConfigBlock, /Host devbox/);
    assert.match(sshJson.claude.hooksSnippet, /\/v1\/ingest/);
    assert.match(sshJson.codex.syncCommand, /\/v1\/ingest/);

    const remoteSetup = buildRemoteToolSetup({ host: 'gpu-1', tool: 'codex', port: 47831, token: 'tok-x' });
    assert.match(remoteSetup.sshConfigBlock, /Host gpu-1/);
    assert.ok(resolvePackageRoot());
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli.mjs statusline command runs against offline fixture and stdin JSON asynchronously', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atm-cli-sl-'));
  const dbPath = join(dir, 'meter.db');
  const s = new TurnStore(dbPath);
  s.upsertTurn({
    turnUid: 'cli-sl-1',
    tool: 'codex',
    sessionId: 's1',
    turnId: 't1',
    model: 'gpt-5',
    completedAtMs: Date.now(),
    totalInputTokens: 1000,
    outputTokens: 400,
  });
  s.close();

  try {
    const cliPath = join(process.cwd(), 'packages/daemon/bin/cli.mjs');
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, 'statusline', '--json'],
      {
        env: {
          ...process.env,
          HOME: dir,
          AI_TURN_METER_DB: dbPath,
          AI_TURN_METER_PORT: '1',
          AI_TURN_METER_NO_KEYCHAIN: '1',
        },
        timeout: 8000,
      }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.turns, 1);
    assert.equal(parsed.outputTokens, 400);
    assert.match(parsed.text, /1 turns/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
