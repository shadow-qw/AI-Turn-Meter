import { DEFAULT_DAEMON_PORT } from './apps.mjs';
import { readDaemonToken, AUTH_TOKEN_HEADER } from './auth.mjs';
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
];

export function createDefaultMcpClient({ port = DEFAULT_DAEMON_PORT } = {}) {
  const headers = () => {
    const tok = readDaemonToken();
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
      const usage = await this.getUsageSummary({ days: 1, tool });
      return renderStatusline({ usage, tool, format });
    },
    async getProviderIncidents() {
      try {
        return await requestJson('/v1/incidents', 4000);
      } catch {
        return { incidents: {} };
      }
    },
  };
}

export async function handleMcpMessage(msg, { client, version = '0.3.1' } = {}) {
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
  version = '0.3.1',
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
