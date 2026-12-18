import { DEFAULT_DAEMON_PORT } from './apps.mjs';
import { readDaemonToken, AUTH_TOKEN_HEADER } from './auth.mjs';
import { getPricingDataMeta, loadCustomPricing } from './pricing.mjs';
import { renderStatusline } from './statusline.mjs';

const MCP_TOOLS = [
  {
    name: 'get_usage_summary',
    description: 'Get aggregated token usage, estimated API costs, cache savings, and subscription ROI.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Number of local calendar days (0 for all history, default 7).' },
        tool: { type: 'string', description: 'Optional tool key filter (e.g. codex, claude, antigravity, cursor).' },
      },
    },
  },
  {
    name: 'get_quotas',
    description: 'Get current remaining quota windows, reset countdowns, and multi-account status across AI tools.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Optional tool key filter.' },
        refresh: { type: 'boolean', description: 'Force refresh live quota probes (default false).' },
      },
    },
  },
  {
    name: 'get_recent_turns',
    description: 'Search or list recent AI turns with token counts, TPS, TTFT, and estimated costs.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max turns to return (default 20, max 100).' },
        tool: { type: 'string', description: 'Optional tool key filter.' },
        q: { type: 'string', description: 'Optional search substring matching model, workspace, or preview.' },
      },
    },
  },
  {
    name: 'get_statusline',
    description: 'Render a compact single-line summary of today cost, turns, output tokens, and remaining quota.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Optional tool key for quota display.' },
        format: { type: 'string', description: 'Optional format template with {today_cost}, {turns}, {out}, {quota}, {tps}.' },
      },
    },
  },
  {
    name: 'get_provider_incidents',
    description: 'Get cached official provider statuspage outages and active incidents.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_recent_sessions',
    description: 'List recent AI coding sessions grouped by session ID with title, workspace, model, tokens, and cost.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Optional tool key filter.' },
        limit: { type: 'number', description: 'Max sessions to return (default 10, max 100).' },
      },
    },
  },
  {
    name: 'get_session_timeline',
    description: 'Get chronological turn-by-turn breakdown for a session, including context growth and cache TTL drops.',
    inputSchema: {
      type: 'object',
      required: ['tool', 'sessionId'],
      properties: {
        tool: { type: 'string', description: 'Tool key (e.g. codex, claude, cursor, antigravity).' },
        sessionId: { type: 'string', description: 'Session identifier.' },
        limit: { type: 'number', description: 'Max turns in timeline (default 200, max 500).' },
      },
    },
  },
  {
    name: 'get_analytics',
    description: 'Get active coding time estimates, 24h hourly breakdown, and cache TTL hit-rate diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Number of local calendar days (0 for all history, default 7).' },
        tool: { type: 'string', description: 'Optional tool key filter.' },
      },
    },
  },
  {
    name: 'get_quota_history',
    description: 'Get historical quota burndown series and reset cycles for a tool and optional account or window.',
    inputSchema: {
      type: 'object',
      required: ['tool'],
      properties: {
        tool: { type: 'string', description: 'Tool key (e.g. codex, claude, cursor, antigravity).' },
        hours: { type: 'number', description: 'Lookback window in hours (default 168).' },
        account: { type: 'string', description: 'Optional account email or key filter.' },
        windowId: { type: 'string', description: 'Optional quota window ID filter.' },
      },
    },
  },
  {
    name: 'get_pricing_overview',
    description: 'Get loaded pricing source metadata, built-in/feed/custom model counts, and unpriced models.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

export function createDefaultMcpClient({ port = DEFAULT_DAEMON_PORT, token = null } = {}) {
  const headers = () => {
    const tok = token || readDaemonToken();
    return tok ? { [AUTH_TOKEN_HEADER]: tok } : {};
  };

  async function requestJson(path, timeoutMs = 4000) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function withStoreFallback(fn) {
    const { TurnStore } = await import('./store.mjs');
    const store = new TurnStore(undefined, { allowIngestReset: false });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  }

  return {
    async getUsageSummary({ days = 7, tool = null } = {}) {
      const qs = new URLSearchParams({ days: String(days) });
      if (tool) qs.set('tool', tool);
      try {
        return await requestJson(`/v1/usage?${qs.toString()}`);
      } catch {
        return withStoreFallback((store) => store.getUsageSummary({ days, tool }));
      }
    },
    async getQuotas({ tool = null, refresh = false } = {}) {
      const qs = new URLSearchParams({ days: '1' });
      if (tool) qs.set('tool', tool);
      if (refresh) qs.set('refresh', '1');
      const usage = await requestJson(`/v1/usage?${qs.toString()}`, refresh ? 5000 : 3000).catch(() => null);
      if (!usage) return { error: 'Daemon offline; live quotas unavailable', cards: {} };
      const cards = usage.cards || {};
      if (tool && cards[tool]) return { tool, card: cards[tool] };
      return { cards };
    },
    async getRecentTurns({ limit = 20, tool = null, q = null } = {}) {
      const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
      const qs = new URLSearchParams({ limit: String(safeLimit) });
      if (tool) qs.set('tool', tool);
      if (q) qs.set('q', q);
      try {
        return await requestJson(`/v1/turns/search?${qs.toString()}`);
      } catch {
        return withStoreFallback((store) => store.searchTurns({ q, tool, limit: safeLimit }));
      }
    },
    async getStatusline({ tool = null, format = null } = {}) {
      const slQs = new URLSearchParams({ days: '1' });
      if (tool) slQs.set('tool', tool);
      try {
        const slData = await requestJson(`/v1/statusline?${slQs.toString()}`, 1200);
        return renderStatusline({
          usage: slData?.usage || null,
          latestTurn: slData?.latestTurn || null,
          tool,
          format,
        });
      } catch {}
      const fallbackQs = new URLSearchParams({ days: '1', quotas: '0' });
      if (tool) fallbackQs.set('tool', tool);
      let usage = null;
      try {
        usage = await requestJson(`/v1/usage?${fallbackQs.toString()}`, 2500);
      } catch {
        usage = await withStoreFallback((store) => store.getUsageSummary({ days: 1, tool }));
      }
      return renderStatusline({ usage, tool, format });
    },
    async getProviderIncidents() {
      try {
        return await requestJson('/v1/incidents', 4000);
      } catch {
        return { incidents: {} };
      }
    },
    async getRecentSessions({ tool = null, limit = 10 } = {}) {
      const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 10)));
      const qs = new URLSearchParams({ limit: String(safeLimit) });
      if (tool) qs.set('tool', tool);
      try {
        return await requestJson(`/v1/sessions?${qs.toString()}`);
      } catch {
        return withStoreFallback((store) => ({
          sessions: store.getRecentSessions({ tool, limit: safeLimit }),
        }));
      }
    },
    async getSessionTimeline({ tool, sessionId, limit = 200 } = {}) {
      if (!tool || !sessionId) throw new Error('tool and sessionId are required');
      const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 200)));
      const qs = new URLSearchParams({
        tool: String(tool),
        sessionId: String(sessionId),
        limit: String(safeLimit),
      });
      try {
        return await requestJson(`/v1/sessions/turns?${qs.toString()}`);
      } catch {
        return withStoreFallback((store) =>
          store.getSessionTurns({ tool: String(tool), sessionId: String(sessionId), limit: safeLimit })
        );
      }
    },
    async getAnalytics({ days = 7, tool = null } = {}) {
      const qs = new URLSearchParams({ days: String(days) });
      if (tool) qs.set('tool', tool);
      try {
        return await requestJson(`/v1/analytics?${qs.toString()}`);
      } catch {
        return withStoreFallback((store) => store.getAnalytics({ days, tool }));
      }
    },
    async getQuotaHistory({ tool, hours = 168, account = null, windowId = null } = {}) {
      if (!tool) throw new Error('tool is required');
      const qs = new URLSearchParams({
        tool: String(tool),
        hours: String(Math.max(1, Number(hours) || 168)),
      });
      if (account) qs.set('account', String(account));
      if (windowId) qs.set('windowId', String(windowId));
      try {
        return await requestJson(`/v1/quota/history?${qs.toString()}`);
      } catch {
        return withStoreFallback((store) =>
          store.getQuotaHistory({
            tool: String(tool),
            accountKey: account || null,
            windowId: windowId || null,
            hours,
          })
        );
      }
    },
    async getPricingOverview() {
      try {
        return await requestJson('/v1/pricing');
      } catch {
        return withStoreFallback((store) => {
          const customRates = store.customPricingPath ? loadCustomPricing(store.customPricingPath) : null;
          return {
            ...getPricingDataMeta(customRates),
            customPricingPath: store.customPricingPath || null,
            unpricedModels: store.getUnpricedModels({ limit: 30 }),
          };
        });
      }
    },
  };
}

export async function handleMcpMessage(msg, { client, version = '0.3.2' } = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const id = msg.id !== undefined ? msg.id : null;
  const method = msg.method;

  // Notifications have no id and expect no response.
  if (id === null && typeof method === 'string' && method.startsWith('notifications/')) {
    return null;
  }
  if (id === null && method === 'notifications/initialized') {
    return null;
  }

  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  if (method === 'initialize') {
    const protocolVersion =
      typeof msg?.params?.protocolVersion === 'string' && msg.params.protocolVersion
        ? msg.params.protocolVersion
        : '2024-11-05';
    return ok({
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'ai-turn-meter', version },
    });
  }
  if (method === 'ping') {
    return ok({});
  }
  if (method === 'tools/list') {
    return ok({ tools: MCP_TOOLS });
  }
  if (method === 'tools/call') {
    const name = msg?.params?.name;
    const args = msg?.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
    try {
      let data;
      if (name === 'get_usage_summary') data = await client.getUsageSummary(args);
      else if (name === 'get_quotas') data = await client.getQuotas(args);
      else if (name === 'get_recent_turns') data = await client.getRecentTurns(args);
      else if (name === 'get_statusline') data = await client.getStatusline(args);
      else if (name === 'get_provider_incidents') data = await client.getProviderIncidents(args);
      else if (name === 'get_recent_sessions') data = await client.getRecentSessions(args);
      else if (name === 'get_session_timeline') {
        if (!args.tool || !args.sessionId) {
          return ok({
            isError: true,
            content: [{ type: 'text', text: 'tool and sessionId are required' }],
          });
        }
        data = await client.getSessionTimeline(args);
      } else if (name === 'get_analytics') data = await client.getAnalytics(args);
      else if (name === 'get_quota_history') {
        if (!args.tool) {
          return ok({
            isError: true,
            content: [{ type: 'text', text: 'tool is required' }],
          });
        }
        data = await client.getQuotaHistory(args);
      } else if (name === 'get_pricing_overview') data = await client.getPricingOverview(args);
      else return err(-32601, `Unknown tool: ${String(name || '')}`);
      return ok({
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      });
    } catch (e) {
      return ok({
        isError: true,
        content: [{ type: 'text', text: e?.message || 'Tool execution failed' }],
      });
    }
  }

  if (id !== null) {
    return err(-32601, `Method not found: ${String(method || '')}`);
  }
  return null;
}

export async function runMcpServer({
  port = DEFAULT_DAEMON_PORT,
  version = '0.3.2',
  input = process.stdin,
  output = process.stdout,
  client = null,
} = {}) {
  const activeClient = client || createDefaultMcpClient({ port });
  let buffer = '';
  return new Promise((resolve) => {
    const processLine = async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        return;
      }
      const response = await handleMcpMessage(msg, { client: activeClient, version });
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    };

    let chain = Promise.resolve();
    input.setEncoding?.('utf8');
    input.on('data', (chunk) => {
      buffer += String(chunk || '');
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        chain = chain.then(() => processLine(line)).catch((e) => {
          try { process.stderr.write(`[ai-turn-meter mcp] ${e?.message || e}\n`); } catch {}
        });
      }
    });
    input.once('end', () => {
      chain = chain
        .then(async () => {
          if (buffer.trim()) await processLine(buffer);
        })
        .finally(resolve);
    });
    input.resume?.();
  });
}
