/**
 * models.dev live pricing feed.
 *
 * The built-in static table only updates with app releases, so newly released models
 * stay unpriced (cost null) for weeks. models.dev publishes a public api.json with
 * per-million-token rates; we refresh it daily in the background, cache it on disk,
 * and consult it only for models the curated built-in table does not know — curated
 * entries always win because they carry tier/multiplier detail the feed lacks.
 *
 * Every failure mode (offline, malformed json, partial write) falls back silently to
 * whatever was cached before, or to no feed at all. Pricing must never break because
 * a network fetch failed.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const FEED_URL = 'https://models.dev/api.json';
const LITELLM_FEED_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const FEED_FILE = 'models-dev-pricing.json';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const UNPRICED_MIN_INTERVAL_MS = 60 * 60 * 1000;

// Providers relevant to the tools this daemon meters, in priority order: when two
// providers expose the same model id at different rates the earlier one wins.
const PROVIDER_PRIORITY = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'xai',
  'mistral',
  'zai',
  'moonshotai',
  'alibaba',
  'qwen',
  'minimax',
  'stepfun',
  'volcengine',
  'siliconflow',
  'amazon-bedrock',
  'google-vertex',
  'togetherai',
  'fireworks-ai',
  'openrouter',
];

let feedTable = null;
let feedMeta = null;
let refreshTimer = null;
let refreshInFlight = null;
let lastUnpricedTriggerMs = 0;
let onFeedUpdatedCb = null;

function feedPathFor(stateDir) {
  return join(stateDir, FEED_FILE);
}

function extractPricingTable(apiJson) {
  const table = {};
  if (!apiJson || typeof apiJson !== 'object') return table;
  for (const provider of PROVIDER_PRIORITY) {
    const models = apiJson[provider]?.models;
    if (!models || typeof models !== 'object') continue;
    for (const [modelId, entry] of Object.entries(models)) {
      if (Object.hasOwn(table, modelId)) continue;
      const cost = entry?.cost;
      if (!cost || typeof cost !== 'object') continue;
      const input = Number(cost.input);
      const output = Number(cost.output);
      // Zero-priced entries on models.dev mean free-tier/unknown, not "costs nothing";
      // treating them as $0 would fabricate confident-looking zero costs.
      if (!(input > 0) && !(output > 0)) continue;
      const rate = { input: input || 0, output: output || 0 };
      if (typeof cost.cache_read === 'number') rate.cacheRead = cost.cache_read;
      if (typeof cost.cache_write === 'number') rate.cacheWrite = cost.cache_write;
      if (typeof cost.reasoning === 'number' && cost.reasoning > 0 && output > 0) {
        // Reasoning tokens bill at output rate for the providers we track; nothing to do.
      }
      const tier = Array.isArray(cost.tiers)
        ? cost.tiers.find((t) => t?.tier?.type === 'context' && Number(t?.tier?.size) > 0)
        : null;
      if (tier) {
        rate.thresholdTokens = Number(tier.tier.size);
        rate.above = {
          input: Number(tier.input) || rate.input,
          output: Number(tier.output) || rate.output,
        };
        if (typeof tier.cache_read === 'number') rate.above.cacheRead = tier.cache_read;
        if (typeof tier.cache_write === 'number') rate.above.cacheWrite = tier.cache_write;
      }
      table[modelId] = rate;
    }
  }
  return table;
}

function extractLitellmPricingTable(rawJson) {
  const table = {};
  if (!rawJson || typeof rawJson !== 'object') return table;
  const ALLOWED_MODES = new Set(['chat', 'responses', 'completion']);
  for (const [rawKey, entry] of Object.entries(rawJson)) {
    if (!entry || typeof entry !== 'object') continue;
    if (rawKey === 'sample_spec') continue;
    if (entry.mode && !ALLOWED_MODES.has(String(entry.mode).toLowerCase())) continue;
    const inPerTok = Number(entry.input_cost_per_token);
    const outPerTok = Number(entry.output_cost_per_token);
    const input = Number.isFinite(inPerTok) && inPerTok > 0 ? Number((inPerTok * 1_000_000).toFixed(6)) : 0;
    const output = Number.isFinite(outPerTok) && outPerTok > 0 ? Number((outPerTok * 1_000_000).toFixed(6)) : 0;
    if (!(input > 0) && !(output > 0)) continue;

    // Strip provider prefix like "openrouter/..." or "anthropic/..." only when unqualified key isn't taken.
    const rawId = String(rawKey).trim().toLowerCase();
    const candidates = [rawId];
    const slashIdx = rawId.lastIndexOf('/');
    if (slashIdx !== -1 && slashIdx < rawId.length - 1) {
      candidates.push(rawId.slice(slashIdx + 1));
    }

    const rate = { input, output };
    const crPerTok = Number(entry.cache_read_input_token_cost);
    if (Number.isFinite(crPerTok) && crPerTok >= 0) {
      rate.cacheRead = Number((crPerTok * 1_000_000).toFixed(6));
    }
    const cwPerTok = Number(entry.cache_creation_input_token_cost);
    if (Number.isFinite(cwPerTok) && cwPerTok >= 0) {
      rate.cacheWrite = Number((cwPerTok * 1_000_000).toFixed(6));
    }

    const aboveIn = Number(entry.input_cost_per_token_above_200k_tokens);
    const aboveOut = Number(entry.output_cost_per_token_above_200k_tokens);
    if ((Number.isFinite(aboveIn) && aboveIn > 0) || (Number.isFinite(aboveOut) && aboveOut > 0)) {
      rate.thresholdTokens = 200_000;
      rate.above = {
        input: Number.isFinite(aboveIn) && aboveIn > 0 ? Number((aboveIn * 1_000_000).toFixed(6)) : rate.input,
        output: Number.isFinite(aboveOut) && aboveOut > 0 ? Number((aboveOut * 1_000_000).toFixed(6)) : rate.output,
      };
    }

    for (const key of candidates) {
      if (!key || Object.hasOwn(table, key)) continue;
      table[key] = rate;
    }
  }
  return table;
}

function hashTable(table) {
  const canonical = JSON.stringify(Object.keys(table).sort().map((k) => [k, table[k]]));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 10);
}

function loadCachedFeed(stateDir) {
  try {
    const file = feedPathFor(stateDir);
    if (!existsSync(file)) return false;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed?.table || typeof parsed.table !== 'object') return false;
    feedTable = parsed.table;
    feedMeta = {
      fetchedAtMs: Number(parsed.fetchedAtMs) || 0,
      versionTag: typeof parsed.versionTag === 'string' ? parsed.versionTag : hashTable(parsed.table),
      modelCount: Object.keys(parsed.table).length,
      sources: Array.isArray(parsed.sources) ? parsed.sources : ['models.dev'],
      litellmModelCount: Number(parsed.litellmModelCount) || 0,
    };
    return true;
  } catch {
    return false;
  }
}

async function fetchJsonSafe(url, fetchImpl) {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`feed http ${res.status} (${url})`);
  return res.json();
}

async function fetchAndCache(stateDir, { fetchImpl = fetch } = {}) {
  const [modelsDevRes, litellmRes] = await Promise.allSettled([
    fetchJsonSafe(FEED_URL, fetchImpl),
    fetchJsonSafe(LITELLM_FEED_URL, fetchImpl),
  ]);

  const table = {};
  const sources = [];
  let litellmAdded = 0;

  if (modelsDevRes.status === 'fulfilled') {
    const primary = extractPricingTable(modelsDevRes.value);
    if (Object.keys(primary).length > 0) {
      Object.assign(table, primary);
      sources.push('models.dev');
    }
  }
  if (litellmRes.status === 'fulfilled') {
    const secondary = extractLitellmPricingTable(litellmRes.value);
    let added = 0;
    for (const [k, v] of Object.entries(secondary)) {
      if (!Object.hasOwn(table, k)) {
        table[k] = v;
        added += 1;
      }
    }
    if (Object.keys(secondary).length > 0) {
      sources.push('litellm');
      litellmAdded = added;
    }
  }

  if (Object.keys(table).length === 0) {
    throw new Error('feed extraction empty');
  }

  const prevTag = feedMeta?.versionTag || null;
  const meta = {
    fetchedAtMs: Date.now(),
    versionTag: hashTable(table),
    modelCount: Object.keys(table).length,
    sources,
    litellmModelCount: litellmAdded,
  };
  if (stateDir) {
    const file = feedPathFor(stateDir);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...meta, table }), { mode: 0o600 });
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch {}
  }
  feedTable = table;
  feedMeta = meta;
  try {
    console.log(`[ai-turn-meter] pricing feed refreshed: ${meta.modelCount} models (${sources.join('+')}) tag=${meta.versionTag}`);
  } catch {}
  if (meta.versionTag !== prevTag && typeof onFeedUpdatedCb === 'function') {
    try {
      onFeedUpdatedCb(meta);
    } catch {}
  }
  return meta;
}

export function getFeedPricingTable() {
  return feedTable;
}

export function getFeedMeta() {
  return feedMeta;
}

export function isFeedStale() {
  if (!feedMeta?.fetchedAtMs) return true;
  return Date.now() - feedMeta.fetchedAtMs > REFRESH_MS;
}

export async function refreshPricingFeedNow({ stateDir = null, fetchImpl = fetch, force = false } = {}) {
  if (!force && !isFeedStale() && feedMeta) {
    return feedMeta;
  }
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = fetchAndCache(stateDir, { fetchImpl })
    .catch((err) => {
      if (force) throw err;
      return null;
    })
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

export function triggerFeedRefreshForUnpriced({
  stateDir = null,
  minIntervalMs = UNPRICED_MIN_INTERVAL_MS,
  fetchImpl = fetch,
} = {}) {
  if (!stateDir) return null;
  const now = Date.now();
  if (now - lastUnpricedTriggerMs < minIntervalMs) return null;
  lastUnpricedTriggerMs = now;
  return refreshPricingFeedNow({ stateDir, fetchImpl, force: false }).catch(() => null);
}

export function initPricingFeed({ stateDir, refresh = true, onUpdated = null, fetchImpl = fetch } = {}) {
  if (typeof onUpdated === 'function') {
    onFeedUpdatedCb = onUpdated;
  } else if (onUpdated === null) {
    onFeedUpdatedCb = null;
  }
  if (!stateDir) return { loaded: false };
  const loaded = loadCachedFeed(stateDir);
  const doRefresh = () => refreshPricingFeedNow({ stateDir, fetchImpl, force: false });
  if (refresh) {
    if (!loaded || isFeedStale()) doRefresh();
    if (!refreshTimer) {
      refreshTimer = setInterval(() => {
        if (isFeedStale()) doRefresh();
      }, 60 * 60 * 1000);
      refreshTimer.unref?.();
    }
  }
  return { loaded, meta: feedMeta };
}

// Test hooks
export function _setFeedForTesting(table, meta = null) {
  feedTable = table;
  feedMeta = meta ?? { fetchedAtMs: Date.now(), versionTag: table ? hashTable(table) : null, modelCount: table ? Object.keys(table).length : 0 };
  lastUnpricedTriggerMs = 0;
}
export { extractPricingTable, extractLitellmPricingTable };
