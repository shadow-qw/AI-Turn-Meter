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
const FEED_FILE = 'models-dev-pricing.json';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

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
];

let feedTable = null;
let feedMeta = null;
let refreshTimer = null;
let refreshInFlight = null;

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
    };
    return true;
  } catch {
    return false;
  }
}

async function fetchAndCache(stateDir) {
  const res = await fetch(FEED_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`feed http ${res.status}`);
  const json = await res.json();
  const table = extractPricingTable(json);
  if (Object.keys(table).length === 0) throw new Error('feed extraction empty');
  const meta = {
    fetchedAtMs: Date.now(),
    versionTag: hashTable(table),
    modelCount: Object.keys(table).length,
  };
  const file = feedPathFor(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...meta, table }), { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch {}
  feedTable = table;
  feedMeta = meta;
  try {
    console.log(`[ai-turn-meter] pricing feed refreshed: ${meta.modelCount} models tag=${meta.versionTag}`);
  } catch {}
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

export function initPricingFeed({ stateDir, refresh = true } = {}) {
  if (!stateDir) return { loaded: false };
  const loaded = loadCachedFeed(stateDir);
  const doRefresh = () => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = fetchAndCache(stateDir)
      .catch(() => null)
      .finally(() => {
        refreshInFlight = null;
      });
    return refreshInFlight;
  };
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
}
export { extractPricingTable };
