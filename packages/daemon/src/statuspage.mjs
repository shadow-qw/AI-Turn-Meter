import { httpRequestJson } from './net.mjs';

export const STATUSPAGE_SOURCES = {
  codex: {
    type: 'statuspage',
    url: 'https://status.openai.com/api/v2/summary.json',
    pageUrl: 'https://status.openai.com',
  },
  claude: {
    type: 'statuspage',
    url: 'https://status.claude.com/api/v2/summary.json',
    pageUrl: 'https://status.claude.com',
  },
  cursor: {
    type: 'statuspage',
    url: 'https://status.cursor.com/api/v2/summary.json',
    pageUrl: 'https://status.cursor.com',
  },
  devin: {
    type: 'statuspage',
    url: 'https://status.devin.ai/api/v2/summary.json',
    pageUrl: 'https://status.devin.ai',
  },
  google: {
    type: 'gcp',
    url: 'https://status.cloud.google.com/incidents.json',
    pageUrl: 'https://status.cloud.google.com',
    tools: ['antigravity', 'gemini-cli'],
    matchRe: /\b(gemini|vertex\s*ai|generative\s*language|code\s*assist)\b/i,
  },
};

const VALID_INDICATORS = new Set(['none', 'minor', 'major', 'critical', 'maintenance']);

export function parseStatuspageSummary(json, pageUrl, nowMs = Date.now()) {
  if (!json || typeof json !== 'object') {
    return {
      indicator: 'unknown',
      description: '状态解析失败',
      url: pageUrl || null,
      fetchedAtMs: nowMs,
      incidents: [],
    };
  }
  const rawIndicator = String(json?.status?.indicator || 'none').trim().toLowerCase();
  const indicator = VALID_INDICATORS.has(rawIndicator) ? rawIndicator : 'unknown';
  const description =
    typeof json?.status?.description === 'string' && json.status.description.trim()
      ? json.status.description.trim()
      : indicator === 'none'
        ? 'All Systems Operational'
        : indicator;

  const rawIncidents = Array.isArray(json?.incidents) ? json.incidents : [];
  const incidents = rawIncidents
    .filter((inc) => inc && typeof inc === 'object' && inc.status !== 'resolved' && inc.status !== 'postmortem')
    .slice(0, 10)
    .map((inc) => ({
      id: String(inc.id || inc.name || Math.random()),
      name: String(inc.name || 'Active Incident'),
      impact: String(inc.impact || indicator || 'minor'),
      status: String(inc.status || 'investigating'),
      shortlink: typeof inc.shortlink === 'string' ? inc.shortlink : pageUrl || null,
      updatedAt: typeof inc.updated_at === 'string' ? inc.updated_at : null,
    }));

  return {
    indicator: incidents.length > 0 && indicator === 'none' ? 'minor' : indicator,
    description,
    url: pageUrl || json?.page?.url || null,
    fetchedAtMs: nowMs,
    incidents,
  };
}

export function parseGcpIncidents(json, pageUrl, matchRe, nowMs = Date.now()) {
  if (!Array.isArray(json)) {
    return {
      indicator: 'unknown',
      description: '状态解析失败',
      url: pageUrl || null,
      fetchedAtMs: nowMs,
      incidents: [],
    };
  }

  const active = [];
  for (const inc of json) {
    if (!inc || typeof inc !== 'object') continue;
    if (inc.end) continue; // resolved
    const serviceName = String(inc.service_name || '');
    const externalDesc = String(inc.external_desc || '');
    const affected = Array.isArray(inc.affected_products)
      ? inc.affected_products.map((p) => String(p?.title || '')).join(' ')
      : '';
    const hay = `${serviceName} ${externalDesc} ${affected}`;
    if (matchRe && !matchRe.test(hay)) continue;
    const rawSeverity = String(inc.severity || 'medium').toLowerCase();
    const impact = rawSeverity === 'high' ? 'major' : rawSeverity === 'low' ? 'minor' : 'minor';
    active.push({
      id: String(inc.id || inc.number || externalDesc || Math.random()),
      name: externalDesc || serviceName || 'Google Cloud Incident',
      impact,
      status: String(inc.most_recent_update?.status || 'AVAILABLE').toLowerCase(),
      shortlink: typeof inc.uri === 'string'
        ? inc.uri.startsWith('http')
          ? inc.uri
          : `${pageUrl || 'https://status.cloud.google.com'}${inc.uri.startsWith('/') ? '' : '/'}${inc.uri}`
        : pageUrl || null,
      updatedAt: typeof inc.modified === 'string' ? inc.modified : inc.begin || null,
    });
    if (active.length >= 10) break;
  }

  const hasMajor = active.some((i) => i.impact === 'major' || i.impact === 'critical');
  return {
    indicator: active.length === 0 ? 'none' : hasMajor ? 'major' : 'minor',
    description:
      active.length === 0
        ? 'All Services Available'
        : `${active.length} active Gemini / Vertex AI incident(s)`,
    url: pageUrl || null,
    fetchedAtMs: nowMs,
    incidents: active,
  };
}

export function createStatuspageMonitor({
  ttlMs = 10 * 60_000,
  timeoutMs = 5000,
  fetcher = httpRequestJson,
} = {}) {
  let cachedByTool = {};
  let lastRefreshAtMs = 0;
  let inflightPromise = null;

  function getCached() {
    return { ...cachedByTool };
  }

  function reset() {
    cachedByTool = {};
    lastRefreshAtMs = 0;
    inflightPromise = null;
  }

  async function fetchOne(sourceKey, spec, { claudeProxyUrl = null, nowMs = Date.now() } = {}) {
    try {
      const opts = {
        timeoutMs,
        ...(sourceKey === 'claude' && claudeProxyUrl ? { proxyUrl: claudeProxyUrl } : {}),
      };
      const res = await fetcher(spec.url, opts);
      if (!res || res.status < 200 || res.status >= 300 || !res.data) {
        return null;
      }
      if (spec.type === 'gcp') {
        return parseGcpIncidents(res.data, spec.pageUrl, spec.matchRe, nowMs);
      }
      return parseStatuspageSummary(res.data, spec.pageUrl, nowMs);
    } catch {
      return null;
    }
  }

  async function refresh({ force = false, enabledTools = null, claudeProxyUrl = null, nowMs = Date.now() } = {}) {
    if (!force && lastRefreshAtMs > 0 && nowMs - lastRefreshAtMs < ttlMs && Object.keys(cachedByTool).length > 0) {
      return getCached();
    }
    if (inflightPromise) return inflightPromise;

    const isEnabled = (toolKey) => !enabledTools || enabledTools[toolKey] !== false;
    inflightPromise = (async () => {
      const next = { ...cachedByTool };
      const tasks = Object.entries(STATUSPAGE_SOURCES).map(async ([sourceKey, spec]) => {
        const targetTools = spec.tools || [sourceKey];
        if (!targetTools.some((t) => isEnabled(t))) return;
        const parsed = await fetchOne(sourceKey, spec, { claudeProxyUrl, nowMs });
        if (!parsed) return;
        for (const t of targetTools) {
          next[t] = parsed;
        }
      });
      await Promise.allSettled(tasks);
      cachedByTool = next;
      lastRefreshAtMs = nowMs;
      return getCached();
    })().finally(() => {
      inflightPromise = null;
    });

    return inflightPromise;
  }

  return {
    getCached,
    refresh,
    reset,
  };
}
