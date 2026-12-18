import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MODEL_PRICING_PER_M, PRICING_DATA_SOURCE, PRICING_DATA_VERSION } from './pricing-data.mjs';
import { getFeedPricingTable, getFeedMeta } from './pricing-feed.mjs';


export { PRICING_DATA_SOURCE, PRICING_DATA_VERSION };

export function getPricingDataMeta(customRates = null) {
  const customModelCount = customRates && typeof customRates === 'object' ? Object.keys(customRates).length : 0;
  const feed = getFeedMeta();
  return {
    version: PRICING_DATA_VERSION,
    source: PRICING_DATA_SOURCE,
    builtInModelCount: Object.keys(MODEL_PRICING_PER_M).length,
    customModelCount,
    feed: feed
      ? {
          versionTag: feed.versionTag,
          modelCount: feed.modelCount,
          fetchedAtMs: feed.fetchedAtMs,
          source: Array.isArray(feed.sources) && feed.sources.length > 0 ? feed.sources.join(' + ') : 'models.dev',
          sources: Array.isArray(feed.sources) ? feed.sources : ['models.dev'],
        }
      : null,
  };
}

const MODEL_ALIASES = {
  'gpt-5.6': 'gpt-5.6-sol',
  'gpt-reserve': 'gpt-5.6-luna',
  'gpt-daybreak-blue-latest': 'gpt-5.6-sol',
  'gpt-daybreak-red-latest': 'gpt-5.6-cyber',
  'gemini-pro-default': 'gemini-3.1-pro',
  'gemini-pro-agent': 'gemini-3.1-pro',
  // Gemini 3.7 Flash is not on Google's pricing page; models.dev and LiteLLM list the same
  // $0.75 / $0.075 / $3.75 as 3.6 and 3.8 Flash, so it follows their schedule.
  'gemini-3.7-flash-safety-le': 'gemini-3.6-flash',
  'gemini-3.7-flash-exp-b': 'gemini-3.6-flash',
  'gemini-3.7-flash': 'gemini-3.6-flash',
  // Antigravity response-model codenames, mapped the same way as ccusage and tokscale: the
  // gemini-3-flash-a/-b/-agent family is the legacy responseModel of Gemini 3.5 Flash.
  'gemini-3-flash-a': 'gemini-3.5-flash',
  'gemini-3-flash-b': 'gemini-3.5-flash',
  'gemini-3-flash-agent': 'gemini-3.5-flash',
  'gemini-3-flash-agent-a': 'gemini-3.5-flash',
  'gemini-3-flash-agent-b': 'gemini-3.5-flash',
  'gemini-3-flash-c': 'gemini-3-flash-preview',
  'gemini-3-flash': 'gemini-3-flash-preview',
  // Orchestrator mode (antigravity.google/docs/models#orchestrator): planner steps report the
  // orchestrator id, executor steps report gemini-flash-worker-agy, which is Gemini 4 Hydrogen
  // (google-antigravity/antigravity-cli#1710). g1-pro is "Orchestrator (Argon)"; the plain id is the
  // Enterprise pairing with a Gemini 4 Carbon planner.
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-g1-pro': 'gemini-4-argon',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-flash-worker-agy': 'gemini-4-hydrogen',
  'claude-sonnet-3.7': 'claude-3.7-sonnet',
  'claude-sonnet-3.5': 'claude-3.5-sonnet',
  'claude-haiku-3.5': 'claude-3.5-haiku',
};

// Per-call prompt-size bands, bounded at every published long-context threshold (100K, 200K,
// 272K) so a bucket never straddles one. 'le_200k' is the legacy band of rows stored before the
// 100K boundary existed.
const BAND_RANGES = {
  le_100k: [0, 100_000],
  '100k_200k': [100_000, 200_000],
  le_200k: [0, 200_000],
  '200k_272k': [200_000, 272_000],
  gt_272k: [272_000, Infinity],
};
const VALID_BANDS = new Set(Object.keys(BAND_RANGES));

export function classifyContextBand(callInputTokens) {
  const n = Number(callInputTokens) || 0;
  if (n > 272_000) return 'gt_272k';
  if (n > 200_000) return '200k_272k';
  if (n > 100_000) return '100k_200k';
  return 'le_100k';
}

export function normalizeServiceTier(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase().replace(/^ultra_fast$/, 'ultrafast');
  if (norm === 'lightning') return 'ultrafast';
  if (norm === 'priority' || norm === 'fast' || norm === 'ultrafast' || norm === 'flex' || norm === 'batch') {
    return norm;
  }
  return null;
}

export function normalizeInferenceGeo(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'global') return null;
  if (norm === 'us' || norm.startsWith('us_') || norm.startsWith('us-')) return 'us';
  return norm;
}

function toNonNegIntVal(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normalizeBucketModel(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return null;
  return trimmed;
}

export function accumulateUsageBucket(bucketMap, call) {
  if (!(bucketMap instanceof Map) || !call || typeof call !== 'object') return;
  const u = toNonNegIntVal(call.uncachedInput);
  const cr = toNonNegIntVal(call.cacheRead);
  const cw5 = toNonNegIntVal(call.cacheWrite5m);
  const cw1h = toNonNegIntVal(call.cacheWrite1h);
  const out = toNonNegIntVal(call.output);
  const callInput = u + cr + cw5 + cw1h;
  if (callInput === 0 && out === 0) return;

  const b = classifyContextBand(callInput);
  const m = normalizeBucketModel(call.model);
  const st = normalizeServiceTier(call.serviceTier);
  const geo = normalizeInferenceGeo(call.inferenceGeo);
  const ms = toNonNegIntVal(call.activeMs);
  const so = toNonNegIntVal(call.timedOutput);
  const key = `${m || ''}\0${st || ''}\0${geo || ''}\0${b}`;

  let bkt = bucketMap.get(key);
  if (!bkt) {
    bkt = {
      ...(m ? { m } : {}),
      ...(st ? { st } : {}),
      ...(geo ? { geo } : {}),
      b,
      c: 0,
      in: 0,
      u: 0,
      cr: 0,
      cw5: 0,
      cw1h: 0,
      out: 0,
    };
    bucketMap.set(key, bkt);
  }
  bkt.c += Math.max(1, toNonNegIntVal(call.calls) || 1);
  bkt.in += callInput;
  bkt.u += u;
  bkt.cr += cr;
  bkt.cw5 += cw5;
  bkt.cw1h += cw1h;
  bkt.out += out;
  if (ms > 0 && so > 0) {
    bkt.ms = (bkt.ms || 0) + ms;
    bkt.so = (bkt.so || 0) + so;
  }
}

export function finalizeUsageBuckets(bucketMap) {
  if (!(bucketMap instanceof Map) || bucketMap.size === 0) return null;
  return Array.from(bucketMap.values());
}

export const PRICING_SCHEMA_REV = 2;
const SANITIZED_BUCKETS = Symbol('sanitizedUsageBuckets');
const DEFAULT_RATE_META_CACHE = new Map();
const CUSTOM_RATE_META_CACHE = new WeakMap();

export function sanitizeUsageBuckets(raw) {
  if (Array.isArray(raw) && raw[SANITIZED_BUCKETS] === true) {
    return raw;
  }
  let arr = raw;
  if (typeof arr === 'string') {
    const trimmed = arr.trim();
    if (!trimmed) return null;
    try {
      arr = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return null;

  const outList = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const u = toNonNegIntVal(item.u);
    const cr = toNonNegIntVal(item.cr);
    const cw5 = toNonNegIntVal(item.cw5);
    const cw1h = toNonNegIntVal(item.cw1h);
    const out = toNonNegIntVal(item.out);
    const sumIn = u + cr + cw5 + cw1h;
    const totalIn = Math.max(sumIn, toNonNegIntVal(item.in));
    if (totalIn === 0 && out === 0) continue;

    const b = typeof item.b === 'string' && VALID_BANDS.has(item.b) ? item.b : classifyContextBand(totalIn);
    const m = normalizeBucketModel(item.m);
    const st = normalizeServiceTier(item.st);
    const geo = normalizeInferenceGeo(item.geo);
    const ms = toNonNegIntVal(item.ms);
    const so = toNonNegIntVal(item.so);
    const c = Math.max(1, toNonNegIntVal(item.c) || 1);

    outList.push({
      ...(m ? { m } : {}),
      ...(st ? { st } : {}),
      ...(geo ? { geo } : {}),
      b,
      c,
      in: totalIn,
      u,
      cr,
      cw5,
      cw1h,
      out,
      ...(ms > 0 && so > 0 ? { ms, so } : {}),
    });
  }
  if (outList.length === 0) return null;
  Object.defineProperty(outList, SANITIZED_BUCKETS, { value: true });
  return outList;
}

export function defaultCustomPricingPath() {
  return join(homedir(), '.local', 'share', 'ai-turn-meter', 'custom-pricing.json');
}

export function writeCustomPricingTemplateIfMissing(filePath = defaultCustomPricingPath()) {
  if (!filePath) return { created: false, path: null };
  if (existsSync(filePath)) return { created: false, path: filePath };
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const template = {
    _comment: 'Per-1M-token USD overrides. Model keys (lowercase) take precedence over built-in and auto-synced feeds.',
    _exampleFormat: 'Add entries like "my-custom-model": { "input": 1.5, "cacheRead": 0.15, "cacheWrite": 1.875, "output": 6.0 }',
  };
  writeFileSync(filePath, `${JSON.stringify(template, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch {}
  return { created: true, path: filePath };
}

const customCache = new Map();

export function loadCustomPricing(filePath = defaultCustomPricingPath()) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    const cached = customCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.rates;
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const normalized = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object') continue;
      if (!Number.isFinite(v.input) || v.input < 0 || !Number.isFinite(v.output) || v.output < 0) continue;
      const entry = {
        input: v.input,
        output: v.output,
      };
      for (const optKey of [
        'cacheRead',
        'cacheWrite',
        'cacheWrite1h',
        'fastMultiplier',
        'ultrafastMultiplier',
        'batchMultiplier',
        'regionalUsMultiplier',
        'thresholdTokens',
      ]) {
        if (typeof v[optKey] === 'number' && Number.isFinite(v[optKey]) && v[optKey] >= 0) {
          entry[optKey] = v[optKey];
        }
      }
      if (
        entry.regionalUsMultiplier === undefined &&
        typeof v.usGeoMultiplier === 'number' &&
        Number.isFinite(v.usGeoMultiplier) &&
        v.usGeoMultiplier >= 0
      ) {
        entry.regionalUsMultiplier = v.usGeoMultiplier;
      }
      if (v.above && typeof v.above === 'object') entry.above = v.above;
      if (Array.isArray(v.effectiveChanges)) entry.effectiveChanges = v.effectiveChanges;
      normalized[String(k).trim().toLowerCase()] = entry;
    }
    customCache.set(filePath, { mtimeMs: st.mtimeMs, rates: normalized });
    return normalized;
  } catch {
    return null;
  }
}

function addCandidate(map, name, inferredServiceTier = null) {
  if (!name) return;
  if (!map.has(name)) {
    map.set(name, inferredServiceTier);
  } else if (inferredServiceTier === null && map.get(name) !== null) {
    map.set(name, null);
  }
}

function normalizeModelCandidateEntries(rawModel) {
  if (typeof rawModel !== 'string') return [];
  const raw = rawModel.trim().toLowerCase();
  if (!raw || raw === 'unknown' || raw.startsWith('测试模型')) return [];

  const candidateMap = new Map();
  addCandidate(candidateMap, raw, null);
  const slashParts = raw.split('/');
  if (slashParts.length > 1) {
    addCandidate(candidateMap, slashParts[slashParts.length - 1], null);
  }

  for (const c of Array.from(candidateMap.keys())) {
    // Strip trailing parenthetical qualifiers like "(1M context)" or "(Auto Balanced)"
    const noParens = c.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    const spaced = noParens.replace(/\s+/g, '-');
    addCandidate(candidateMap, spaced, null);
    // Strip optional provider prefix like "cursor-"
    const noPrefix = spaced.replace(/^cursor-/, '');
    addCandidate(candidateMap, noPrefix, null);
    // Strip trailing YYYYMMDD snapshots (e.g. claude-opus-4-5-20251101)
    const noDate = noPrefix.replace(/-\d{8}$/, '');
    addCandidate(candidateMap, noDate, null);
    // Normalize dotted versions before stripping -fast/-high so distinct speed tiers (e.g. composer-2-5-fast) match first
    const dottedNoDate = noDate
      .replace(/(\d+)-(\d+)(?=-|$)/g, '$1.$2')
      .replace(/(\d+)p(\d+)(?=-|$)/g, '$1.$2');
    addCandidate(candidateMap, dottedNoDate, null);

    // Strip context / reasoning-effort / speed suffixes (e.g. -1m, @1m, [1m], -thinking-high, -xhigh-fast, -tiered-high, -max)
    const contextSuffixRe = /(?:[-@](?:1m|200k)|\[(?:1m|200k)\])$/;
    const noContext = noDate.replace(contextSuffixRe, '');
    const effortRe = /(?:-(?:tiered|thinking|xhigh|high|medium|low|ultrafast|lightning|fast|max))+$/;
    const strippedMatch = noContext.match(effortRe);
    const strippedSuffix = strippedMatch ? strippedMatch[0] : '';
    const inferredTier = /(?:^|-)(?:ultrafast|lightning)(?:-|$)/.test(strippedSuffix)
      ? 'ultrafast'
      : /(?:^|-)fast(?:-|$)/.test(strippedSuffix)
        ? 'fast'
        : null;
    const noEffort = noContext.replace(effortRe, '').replace(contextSuffixRe, '');
    addCandidate(candidateMap, noEffort, inferredTier);

    // Normalize claude-opus-5-5 -> claude-opus-5.5 and glm-5p3 -> glm-5.3
    const dotted = noEffort
      .replace(/(\d+)-(\d+)(?=-|$)/g, '$1.$2')
      .replace(/(\d+)p(\d+)(?=-|$)/g, '$1.$2');
    addCandidate(candidateMap, dotted, inferredTier);

    // Normalize inverted Claude ordering: claude-4.5-opus -> claude-opus-4.5, claude-4.0-sonnet -> claude-sonnet-4
    const revClaude = dotted.match(/^claude-(\d+(?:\.\d+)?)-(opus|sonnet|haiku)$/);
    if (revClaude) {
      const ver = revClaude[1].replace(/\.0$/, '');
      addCandidate(candidateMap, `claude-${revClaude[2]}-${ver}`, inferredTier);
    }
    // Map newer gpt-6.<minor>-<tier> (e.g. gpt-6.2-astra, gpt-6.3-mini) to known rates
    const gpt6Match = dotted.match(/^gpt-6(?:\.\d+)?-([a-z]+)$/);
    if (gpt6Match) {
      addCandidate(candidateMap, `gpt-6.1-${gpt6Match[1]}`, inferredTier);
      addCandidate(candidateMap, `gpt-6-${gpt6Match[1]}`, inferredTier);
    }
    // Map hy3-dev* variants to hy3
    if (/^hy3-dev/.test(dotted)) addCandidate(candidateMap, 'hy3', inferredTier);
    // Map deepseek-v41-flash-* variants to deepseek-flash
    if (/^deepseek-v\d+-flash\b/.test(dotted)) addCandidate(candidateMap, 'deepseek-flash', inferredTier);
  }

  for (const [c, tier] of Array.from(candidateMap.entries())) {
    if (MODEL_ALIASES[c]) addCandidate(candidateMap, MODEL_ALIASES[c], tier);
  }

  return Array.from(candidateMap.entries()).map(([candidate, inferredServiceTier]) => ({
    candidate,
    inferredServiceTier,
  }));
}

/**
 * A speed tier inferred from a name suffix (e.g. "-fast") only applies to a base model that
 * actually has that tier. Otherwise the suffix names a separate SKU (e.g. grok-4-fast is a
 * cheaper model, not grok-4 at 2x), so the base rate must not be borrowed.
 */
function rateSupportsInferredTier(rate, inferredServiceTier) {
  if (inferredServiceTier === 'fast') return typeof rate?.fastMultiplier === 'number';
  if (inferredServiceTier === 'ultrafast') return typeof rate?.ultrafastMultiplier === 'number';
  return true;
}

function resolveModelPricingMetaUncached(model, customRates = null) {
  const entries = normalizeModelCandidateEntries(model);
  if (entries.length === 0) return null;

  // Lookup precedence: user custom rates, then the curated built-in table (richest tier
  // data), then the models.dev live feed — the feed only ever wins for models the
  // curated table does not know, which is exactly the new-model coverage gap it exists
  // to close.
  for (const table of [
    customRates && typeof customRates === 'object' ? customRates : null,
    MODEL_PRICING_PER_M,
    getFeedPricingTable(),
  ]) {
    if (!table) continue;
    for (const { candidate, inferredServiceTier } of entries) {
      const rate = Object.hasOwn(table, candidate) ? table[candidate] : null;
      if (rate && rateSupportsInferredTier(rate, inferredServiceTier)) {
        return { rate, inferredServiceTier };
      }
    }
  }
  return null;
}

function resolveModelPricingMeta(model, customRates = null) {
  if (typeof model !== 'string' || !model) return null;
  const hasCustom = Boolean(customRates && typeof customRates === 'object');
  const feedTag = getFeedMeta()?.versionTag || 'nofeed';
  const cacheKey = `${model}|${feedTag}`;
  if (!hasCustom) {
    if (DEFAULT_RATE_META_CACHE.has(cacheKey)) {
      return DEFAULT_RATE_META_CACHE.get(cacheKey);
    }
    const res = resolveModelPricingMetaUncached(model, null);
    if (DEFAULT_RATE_META_CACHE.size >= 4096) {
      DEFAULT_RATE_META_CACHE.clear();
    }
    DEFAULT_RATE_META_CACHE.set(cacheKey, res);
    return res;
  }
  let customMap = CUSTOM_RATE_META_CACHE.get(customRates);
  if (!customMap) {
    customMap = new Map();
    CUSTOM_RATE_META_CACHE.set(customRates, customMap);
  }
  if (customMap.has(cacheKey)) {
    return customMap.get(cacheKey);
  }
  const res = resolveModelPricingMetaUncached(model, customRates);
  if (customMap.size >= 4096) {
    customMap.clear();
  }
  customMap.set(cacheKey, res);
  return res;
}

/**
 * Resolve per-1M-token pricing entry for a model name, checking optional customRates first.
 * @param {string} model
 * @param {Record<string, any> | null} [customRates]
 */
export function resolveModelPricing(model, customRates = null) {
  const meta = resolveModelPricingMeta(model, customRates);
  return meta ? meta.rate : null;
}

function applyEffectiveSchedule(base, completedAtMs) {
  if (
    !base ||
    !Array.isArray(base.effectiveChanges) ||
    typeof completedAtMs !== 'number' ||
    !Number.isFinite(completedAtMs)
  ) {
    return base;
  }
  let resolved = base;
  for (const chg of base.effectiveChanges) {
    if (chg && typeof chg.fromMs === 'number' && completedAtMs >= chg.fromMs) {
      resolved = { ...resolved, ...chg };
    }
  }
  return resolved;
}

function resolveBandLongTier(band, thresholdTokens, avgContextTokens) {
  const range = BAND_RANGES[band];
  if (!range) return avgContextTokens > thresholdTokens;
  // Every call in the band is above (or at/below) the threshold: exact per-request decision.
  if (thresholdTokens <= range[0]) return true;
  if (thresholdTokens >= range[1]) return false;
  // Threshold inside the band (only legacy 'le_200k' rows vs. a 100K threshold): approximate.
  return avgContextTokens > thresholdTokens;
}

function resolveTierMultiplier(rate, serviceTier, inferenceGeo) {
  let stMult = 1;
  const st = normalizeServiceTier(serviceTier);
  if (st === 'priority' || st === 'fast') {
    stMult = typeof rate.fastMultiplier === 'number' && rate.fastMultiplier > 0 ? rate.fastMultiplier : 2;
  } else if (st === 'ultrafast') {
    stMult = typeof rate.ultrafastMultiplier === 'number' && rate.ultrafastMultiplier > 0 ? rate.ultrafastMultiplier : 3;
  } else if (st === 'flex' || st === 'batch') {
    stMult = typeof rate.batchMultiplier === 'number' && rate.batchMultiplier > 0 ? rate.batchMultiplier : 0.5;
  }

  let geoMult = 1;
  const geo = normalizeInferenceGeo(inferenceGeo);
  if (geo === 'us') {
    geoMult = typeof rate.regionalUsMultiplier === 'number' && rate.regionalUsMultiplier > 0 ? rate.regionalUsMultiplier : 1;
  }

  return stMult * geoMult;
}

function computeTieredBreakdown({
  base,
  serviceTier,
  inferenceGeo,
  useLongTier,
  uncachedInputTokens,
  cacheReadTokens,
  cacheWrite5mTokens,
  cacheWrite1hTokens,
  outputTokens,
}) {
  const tier = useLongTier ? { ...base, ...base.above } : base;
  const mult = resolveTierMultiplier(tier, serviceTier, inferenceGeo);

  const baseInput = Number(tier.input) || 0;
  const inputRate = baseInput * mult;
  const cacheReadRate =
    (tier.cacheRead !== undefined && tier.cacheRead !== null ? Number(tier.cacheRead) : baseInput) * mult;
  const cacheWrite5mRate =
    (tier.cacheWrite !== undefined && tier.cacheWrite !== null ? Number(tier.cacheWrite) : baseInput) * mult;
  const cacheWrite1hRate =
    (tier.cacheWrite1h !== undefined && tier.cacheWrite1h !== null ? Number(tier.cacheWrite1h) : baseInput * 2) * mult;
  const outputRate = (Number(tier.output) || 0) * mult;

  const uncachedCostUsd = (uncachedInputTokens / 1_000_000) * inputRate;
  const cacheReadCostUsd = (cacheReadTokens / 1_000_000) * cacheReadRate;
  const cacheWriteCostUsd =
    (cacheWrite5mTokens / 1_000_000) * cacheWrite5mRate +
    (cacheWrite1hTokens / 1_000_000) * cacheWrite1hRate;
  const outputCostUsd = (outputTokens / 1_000_000) * outputRate;
  const savingsUsd = Math.max(0, (cacheReadTokens / 1_000_000) * (inputRate - cacheReadRate));

  return { uncachedCostUsd, cacheReadCostUsd, cacheWriteCostUsd, outputCostUsd, savingsUsd };
}

/**
 * Estimate API-equivalent USD cost & cache savings for a normalized turn.
 * Returns `{ priced: false, costUsd: null, savingsUsd: null }` for unknown models.
 * @param {object} turn
 * @param {Record<string, any> | null} [customRates]
 */
export function estimateTurnCost(turn, customRates = null) {
  const explicitCost =
    typeof turn?.explicitCostUsd === 'number' && Number.isFinite(turn.explicitCostUsd) && turn.explicitCostUsd >= 0
      ? Number(turn.explicitCostUsd.toFixed(6))
      : null;

  const buckets = sanitizeUsageBuckets(turn?.usageBuckets);
  if (buckets) {
    let pricedBuckets = 0;
    let unpricedBuckets = 0;
    let uncachedCostUsd = 0;
    let cacheReadCostUsd = 0;
    let cacheWriteCostUsd = 0;
    let outputCostUsd = 0;
    let savingsUsd = 0;

    for (const bkt of buckets) {
      const meta = resolveModelPricingMeta(bkt.m || turn?.model, customRates);
      if (!meta) {
        // Never price an unknown model at another model's rate; report it as unpriced instead.
        unpricedBuckets += 1;
        continue;
      }
      pricedBuckets += 1;

      const base = applyEffectiveSchedule(meta.rate, turn?.completedAtMs);
      const bktCalls = Math.max(1, Number(bkt.c) || 1);
      const avgContextTokens = bkt.in / bktCalls;
      const useLongTier =
        typeof base.thresholdTokens === 'number' &&
        base.above &&
        resolveBandLongTier(bkt.b, base.thresholdTokens, avgContextTokens);

      const part = computeTieredBreakdown({
        base,
        serviceTier: bkt.st || turn?.serviceTier || meta.inferredServiceTier,
        inferenceGeo: bkt.geo || turn?.inferenceGeo,
        useLongTier,
        uncachedInputTokens: bkt.u,
        cacheReadTokens: bkt.cr,
        cacheWrite5mTokens: bkt.cw5,
        cacheWrite1hTokens: bkt.cw1h,
        outputTokens: bkt.out,
      });

      uncachedCostUsd += part.uncachedCostUsd;
      cacheReadCostUsd += part.cacheReadCostUsd;
      cacheWriteCostUsd += part.cacheWriteCostUsd;
      outputCostUsd += part.outputCostUsd;
      savingsUsd += part.savingsUsd;
    }

    if (pricedBuckets === 0) {
      return {
        priced: explicitCost !== null,
        costUsd: explicitCost,
        savingsUsd: explicitCost !== null ? 0 : null,
        uncachedCostUsd: null,
        cacheReadCostUsd: null,
        cacheWriteCostUsd: null,
        outputCostUsd: null,
      };
    }

    const costUsd =
      explicitCost !== null
        ? explicitCost
        : uncachedCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd;

    return {
      priced: true,
      // Some calls in this turn used a model with no known rate: the cost covers the rest only.
      partial: explicitCost === null && unpricedBuckets > 0,
      costUsd: Number(costUsd.toFixed(6)),
      savingsUsd: Number(savingsUsd.toFixed(6)),
      uncachedCostUsd: Number(uncachedCostUsd.toFixed(6)),
      cacheReadCostUsd: Number(cacheReadCostUsd.toFixed(6)),
      cacheWriteCostUsd: Number(cacheWriteCostUsd.toFixed(6)),
      outputCostUsd: Number(outputCostUsd.toFixed(6)),
    };
  }

  const meta = resolveModelPricingMeta(turn?.model, customRates);
  if (!meta) {
    return {
      priced: explicitCost !== null,
      costUsd: explicitCost,
      savingsUsd: explicitCost !== null ? 0 : null,
      uncachedCostUsd: null,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
      outputCostUsd: null,
    };
  }

  const finiteNonNeg = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const base = applyEffectiveSchedule(meta.rate, turn?.completedAtMs);
  const hasExplicitTotalInput =
    turn?.totalInputTokens !== undefined &&
    turn?.totalInputTokens !== null &&
    Number.isFinite(Number(turn.totalInputTokens));
  const totalInputTokens = finiteNonNeg(turn?.totalInputTokens);
  const rawCacheRead = finiteNonNeg(turn?.cacheReadTokens);
  const rawCacheWrite = finiteNonNeg(turn?.cacheWriteTokens);
  const cacheReadTokens = hasExplicitTotalInput ? Math.min(rawCacheRead, totalInputTokens) : rawCacheRead;
  const cacheWriteTokens = hasExplicitTotalInput
    ? Math.min(rawCacheWrite, Math.max(0, totalInputTokens - cacheReadTokens))
    : rawCacheWrite;
  const rawCacheWrite1h = finiteNonNeg(turn?.cacheWrite1hTokens);
  const cacheWrite1hTokens = Math.min(rawCacheWrite1h, cacheWriteTokens);
  const cacheWrite5mTokens = Math.max(0, cacheWriteTokens - cacheWrite1hTokens);
  const hasExplicitUncached =
    turn?.uncachedInputTokens !== undefined &&
    turn?.uncachedInputTokens !== null &&
    Number.isFinite(Number(turn.uncachedInputTokens));
  const rawUncached = hasExplicitUncached ? finiteNonNeg(turn.uncachedInputTokens) : 0;
  const uncachedInputTokens = hasExplicitUncached
    ? hasExplicitTotalInput
      ? Math.min(rawUncached, Math.max(0, totalInputTokens - cacheReadTokens - cacheWriteTokens))
      : rawUncached
    : Math.max(0, totalInputTokens - cacheReadTokens - cacheWriteTokens);
  const outputTokens = finiteNonNeg(turn?.outputTokens);
  const callCount = Math.max(1, finiteNonNeg(turn?.callCount) || 1);

  const avgContextTokens = totalInputTokens / callCount;
  const isCursorHookCumulative = turn?.host === 'cursor-ide' && callCount <= 1;
  const useLongTier =
    !isCursorHookCumulative &&
    typeof base.thresholdTokens === 'number' &&
    base.above &&
    avgContextTokens > base.thresholdTokens;

  const part = computeTieredBreakdown({
    base,
    serviceTier: turn?.serviceTier || meta.inferredServiceTier,
    inferenceGeo: turn?.inferenceGeo,
    useLongTier,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    outputTokens,
  });
  const safeUsd = (v) => (Number.isFinite(v) && v > 0 ? Number(v.toFixed(6)) : 0);
  const costUsd =
    explicitCost !== null
      ? explicitCost
      : Math.max(0, part.uncachedCostUsd) +
        Math.max(0, part.cacheReadCostUsd) +
        Math.max(0, part.cacheWriteCostUsd) +
        Math.max(0, part.outputCostUsd);

  return {
    priced: true,
    costUsd: safeUsd(costUsd),
    savingsUsd: safeUsd(part.savingsUsd),
    uncachedCostUsd: safeUsd(part.uncachedCostUsd),
    cacheReadCostUsd: safeUsd(part.cacheReadCostUsd),
    cacheWriteCostUsd: safeUsd(part.cacheWriteCostUsd),
    outputCostUsd: safeUsd(part.outputCostUsd),
  };
}

/**
 * Group a turn's `usageBuckets` by model and compute per-model counts, tokens, cache hit rate,
 * and cost when more than one distinct model participated in the turn.
 * Returns `null` for single-model turns or turns without bucket breakdowns.
 *
 * @param {object} turn
 * @param {Record<string, any> | null} [customRates]
 */
export function computeTurnModelBreakdown(turn, customRates = null) {
  const buckets = sanitizeUsageBuckets(turn?.usageBuckets);
  if (!buckets || buckets.length === 0) return null;

  const fallbackModel =
    typeof turn?.model === 'string' && turn.model.trim() && turn.model !== 'unknown'
      ? turn.model.trim()
      : null;

  const groups = new Map();
  for (const bkt of buckets) {
    const modelName = bkt.m || fallbackModel || 'unknown';
    let g = groups.get(modelName);
    if (!g) {
      g = {
        callCount: 0,
        totalInputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        activeMs: 0,
        timedOutput: 0,
        buckets: [],
      };
      groups.set(modelName, g);
    }
    g.callCount += Math.max(1, Number(bkt.c) || 1);
    g.totalInputTokens += Number(bkt.in) || 0;
    g.cacheReadTokens += Number(bkt.cr) || 0;
    g.outputTokens += Number(bkt.out) || 0;
    if ((Number(bkt.ms) || 0) > 0 && (Number(bkt.so) || 0) > 0) {
      g.activeMs += Number(bkt.ms);
      g.timedOutput += Number(bkt.so);
    }
    g.buckets.push(bkt);
  }

  if (groups.size <= 1) return null;

  const out = [];
  for (const [modelName, g] of groups.entries()) {
    const subCost = estimateTurnCost(
      {
        ...turn,
        model: modelName,
        explicitCostUsd: null,
        usageBuckets: g.buckets,
      },
      customRates
    );
    const tps =
      g.activeMs >= 150 && g.timedOutput > 0
        ? Number((g.timedOutput / (g.activeMs / 1000)).toFixed(1))
        : null;
    out.push({
      model: modelName,
      callCount: g.callCount,
      totalInputTokens: g.totalInputTokens,
      outputTokens: g.outputTokens,
      cacheRatePct:
        g.totalInputTokens > 0
          ? Number(Math.min(100, Math.max(0, (g.cacheReadTokens / g.totalInputTokens) * 100)).toFixed(1))
          : null,
      tps,
      estimatedCostUsd: subCost.priced ? subCost.costUsd : null,
    });
  }
  return out;
}
