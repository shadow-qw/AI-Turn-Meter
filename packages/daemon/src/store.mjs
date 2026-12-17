import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { isCodexOpenAiModel } from './adapters/codex.mjs';
import { getFeedMeta as getFeedPricingMeta } from './pricing-feed.mjs';
import { normalizeFsPath } from './auth.mjs';
import { formatCacheRate, formatInlineSummary, formatTps, normalizeTurn, TOOL_LABELS } from './format.mjs';
import { computeTurnModelBreakdown, defaultCustomPricingPath, estimateTurnCost, loadCustomPricing, PRICING_DATA_VERSION, PRICING_SCHEMA_REV, sanitizeUsageBuckets } from './pricing.mjs';
import { buildReceiptPunchlines, parseLocalDateRange } from './receipt.mjs';

function currentTzSig() {
  let tz = '';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {}
  return `${process.env.TZ || ''}|${tz}|${new Date(2025, 0, 1).getTimezoneOffset()}|${new Date(2025, 6, 1).getTimezoneOffset()}`;
}

function buildEnabledToolsKey(enabledTools) {
  if (!enabledTools || typeof enabledTools !== 'object') return '';
  return Object.entries(enabledTools)
    .filter(([, enabled]) => enabled === false)
    .map(([k]) => k)
    .sort()
    .join(',');
}

function getBoundedCache(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function setBoundedCache(map, key, val, maxSize = 16) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, val);
}

function startOfLocalDayMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toZhMonthDay(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function formatZhRange(startMs, endMs) {
  const fmt = (ms) => {
    const d = new Date(ms);
    const m = d.getMonth() + 1;
    const day = d.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${m}月${day}日 ${hh}:${mm}`;
  };
  return `${fmt(startMs)} – ${fmt(endMs)}`;
}

const CARD_WINDOW_TITLES = ['当前窗口', '上一窗口', '2 个窗口前', '3 个窗口前'];
const CARD_TOOL_KEYS = [
  'codex',
  'claude',
  'cursor',
  'antigravity',
  'codebuddy',
  'devin',
  'opencode',
  'gemini-cli',
  'cline',
];
const UNBOUND_WORKSPACE_LABEL = '未关联工作区';
const ACTIVE_SESSION_WINDOW_MS = 90_000;
const RECENT_SESSIONS_CACHE_TTL_MS = 600_000;
const RECENT_TURNS_CACHE_MAX_ENTRIES = 32;
const RECENT_TURNS_CACHE_MAX_ROWS = 200;
const TURNS_BY_UID_CACHE_MAX_ENTRIES = 16;
const TURNS_BY_UID_CACHE_MAX_ROWS = 500;

/**
 * Revision of what the session-file adapters extract per turn. Bump it whenever a parser starts
 * producing data that historical files must be re-parsed for (e.g. usage buckets); every file
 * ingested under an older revision is then re-parsed once on the next scan.
 */
export const INGEST_PARSER_REV = 5;

function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

function workspaceBasename(workspacePath) {
  const normalized = normalizeWorkspacePath(workspacePath);
  if (!normalized) return null;
  return normalized.split('/').filter(Boolean).pop() || normalized;
}

function truncateSessionTitle(raw, maxLen = 60) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function shortSessionId(sessionId) {
  const s = String(sessionId || '').trim();
  if (!s) return 'session';
  return s.length > 12 ? s.slice(0, 8) : s;
}

function bucketsHaveNamedModel(buckets) {
  return (
    Array.isArray(buckets) &&
    buckets.some((b) => typeof b?.m === 'string' && b.m.trim() && b.m.trim().toLowerCase() !== 'unknown')
  );
}

// Cursor Grok Bot automation traffic (grok-bot-default/cua/automation) is machine-generated
// background churn rather than user-initiated usage; statistics exclude it while raw history
// and search keep the full record.
function isStatsExcludedModel(model) {
  return typeof model === 'string' && model.toLowerCase().startsWith('grok-bot');
}

const STATS_MODEL_SQL = "(model IS NULL OR model NOT LIKE 'grok-bot%')";

function createUsageAccumulator() {
  return {
    turnCount: 0,
    callCount: 0,
    totalInputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    tpsOutputSum: 0,
    tpsDurationSecSum: 0,
    estimatedCostUsd: 0,
    cacheSavingsUsd: 0,
    pricedTurnCount: 0,
    unpricedTurnCount: 0,
  };
}

function resolveTimedOutputTokens(row, out) {
  const raw = row?.timed_output_tokens;
  if (raw === null || raw === undefined || raw === '') return out;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.min(out, num) : out;
}

function addTurnToAccumulator(acc, row, customRates) {
  const totalIn = Number(row.total_input_tokens) || 0;
  const uncachedIn = Number(row.uncached_input_tokens) || 0;
  const cacheRead = Number(row.cache_read_tokens) || 0;
  const cacheWrite = Number(row.cache_write_tokens) || 0;
  const out = Number(row.output_tokens) || 0;
  const thinking = Number(row.thinking_tokens) || 0;
  const calls = Math.max(1, Number(row.call_count) || 1);
  const tps = typeof row.tps === 'number' && Number.isFinite(row.tps) && row.tps > 0 ? row.tps : null;
  const timedOut = resolveTimedOutputTokens(row, out);

  acc.turnCount += 1;
  acc.callCount += calls;
  acc.totalInputTokens += totalIn;
  acc.uncachedInputTokens += uncachedIn;
  acc.cacheReadTokens += cacheRead;
  acc.cacheWriteTokens += cacheWrite;
  acc.outputTokens += out;
  acc.thinkingTokens += thinking;
  if (tps !== null && timedOut > 0) {
    acc.tpsOutputSum += timedOut;
    acc.tpsDurationSecSum += timedOut / tps;
  }

  const cost = estimateTurnCost(
    {
      host: row.host,
      model: row.model,
      completedAtMs: row.completed_at_ms,
      totalInputTokens: totalIn,
      uncachedInputTokens: uncachedIn,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: out,
      callCount: calls,
      explicitCostUsd: row.explicit_cost_usd,
      usageBuckets: sanitizeUsageBuckets(row.usage_buckets_json),
      serviceTier: row.service_tier ?? null,
    },
    customRates
  );
  if (cost.priced && cost.costUsd !== null) {
    acc.pricedTurnCount += 1;
    acc.estimatedCostUsd += cost.costUsd;
    acc.cacheSavingsUsd += cost.savingsUsd || 0;
    // Keep the known part of a partially priced turn, but surface it in "N 次请求没有价格".
    if (cost.partial) acc.unpricedTurnCount += 1;
  } else {
    acc.unpricedTurnCount += 1;
  }
}

function addCachedRowToAccumulator(acc, row) {
  const totalIn = Number(row.total_input_tokens) || 0;
  const uncachedIn = Number(row.uncached_input_tokens) || 0;
  const cacheRead = Number(row.cache_read_tokens) || 0;
  const cacheWrite = Number(row.cache_write_tokens) || 0;
  const out = Number(row.output_tokens) || 0;
  const thinking = Number(row.thinking_tokens) || 0;
  const calls = Math.max(1, Number(row.call_count) || 1);
  const tps = typeof row.tps === 'number' && Number.isFinite(row.tps) && row.tps > 0 ? row.tps : null;
  const timedOut = resolveTimedOutputTokens(row, out);

  acc.turnCount += 1;
  acc.callCount += calls;
  acc.totalInputTokens += totalIn;
  acc.uncachedInputTokens += uncachedIn;
  acc.cacheReadTokens += cacheRead;
  acc.cacheWriteTokens += cacheWrite;
  acc.outputTokens += out;
  acc.thinkingTokens += thinking;
  if (tps !== null && timedOut > 0) {
    acc.tpsOutputSum += timedOut;
    acc.tpsDurationSecSum += timedOut / tps;
  }

  if (Number(row.cached_cost_priced) === 1) {
    acc.pricedTurnCount += 1;
    acc.estimatedCostUsd += Number(row.cached_cost_usd) || 0;
    acc.cacheSavingsUsd += Number(row.cached_savings_usd) || 0;
    if (Number(row.cached_cost_partial) === 1) acc.unpricedTurnCount += 1;
  } else {
    acc.unpricedTurnCount += 1;
  }
}

function addRollupToAccumulator(acc, r) {
  acc.turnCount += Number(r.turn_count) || 0;
  acc.callCount += Number(r.call_count) || 0;
  acc.totalInputTokens += Number(r.total_input_tokens) || 0;
  acc.uncachedInputTokens += Number(r.uncached_input_tokens) || 0;
  acc.cacheReadTokens += Number(r.cache_read_tokens) || 0;
  acc.cacheWriteTokens += Number(r.cache_write_tokens) || 0;
  acc.outputTokens += Number(r.output_tokens) || 0;
  acc.thinkingTokens += Number(r.thinking_tokens) || 0;
  acc.tpsOutputSum += Math.max(0, Number(r.tps_output_sum) || 0);
  acc.tpsDurationSecSum += Math.max(0, Number(r.tps_duration_sec_sum) || 0);
  acc.estimatedCostUsd += Math.max(0, Number(r.cost_usd_sum) || 0);
  acc.cacheSavingsUsd += Math.max(0, Number(r.savings_usd_sum) || 0);
  acc.pricedTurnCount += Number(r.priced_turn_count) || 0;
  acc.unpricedTurnCount += Number(r.unpriced_turn_count) || 0;
}

function computeCachedCostFields(turnObj, customRates) {
  const cost = estimateTurnCost(turnObj, customRates);
  if (cost.priced && cost.costUsd !== null) {
    return {
      costUsd: cost.costUsd,
      savingsUsd: cost.savingsUsd || 0,
      priced: 1,
      partial: cost.partial ? 1 : 0,
    };
  }
  return { costUsd: 0, savingsUsd: 0, priced: 0, partial: 0 };
}

function finalizeAccumulator(acc) {
  const totalTokens = acc.totalInputTokens + acc.outputTokens;
  const cacheRatePct =
    acc.totalInputTokens > 0
      ? Number(Math.min(100, Math.max(0, (acc.cacheReadTokens / acc.totalInputTokens) * 100)).toFixed(1))
      : null;
  const avgTps =
    acc.tpsOutputSum > 0 && acc.tpsDurationSecSum > 0
      ? Number((acc.tpsOutputSum / acc.tpsDurationSecSum).toFixed(1))
      : null;
  const estimatedCostUsd =
    acc.turnCount === 0
      ? 0
      : acc.pricedTurnCount > 0
        ? Number(acc.estimatedCostUsd.toFixed(4))
        : null;
  const cacheSavingsUsd =
    acc.turnCount === 0
      ? 0
      : acc.pricedTurnCount > 0
        ? Number(acc.cacheSavingsUsd.toFixed(4))
        : null;

  return {
    turnCount: Math.round(acc.turnCount),
    callCount: Math.round(acc.callCount),
    totalInputTokens: Math.round(acc.totalInputTokens),
    uncachedInputTokens: Math.round(acc.uncachedInputTokens),
    cacheReadTokens: Math.round(acc.cacheReadTokens),
    cacheWriteTokens: Math.round(acc.cacheWriteTokens),
    outputTokens: Math.round(acc.outputTokens),
    thinkingTokens: Math.round(acc.thinkingTokens),
    totalTokens: Math.round(totalTokens),
    cacheRatePct,
    avgTps,
    estimatedCostUsd,
    cacheSavingsUsd,
    pricedTurnCount: Math.round(acc.pricedTurnCount),
    unpricedTurnCount: Math.round(acc.unpricedTurnCount),
  };
}

export function defaultDbPath() {
  const envPath = normalizeFsPath(process.env.AI_TURN_METER_DB);
  return (
    envPath ||
    join(homedir(), '.local', 'share', 'ai-turn-meter', 'meter.db')
  );
}

/**
 * SQLite-backed store for normalized per-turn metrics and per-session cumulative totals.
 */
export class TurnStore {
  /**
   * @param {string} [dbPath]
   * @param {{ customPricingPath?: string | null, allowIngestReset?: boolean }} [opts]
   */
  constructor(dbPath = defaultDbPath(), { customPricingPath, allowIngestReset = true } = {}) {
    dbPath = typeof dbPath === 'string' && dbPath !== ':memory:' ? normalizeFsPath(dbPath) : dbPath;
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.customPricingPath =
      customPricingPath !== undefined ? customPricingPath : dbPath === ':memory:' ? null : defaultCustomPricingPath();
    this._sqlitePerf = {
      operations: Object.create(null),
      slowOperationCount: 0,
      maxDurationMs: 0,
      lastOperation: null,
    };
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      try { chmodSync(dirname(dbPath), 0o700); } catch {}
      try { chmodSync(dbPath, 0o600); } catch {}
      for (const suffix of ['-wal', '-shm']) {
        try { chmodSync(`${dbPath}${suffix}`, 0o600); } catch {}
      }
      // Legacy migration backups (meter.db.pre-*.bak) hold the same turn data.
      try {
        for (const entry of readdirSync(dirname(dbPath))) {
          if (entry.startsWith('meter.db') && (entry.endsWith('.bak') || entry.includes('.pre-'))) {
            try { chmodSync(join(dirname(dbPath), entry), 0o600); } catch {}
          }
        }
      } catch {}
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA cache_size = -32000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turns (
        turn_uid TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        host TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        model TEXT NOT NULL,
        workspace_path TEXT,
        workspace_hash TEXT,
        started_at_ms INTEGER,
        completed_at_ms INTEGER NOT NULL,
        call_count INTEGER NOT NULL,
        total_input_tokens INTEGER NOT NULL,
        uncached_input_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        timed_output_tokens INTEGER,
        thinking_tokens INTEGER,
        cache_rate_pct REAL,
        duration_ms INTEGER,
        model_active_ms INTEGER,
        ttft_ms INTEGER,
        tps REAL,
        tps_method TEXT NOT NULL,
        reply_preview TEXT,
        explicit_cost_usd REAL,
        usage_buckets_json TEXT,
        service_tier TEXT,
        cached_cost_usd REAL NOT NULL DEFAULT 0,
        cached_savings_usd REAL NOT NULL DEFAULT 0,
        cached_cost_priced INTEGER NOT NULL DEFAULT 0,
        cached_cost_partial INTEGER NOT NULL DEFAULT 0,
        cached_pricing_sig TEXT NOT NULL DEFAULT '',
        local_day TEXT NOT NULL DEFAULT '',
        account_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_turns_completed ON turns(completed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_tool_completed ON turns(tool, completed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_tool_host_completed ON turns(tool, host, completed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(tool, session_id);
      CREATE INDEX IF NOT EXISTS idx_turns_tool_session_completed ON turns(tool, session_id, completed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_workspace ON turns(workspace_path, completed_at_ms DESC);

      CREATE TABLE IF NOT EXISTS ingested_files (
        file_path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER
      );

      -- Successor of ingested_files. Older daemons keep writing ingested_files without knowing
      -- parser revisions (and would mark files "done" after parsing them without usage buckets),
      -- so this version tracks its own state in a table they never touch.
      CREATE TABLE IF NOT EXISTS ingest_state (
        file_path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER,
        parser_rev INTEGER NOT NULL
      );

      -- Which session file first contained each API call (message.id|requestId). Resumed or
      -- forked Claude Code sessions copy earlier calls into a new file; only the owner counts them.
      CREATE TABLE IF NOT EXISTS call_owner (
        call_key TEXT PRIMARY KEY,
        file_path TEXT NOT NULL
      );

      -- Which session file produced each turn, so re-parsing a file replaces exactly the turns it
      -- produced before (including ones a newer parser no longer emits) and nothing else.
      CREATE TABLE IF NOT EXISTS turn_source (
        turn_uid TEXT PRIMARY KEY,
        file_path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turn_source_file ON turn_source(file_path);

      CREATE TABLE IF NOT EXISTS codex_lineage (
        session_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      );

      -- Codex records one ownership key per token event (tens of thousands of rows), so it keeps them
      -- apart from call_owner and stores a small file id instead of repeating the full path per row.
      CREATE TABLE IF NOT EXISTS ingest_file (
        id INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS codex_call_owner (
        call_key TEXT PRIMARY KEY,
        file_id INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS sync_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fingerprint_runs (
        id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL,
        target_type TEXT NOT NULL,
        target_name TEXT NOT NULL,
        tool TEXT,
        requested_model TEXT,
        response_model TEXT,
        mode TEXT NOT NULL,
        verdict TEXT NOT NULL,
        score INTEGER,
        js_distance REAL,
        summary TEXT,
        details_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_fp_runs_created ON fingerprint_runs(created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS quota_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool TEXT NOT NULL,
        account_key TEXT NOT NULL DEFAULT '',
        window_id TEXT NOT NULL,
        window_title TEXT NOT NULL DEFAULT '',
        window_kind TEXT,
        remaining_pct REAL NOT NULL,
        pace_pct REAL,
        window_seconds INTEGER,
        reset_at_ms INTEGER,
        captured_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_quota_snap_lookup
        ON quota_snapshots(tool, account_key, window_id, captured_at_ms DESC);

      CREATE TABLE IF NOT EXISTS account_quotas (
        tool TEXT NOT NULL,
        account_key TEXT NOT NULL,
        account_email TEXT,
        label TEXT,
        plan_title TEXT,
        snapshot_json TEXT NOT NULL,
        last_seen_at_ms INTEGER NOT NULL,
        PRIMARY KEY (tool, account_key)
      );
    `);

    this.db.exec('DROP TABLE IF EXISTS fingerprint_baselines;');

    const verRow = this.db.prepare('PRAGMA user_version').get();
    const schemaVer = Number(verRow?.user_version || 0);
    if (schemaVer < 1) {
      try {
        this.db.exec('ALTER TABLE turns ADD COLUMN reply_preview TEXT;');
      } catch {
        // Column already exists on initialized databases
      }
      try {
        this.db.exec('ALTER TABLE turns ADD COLUMN explicit_cost_usd REAL;');
      } catch {
        // Column already exists on initialized databases
      }
      this.db.exec('PRAGMA user_version = 1;');
    }

    if (schemaVer < 2) {
      const staleSessions = this.db
        .prepare(
          `SELECT DISTINCT session_id FROM turns
           WHERE tool = 'antigravity'
             AND (model = 'unknown' OR (tps IS NOT NULL AND tps_method = 'unavailable'))`
        )
        .all();
      if (staleSessions.length > 0) {
        const delIngested = this.db.prepare(`DELETE FROM ingested_files WHERE file_path LIKE ?`);
        const delIngestState = this.db.prepare(`DELETE FROM ingest_state WHERE file_path LIKE ?`);
        for (const row of staleSessions) {
          if (typeof row.session_id === 'string' && row.session_id.trim()) {
            const pattern = `%/${row.session_id}/.system_generated/logs/transcript.jsonl`;
            delIngested.run(pattern);
            delIngestState.run(pattern);
          }
        }
      }
      this.db.exec('PRAGMA user_version = 2;');
    }

    if (schemaVer < 3) {
      // Clear ingested_files so previously skipped open turns (Antigravity subagents, Codex, CodeBuddy CLI)
      // and historical CodeBuddy IDE fallback timestamps are re-scanned with current parsers.
      this.db.exec('DELETE FROM ingested_files;');
      this.db.exec('DELETE FROM ingest_state;');

      // Remove stale mid-turn cursor-cloud partial snapshots that overlap completed local cursor-ide turns.
      const overlapCloudRows = this.db
        .prepare(
          `SELECT c.turn_uid, c.session_id, c.completed_at_ms, c.total_input_tokens, c.output_tokens
           FROM turns c
           WHERE c.tool = 'cursor' AND c.host = 'cursor-cloud'
             AND EXISTS (
               SELECT 1 FROM turns h
               WHERE h.tool = 'cursor' AND h.host != 'cursor-cloud' AND h.session_id = c.session_id
             )`
        )
        .all();
      if (overlapCloudRows.length > 0) {
        const hooksBySessionStmt = this.db.prepare(
          `SELECT started_at_ms, completed_at_ms, total_input_tokens, output_tokens
           FROM turns
           WHERE tool = 'cursor' AND host != 'cursor-cloud' AND session_id = ?`
        );
        const delCloudStmt = this.db.prepare(`DELETE FROM turns WHERE turn_uid = ?`);
        for (const cr of overlapCloudRows) {
          const hooks = hooksBySessionStmt.all(cr.session_id);
          const crMs = Number(cr.completed_at_ms) || 0;
          const crIn = Number(cr.total_input_tokens) || 0;
          const crOut = Number(cr.output_tokens) || 0;
          const isDup = hooks.some((h) => {
            const hStart = Number(h.started_at_ms) || 0;
            const hEnd = Number(h.completed_at_ms) || 0;
            const hIn = Number(h.total_input_tokens) || 0;
            const hOut = Number(h.output_tokens) || 0;
            const closeInTime = Math.abs(hEnd - crMs) <= 6 * 3600_000;
            const inputMatch = closeInTime && crIn > 0 && crIn === hIn;
            const outputMatch = Math.abs(hEnd - crMs) <= 20_000 && crOut > 0 && crOut === hOut;
            const midTurnWindowMatch =
              hStart > 0 && crMs >= hStart - 60_000 && crMs <= hEnd + 20_000 && crIn <= hIn;
            return inputMatch || outputMatch || midTurnWindowMatch;
          });
          if (isDup) {
            delCloudStmt.run(cr.turn_uid);
          }
        }
      }
      this.db.exec('PRAGMA user_version = 3;');
    }

    if (schemaVer < 4) {
      try {
        this.db.exec('ALTER TABLE turns ADD COLUMN usage_buckets_json TEXT;');
      } catch {
        // Column already exists on initialized databases
      }
      // Clear ingested_files so historical Codex, Claude Code, Antigravity, and CodeBuddy CLI
      // sessions are re-scanned once to populate per-call usage_buckets_json.
      this.db.exec('DELETE FROM ingested_files;');
      this.db.exec('DELETE FROM ingest_state;');
      this.db.exec('PRAGMA user_version = 4;');
    }

    const turnCols = new Set(this.db.prepare('PRAGMA table_info(turns)').all().map((c) => c.name));
    const rollupColumns = [
      ['cached_cost_usd', 'ALTER TABLE turns ADD COLUMN cached_cost_usd REAL NOT NULL DEFAULT 0;'],
      ['cached_savings_usd', 'ALTER TABLE turns ADD COLUMN cached_savings_usd REAL NOT NULL DEFAULT 0;'],
      ['cached_cost_priced', 'ALTER TABLE turns ADD COLUMN cached_cost_priced INTEGER NOT NULL DEFAULT 0;'],
      ['cached_cost_partial', 'ALTER TABLE turns ADD COLUMN cached_cost_partial INTEGER NOT NULL DEFAULT 0;'],
      ['cached_pricing_sig', "ALTER TABLE turns ADD COLUMN cached_pricing_sig TEXT NOT NULL DEFAULT '';"],
      ['local_day', "ALTER TABLE turns ADD COLUMN local_day TEXT NOT NULL DEFAULT '';"],
      ['service_tier', 'ALTER TABLE turns ADD COLUMN service_tier TEXT;'],
      ['timed_output_tokens', 'ALTER TABLE turns ADD COLUMN timed_output_tokens INTEGER;'],
      ['account_id', 'ALTER TABLE turns ADD COLUMN account_id TEXT;'],
    ];
    for (const [colName, sql] of rollupColumns) {
      if (!turnCols.has(colName)) {
        try {
          this.db.exec(sql);
        } catch {
          // Column already exists on initialized databases
        }
      }
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_turns_tool_account
        ON turns(tool, account_id, completed_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_tool_host_excl_cloud_completed
        ON turns(tool, completed_at_ms DESC)
        WHERE host != 'cursor-cloud';
      CREATE INDEX IF NOT EXISTS idx_turns_tool_workspace_completed
        ON turns(tool, workspace_path, completed_at_ms DESC)
        WHERE host != 'cursor-cloud' AND workspace_path IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turns_tool_wshash_completed
        ON turns(tool, workspace_hash, completed_at_ms DESC)
        WHERE host != 'cursor-cloud' AND workspace_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turns_unmaterialized
        ON turns(turn_uid)
        WHERE local_day = '';

      CREATE TABLE IF NOT EXISTS daily_rollup (
        local_day TEXT NOT NULL,
        tool TEXT NOT NULL,
        model TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0,
        call_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0,
        uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        tps_output_sum REAL NOT NULL DEFAULT 0,
        tps_duration_sec_sum REAL NOT NULL DEFAULT 0,
        cost_usd_sum REAL NOT NULL DEFAULT 0,
        savings_usd_sum REAL NOT NULL DEFAULT 0,
        priced_turn_count INTEGER NOT NULL DEFAULT 0,
        unpriced_turn_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (local_day, tool, model, workspace_path)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_daily_rollup_tool_day
        ON daily_rollup(tool, local_day);

      DROP TRIGGER IF EXISTS tr_turns_rollup_ai;
      CREATE TRIGGER tr_turns_rollup_ai
      AFTER INSERT ON turns
      WHEN NEW.local_day != ''
      BEGIN
        INSERT INTO daily_rollup (
          local_day, tool, model, workspace_path,
          turn_count, call_count, total_input_tokens, uncached_input_tokens,
          cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
          tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
          priced_turn_count, unpriced_turn_count
        ) VALUES (
          NEW.local_day,
          NEW.tool,
          COALESCE(NULLIF(TRIM(NEW.model), ''), 'unknown'),
          COALESCE(TRIM(NEW.workspace_path), ''),
          1,
          MAX(1, COALESCE(NEW.call_count, 1)),
          COALESCE(NEW.total_input_tokens, 0),
          COALESCE(NEW.uncached_input_tokens, 0),
          COALESCE(NEW.cache_read_tokens, 0),
          COALESCE(NEW.cache_write_tokens, 0),
          COALESCE(NEW.output_tokens, 0),
          COALESCE(NEW.thinking_tokens, 0),
          CASE WHEN NEW.tps IS NOT NULL AND NEW.tps > 0 AND COALESCE(NEW.timed_output_tokens, NEW.output_tokens) > 0 THEN CAST(COALESCE(NEW.timed_output_tokens, NEW.output_tokens) AS REAL) ELSE 0.0 END,
          CASE WHEN NEW.tps IS NOT NULL AND NEW.tps > 0 AND COALESCE(NEW.timed_output_tokens, NEW.output_tokens) > 0 THEN CAST(COALESCE(NEW.timed_output_tokens, NEW.output_tokens) AS REAL) / NEW.tps ELSE 0.0 END,
          CASE WHEN NEW.cached_cost_priced = 1 THEN COALESCE(NEW.cached_cost_usd, 0.0) ELSE 0.0 END,
          CASE WHEN NEW.cached_cost_priced = 1 THEN COALESCE(NEW.cached_savings_usd, 0.0) ELSE 0.0 END,
          CASE WHEN NEW.cached_cost_priced = 1 THEN 1 ELSE 0 END,
          CASE WHEN NEW.cached_cost_priced = 0 OR NEW.cached_cost_partial = 1 THEN 1 ELSE 0 END
        )
        ON CONFLICT(local_day, tool, model, workspace_path) DO UPDATE SET
          turn_count = daily_rollup.turn_count + excluded.turn_count,
          call_count = daily_rollup.call_count + excluded.call_count,
          total_input_tokens = daily_rollup.total_input_tokens + excluded.total_input_tokens,
          uncached_input_tokens = daily_rollup.uncached_input_tokens + excluded.uncached_input_tokens,
          cache_read_tokens = daily_rollup.cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = daily_rollup.cache_write_tokens + excluded.cache_write_tokens,
          output_tokens = daily_rollup.output_tokens + excluded.output_tokens,
          thinking_tokens = daily_rollup.thinking_tokens + excluded.thinking_tokens,
          tps_output_sum = daily_rollup.tps_output_sum + excluded.tps_output_sum,
          tps_duration_sec_sum = daily_rollup.tps_duration_sec_sum + excluded.tps_duration_sec_sum,
          cost_usd_sum = daily_rollup.cost_usd_sum + excluded.cost_usd_sum,
          savings_usd_sum = daily_rollup.savings_usd_sum + excluded.savings_usd_sum,
          priced_turn_count = daily_rollup.priced_turn_count + excluded.priced_turn_count,
          unpriced_turn_count = daily_rollup.unpriced_turn_count + excluded.unpriced_turn_count;
      END;

      DROP TRIGGER IF EXISTS tr_turns_rollup_ad;
      CREATE TRIGGER tr_turns_rollup_ad
      AFTER DELETE ON turns
      WHEN OLD.local_day != ''
      BEGIN
        UPDATE daily_rollup SET
          turn_count = turn_count - 1,
          call_count = call_count - MAX(1, COALESCE(OLD.call_count, 1)),
          total_input_tokens = total_input_tokens - COALESCE(OLD.total_input_tokens, 0),
          uncached_input_tokens = uncached_input_tokens - COALESCE(OLD.uncached_input_tokens, 0),
          cache_read_tokens = cache_read_tokens - COALESCE(OLD.cache_read_tokens, 0),
          cache_write_tokens = cache_write_tokens - COALESCE(OLD.cache_write_tokens, 0),
          output_tokens = output_tokens - COALESCE(OLD.output_tokens, 0),
          thinking_tokens = thinking_tokens - COALESCE(OLD.thinking_tokens, 0),
          tps_output_sum = tps_output_sum - (CASE WHEN OLD.tps IS NOT NULL AND OLD.tps > 0 AND COALESCE(OLD.timed_output_tokens, OLD.output_tokens) > 0 THEN CAST(COALESCE(OLD.timed_output_tokens, OLD.output_tokens) AS REAL) ELSE 0.0 END),
          tps_duration_sec_sum = tps_duration_sec_sum - (CASE WHEN OLD.tps IS NOT NULL AND OLD.tps > 0 AND COALESCE(OLD.timed_output_tokens, OLD.output_tokens) > 0 THEN CAST(COALESCE(OLD.timed_output_tokens, OLD.output_tokens) AS REAL) / OLD.tps ELSE 0.0 END),
          cost_usd_sum = cost_usd_sum - (CASE WHEN OLD.cached_cost_priced = 1 THEN COALESCE(OLD.cached_cost_usd, 0.0) ELSE 0.0 END),
          savings_usd_sum = savings_usd_sum - (CASE WHEN OLD.cached_cost_priced = 1 THEN COALESCE(OLD.cached_savings_usd, 0.0) ELSE 0.0 END),
          priced_turn_count = priced_turn_count - (CASE WHEN OLD.cached_cost_priced = 1 THEN 1 ELSE 0 END),
          unpriced_turn_count = unpriced_turn_count - (CASE WHEN OLD.cached_cost_priced = 0 OR OLD.cached_cost_partial = 1 THEN 1 ELSE 0 END)
        WHERE local_day = OLD.local_day
          AND tool = OLD.tool
          AND model = COALESCE(NULLIF(TRIM(OLD.model), ''), 'unknown')
          AND workspace_path = COALESCE(TRIM(OLD.workspace_path), '');
        DELETE FROM daily_rollup
        WHERE local_day = OLD.local_day
          AND tool = OLD.tool
          AND model = COALESCE(NULLIF(TRIM(OLD.model), ''), 'unknown')
          AND workspace_path = COALESCE(TRIM(OLD.workspace_path), '')
          AND turn_count <= 0;
      END;

      DROP TRIGGER IF EXISTS tr_turns_rollup_au_old;
      DROP TRIGGER IF EXISTS tr_turns_rollup_au_new;
      DROP TRIGGER IF EXISTS tr_turns_rollup_au;

      CREATE TRIGGER tr_turns_rollup_au
      AFTER UPDATE OF
        tool, model, workspace_path, call_count, total_input_tokens, uncached_input_tokens,
        cache_read_tokens, cache_write_tokens, output_tokens, timed_output_tokens, thinking_tokens, tps,
        cached_cost_usd, cached_savings_usd, cached_cost_priced, cached_cost_partial, local_day
      ON turns
      BEGIN
        UPDATE daily_rollup SET
          turn_count = turn_count - 1,
          call_count = call_count - MAX(1, COALESCE(OLD.call_count, 1)),
          total_input_tokens = total_input_tokens - COALESCE(OLD.total_input_tokens, 0),
          uncached_input_tokens = uncached_input_tokens - COALESCE(OLD.uncached_input_tokens, 0),
          cache_read_tokens = cache_read_tokens - COALESCE(OLD.cache_read_tokens, 0),
          cache_write_tokens = cache_write_tokens - COALESCE(OLD.cache_write_tokens, 0),
          output_tokens = output_tokens - COALESCE(OLD.output_tokens, 0),
          thinking_tokens = thinking_tokens - COALESCE(OLD.thinking_tokens, 0),
          tps_output_sum = tps_output_sum - (CASE WHEN OLD.tps IS NOT NULL AND OLD.tps > 0 AND COALESCE(OLD.timed_output_tokens, OLD.output_tokens) > 0 THEN CAST(COALESCE(OLD.timed_output_tokens, OLD.output_tokens) AS REAL) ELSE 0.0 END),
          tps_duration_sec_sum = tps_duration_sec_sum - (CASE WHEN OLD.tps IS NOT NULL AND OLD.tps > 0 AND COALESCE(OLD.timed_output_tokens, OLD.output_tokens) > 0 THEN CAST(COALESCE(OLD.timed_output_tokens, OLD.output_tokens) AS REAL) / OLD.tps ELSE 0.0 END),
          cost_usd_sum = cost_usd_sum - (CASE WHEN OLD.cached_cost_priced = 1 THEN COALESCE(OLD.cached_cost_usd, 0.0) ELSE 0.0 END),
          savings_usd_sum = savings_usd_sum - (CASE WHEN OLD.cached_cost_priced = 1 THEN COALESCE(OLD.cached_savings_usd, 0.0) ELSE 0.0 END),
          priced_turn_count = priced_turn_count - (CASE WHEN OLD.cached_cost_priced = 1 THEN 1 ELSE 0 END),
          unpriced_turn_count = unpriced_turn_count - (CASE WHEN OLD.cached_cost_priced = 0 OR OLD.cached_cost_partial = 1 THEN 1 ELSE 0 END)
        WHERE OLD.local_day != ''
          AND local_day = OLD.local_day
          AND tool = OLD.tool
          AND model = COALESCE(NULLIF(TRIM(OLD.model), ''), 'unknown')
          AND workspace_path = COALESCE(TRIM(OLD.workspace_path), '');
        DELETE FROM daily_rollup
        WHERE OLD.local_day != ''
          AND local_day = OLD.local_day
          AND tool = OLD.tool
          AND model = COALESCE(NULLIF(TRIM(OLD.model), ''), 'unknown')
          AND workspace_path = COALESCE(TRIM(OLD.workspace_path), '')
          AND turn_count <= 0;
        INSERT INTO daily_rollup (
          local_day, tool, model, workspace_path,
          turn_count, call_count, total_input_tokens, uncached_input_tokens,
          cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
          tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
          priced_turn_count, unpriced_turn_count
        )
        SELECT
          NEW.local_day,
          NEW.tool,
          COALESCE(NULLIF(TRIM(NEW.model), ''), 'unknown'),
          COALESCE(TRIM(NEW.workspace_path), ''),
          1,
          MAX(1, COALESCE(NEW.call_count, 1)),
          COALESCE(NEW.total_input_tokens, 0),
          COALESCE(NEW.uncached_input_tokens, 0),
          COALESCE(NEW.cache_read_tokens, 0),
          COALESCE(NEW.cache_write_tokens, 0),
          COALESCE(NEW.output_tokens, 0),
          COALESCE(NEW.thinking_tokens, 0),
          CASE WHEN NEW.tps IS NOT NULL AND NEW.tps > 0 AND COALESCE(NEW.timed_output_tokens, NEW.output_tokens) > 0 THEN CAST(COALESCE(NEW.timed_output_tokens, NEW.output_tokens) AS REAL) ELSE 0.0 END,
          CASE WHEN NEW.tps IS NOT NULL AND NEW.tps > 0 AND COALESCE(NEW.timed_output_tokens, NEW.output_tokens) > 0 THEN CAST(COALESCE(NEW.timed_output_tokens, NEW.output_tokens) AS REAL) / NEW.tps ELSE 0.0 END,
          CASE WHEN NEW.cached_cost_priced = 1 THEN COALESCE(NEW.cached_cost_usd, 0.0) ELSE 0.0 END,
          CASE WHEN NEW.cached_cost_priced = 1 THEN COALESCE(NEW.cached_savings_usd, 0.0) ELSE 0.0 END,
          CASE WHEN NEW.cached_cost_priced = 1 THEN 1 ELSE 0 END,
          CASE WHEN NEW.cached_cost_priced = 0 OR NEW.cached_cost_partial = 1 THEN 1 ELSE 0 END
        FROM (SELECT 1)
        WHERE NEW.local_day != ''
        ON CONFLICT(local_day, tool, model, workspace_path) DO UPDATE SET
          turn_count = daily_rollup.turn_count + excluded.turn_count,
          call_count = daily_rollup.call_count + excluded.call_count,
          total_input_tokens = daily_rollup.total_input_tokens + excluded.total_input_tokens,
          uncached_input_tokens = daily_rollup.uncached_input_tokens + excluded.uncached_input_tokens,
          cache_read_tokens = daily_rollup.cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = daily_rollup.cache_write_tokens + excluded.cache_write_tokens,
          output_tokens = daily_rollup.output_tokens + excluded.output_tokens,
          thinking_tokens = daily_rollup.thinking_tokens + excluded.thinking_tokens,
          tps_output_sum = daily_rollup.tps_output_sum + excluded.tps_output_sum,
          tps_duration_sec_sum = daily_rollup.tps_duration_sec_sum + excluded.tps_duration_sec_sum,
          cost_usd_sum = daily_rollup.cost_usd_sum + excluded.cost_usd_sum,
          savings_usd_sum = daily_rollup.savings_usd_sum + excluded.savings_usd_sum,
          priced_turn_count = daily_rollup.priced_turn_count + excluded.priced_turn_count,
          unpriced_turn_count = daily_rollup.unpriced_turn_count + excluded.unpriced_turn_count;
      END;
    `);

    // Purge any legacy third-party gateway proxy turns (e.g. workbuddy/claude-opus-5.5) recorded under Codex.
    const codexModels = this.db.prepare(`SELECT DISTINCT model FROM turns WHERE tool = 'codex'`).all();
    const staleCodexModels = codexModels.map((r) => r.model).filter((m) => !isCodexOpenAiModel(m));
    if (staleCodexModels.length > 0) {
      const delStmt = this.db.prepare(`DELETE FROM turns WHERE tool = 'codex' AND model = ?`);
      for (const m of staleCodexModels) {
        delStmt.run(m);
      }
    }

    this.writeGeneration = 0;
    this._usageBaseCache = new Map();
    this._cardsCache = new Map();
    this._receiptCache = new Map();
    this._recentSessionsCache = new Map();
    this._stateCache = new Map();
    this._recentTurnsCache = new Map();
    this._turnsByUidCache = new Map();
    this._lastQuotaPruneMs = 0;

    this.upsertStmt = this.db.prepare(`
      INSERT INTO turns (
        turn_uid, tool, host, session_id, turn_id, model,
        workspace_path, workspace_hash, account_id, started_at_ms, completed_at_ms,
        call_count, total_input_tokens, uncached_input_tokens,
        cache_read_tokens, cache_write_tokens, output_tokens, timed_output_tokens,
        thinking_tokens, cache_rate_pct, duration_ms, model_active_ms,
        ttft_ms, tps, tps_method, reply_preview, explicit_cost_usd, usage_buckets_json,
        service_tier, cached_cost_usd, cached_savings_usd, cached_cost_priced, cached_cost_partial,
        cached_pricing_sig, local_day
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?
      )
      ON CONFLICT(turn_uid) DO UPDATE SET
        host = excluded.host,
        model = CASE WHEN excluded.model != 'unknown' THEN excluded.model ELSE turns.model END,
        workspace_path = COALESCE(excluded.workspace_path, turns.workspace_path),
        workspace_hash = COALESCE(excluded.workspace_hash, turns.workspace_hash),
        account_id = COALESCE(excluded.account_id, turns.account_id),
        started_at_ms = COALESCE(excluded.started_at_ms, turns.started_at_ms),
        completed_at_ms = excluded.completed_at_ms,
        call_count = excluded.call_count,
        total_input_tokens = excluded.total_input_tokens,
        uncached_input_tokens = excluded.uncached_input_tokens,
        cache_read_tokens = excluded.cache_read_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        output_tokens = excluded.output_tokens,
        timed_output_tokens = excluded.timed_output_tokens,
        thinking_tokens = COALESCE(excluded.thinking_tokens, turns.thinking_tokens),
        cache_rate_pct = excluded.cache_rate_pct,
        duration_ms = excluded.duration_ms,
        model_active_ms = CASE
          WHEN turns.tps_method = 'streaming_decode'
            AND excluded.tps_method != 'streaming_decode'
            AND turns.output_tokens = excluded.output_tokens
          THEN turns.model_active_ms
          ELSE excluded.model_active_ms
        END,
        ttft_ms = COALESCE(excluded.ttft_ms, turns.ttft_ms),
        tps = CASE
          WHEN turns.tps_method = 'streaming_decode'
            AND excluded.tps_method != 'streaming_decode'
            AND turns.output_tokens = excluded.output_tokens
          THEN turns.tps
          ELSE COALESCE(excluded.tps, turns.tps)
        END,
        tps_method = CASE
          WHEN turns.tps_method = 'streaming_decode'
            AND excluded.tps_method != 'streaming_decode'
            AND turns.output_tokens = excluded.output_tokens
          THEN turns.tps_method
          WHEN excluded.tps IS NOT NULL THEN excluded.tps_method
          ELSE turns.tps_method
        END,
        reply_preview = COALESCE(excluded.reply_preview, turns.reply_preview),
        explicit_cost_usd = COALESCE(excluded.explicit_cost_usd, turns.explicit_cost_usd),
        usage_buckets_json = COALESCE(excluded.usage_buckets_json, turns.usage_buckets_json),
        service_tier = COALESCE(excluded.service_tier, turns.service_tier),
        cached_cost_usd = excluded.cached_cost_usd,
        cached_savings_usd = excluded.cached_savings_usd,
        cached_cost_priced = excluded.cached_cost_priced,
        cached_cost_partial = excluded.cached_cost_partial,
        cached_pricing_sig = excluded.cached_pricing_sig,
        local_day = excluded.local_day
    `);

    this.cursorCloudBySessionStmt = this.db.prepare(
      `SELECT turn_uid, completed_at_ms, total_input_tokens, output_tokens, explicit_cost_usd
       FROM turns
       WHERE tool = 'cursor' AND host = 'cursor-cloud' AND session_id = ?`
    );
    this.hasUnmaterializedStmt = this.db.prepare(
      `SELECT 1 FROM turns WHERE local_day = '' LIMIT 1`
    );
    this.updateMaterializedStmt = this.db.prepare(
      `UPDATE turns SET
         cached_cost_usd = ?,
         cached_savings_usd = ?,
         cached_cost_priced = ?,
         cached_cost_partial = ?,
         cached_pricing_sig = ?,
         local_day = ?
       WHERE turn_uid = ?`
    );
    this.latestNonCloudByToolStmt = this.db.prepare(
      `SELECT * FROM turns WHERE tool = ? AND host != 'cursor-cloud' ORDER BY completed_at_ms DESC LIMIT 1`
    );
    this.latestAnyByToolStmt = this.db.prepare(
      `SELECT * FROM turns WHERE tool = ? ORDER BY completed_at_ms DESC LIMIT 1`
    );
    this.matchToolWsStmt = this.db.prepare(
      `SELECT * FROM turns WHERE tool = ? AND workspace_path = ? AND host != 'cursor-cloud' ORDER BY completed_at_ms DESC LIMIT 1`
    );
    this.matchToolHashStmt = this.db.prepare(
      `SELECT * FROM turns WHERE tool = ? AND workspace_hash = ? AND host != 'cursor-cloud' ORDER BY completed_at_ms DESC LIMIT 1`
    );
    this.matchToolStmt = this.db.prepare(
      `SELECT * FROM turns WHERE tool = ? AND host != 'cursor-cloud' ORDER BY completed_at_ms DESC LIMIT 1`
    );
    this.matchAnyWsStmt = this.db.prepare(
      `SELECT * FROM turns WHERE workspace_path = ? ORDER BY completed_at_ms DESC LIMIT 1`
    );
    this.matchAnyHashStmt = this.db.prepare(
      `SELECT * FROM turns WHERE workspace_hash = ? ORDER BY completed_at_ms DESC LIMIT 1`
    );

    this.getExistingStmt = this.db.prepare(`SELECT * FROM turns WHERE turn_uid = ?`);

    this.getIngestedStmt = this.db.prepare(
      `SELECT mtime_ms, size_bytes FROM ingest_state WHERE file_path = ? AND parser_rev = ?`
    );
    this.setIngestedStmt = this.db.prepare(`
      INSERT INTO ingest_state (file_path, mtime_ms, size_bytes, parser_rev)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        parser_rev = excluded.parser_rev
    `);
    this.getCallOwnerStmt = this.db.prepare(`SELECT file_path FROM call_owner WHERE call_key = ?`);
    this.claimCallStmt = this.db.prepare(
      `INSERT INTO call_owner (call_key, file_path) VALUES (?, ?) ON CONFLICT(call_key) DO NOTHING`
    );
    this.deleteTurnStmt = this.db.prepare(`DELETE FROM turns WHERE turn_uid = ?`);
    this.listFileTurnsStmt = this.db.prepare(`SELECT turn_uid FROM turn_source WHERE file_path = ?`);
    this.setTurnSourceStmt = this.db.prepare(`
      INSERT INTO turn_source (turn_uid, file_path) VALUES (?, ?)
      ON CONFLICT(turn_uid) DO UPDATE SET file_path = excluded.file_path
    `);
    this.deleteTurnSourceStmt = this.db.prepare(`DELETE FROM turn_source WHERE turn_uid = ?`);
    this.setCodexParentStmt = this.db.prepare(`
      INSERT INTO codex_lineage (session_id, parent_id) VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET parent_id = excluded.parent_id
    `);
    this.getCodexParentStmt = this.db.prepare(`SELECT parent_id FROM codex_lineage WHERE session_id = ?`);
    this.hasCodexTurnStmt = this.db.prepare(`SELECT 1 FROM turns WHERE tool = 'codex' AND session_id = ? LIMIT 1`);
    // Range bounds instead of LIKE so the primary-key index serves the prefix lookup.
    this.hasCodexCallOwnerPrefixStmt = this.db.prepare(
      `SELECT 1 FROM codex_call_owner WHERE call_key >= ? AND call_key < ? LIMIT 1`
    );
    this.getIngestFileIdStmt = this.db.prepare(`SELECT id FROM ingest_file WHERE path = ?`);
    this.insertIngestFileStmt = this.db.prepare(
      `INSERT INTO ingest_file (path) VALUES (?) ON CONFLICT(path) DO NOTHING`
    );
    this.getCodexCallOwnerStmt = this.db.prepare(`SELECT file_id FROM codex_call_owner WHERE call_key = ?`);
    this.claimCodexCallStmt = this.db.prepare(
      `INSERT INTO codex_call_owner (call_key, file_id) VALUES (?, ?) ON CONFLICT(call_key) DO NOTHING`
    );
    this._ingestFileIds = new Map();
    this.getMetaStmt = this.db.prepare(`SELECT value FROM sync_meta WHERE key = ?`);
    this.setMetaStmt = this.db.prepare(`
      INSERT INTO sync_meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    this._materializedPricingSig = this.getMeta('rollup_pricing_sig') || null;
    this._materializedTzSig = this.getMeta('rollup_tz_sig') || null;
    if (!this._materializedPricingSig && !this.db.prepare('SELECT 1 FROM turns LIMIT 1').get()) {
      const pSig = `${PRICING_SCHEMA_REV}:${this.getPricingVersionTag()}`;
      const tzSig = currentTzSig();
      this.setMeta('rollup_pricing_sig', pSig);
      this.setMeta('rollup_tz_sig', tzSig);
      this._materializedPricingSig = pSig;
      this._materializedTzSig = tzSig;
    }

    // A parser revision bump re-parses every session file; call ownership is rebuilt alongside it so
    // it follows the current rules (oldest-created file first). Keep ownership records whose source
    // files were already pruned from disk so surviving forks never re-claim deleted originals' calls.
    this.ingestResetPending = this.getMeta('ingest_parser_rev') !== String(INGEST_PARSER_REV);
    if (this.ingestResetPending && allowIngestReset) {
      if (this.getMeta('ingest_reset_cleared_rev') !== String(INGEST_PARSER_REV)) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          const ownerFiles = this.db.prepare('SELECT DISTINCT file_path FROM call_owner').all();
          const delOwnerByFile = this.db.prepare('DELETE FROM call_owner WHERE file_path = ?');
          for (const row of ownerFiles) {
            if (typeof row.file_path === 'string' && row.file_path && existsSync(row.file_path)) {
              delOwnerByFile.run(row.file_path);
            }
          }
          // Same rule for Codex ownership, in one pass over codex_call_owner.
          const liveCodexFileIds = this.db
            .prepare('SELECT id, path FROM ingest_file')
            .all()
            .filter((r) => typeof r.path === 'string' && r.path && existsSync(r.path))
            .map((r) => Number(r.id));
          if (liveCodexFileIds.length > 0) {
            this.db
              .prepare('DELETE FROM codex_call_owner WHERE file_id IN (SELECT value FROM json_each(?))')
              .run(JSON.stringify(liveCodexFileIds));
          }
          // Pre-release builds kept Codex keys in call_owner; they now live in codex_call_owner.
          this.db.exec("DELETE FROM call_owner WHERE call_key >= 'codex:' AND call_key < 'codex;';");
          this.db.exec('DELETE FROM ingest_state;');
          this.db.exec("DELETE FROM sync_meta WHERE key = 'codex_ingest_rev';");
          this.setMeta('ingest_reset_cleared_rev', INGEST_PARSER_REV);
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
      }
    }

    this.sessionAggStmt = this.db.prepare(`
      SELECT
        COUNT(*) AS turn_count,
        COALESCE(SUM(call_count), 0) AS call_count,
        COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
        COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM turns
      WHERE tool = ? AND session_id = ?
    `);
  }

  getPricingSig(customRates = undefined) {
    if (customRates !== undefined) {
      return `${PRICING_SCHEMA_REV}:${this.getPricingVersionTag()}:${customRates ? 'c' : 'd'}`;
    }
    return `${PRICING_SCHEMA_REV}:${this.getPricingVersionTag()}`;
  }

  _invalidateWriteCaches() {
    this.writeGeneration += 1;
    this._recentSessionsCache.clear();
    this._stateCache.clear();
    this._recentTurnsCache.clear();
    this._turnsByUidCache.clear();
  }

  invalidateReadCaches() {
    this._invalidateWriteCaches();
    this._usageBaseCache.clear();
    this._cardsCache.clear();
    this._receiptCache.clear();
    this.ensureRollupsReady();
  }

  _recordSqliteOperation(name, startedAt, { rows = null, error = null, work = true } = {}) {
    const durationMs = Math.max(0, performance.now() - startedAt);
    const ops = this._sqlitePerf.operations;
    const op = ops[name] || (ops[name] = {
      calls: 0,
      errors: 0,
      workRuns: 0,
      slowCalls: 0,
      totalRows: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
      lastDurationMs: 0,
      lastRows: null,
      lastAtMs: 0,
      lastError: null,
    });
    op.calls += 1;
    if (work) op.workRuns += 1;
    if (error) {
      op.errors += 1;
      op.lastError = String(error?.message || error);
    }
    if (typeof rows === 'number' && Number.isFinite(rows)) {
      op.totalRows += rows;
      op.lastRows = rows;
    }
    op.totalDurationMs += durationMs;
    op.maxDurationMs = Math.max(op.maxDurationMs, durationMs);
    op.lastDurationMs = durationMs;
    op.lastAtMs = Date.now();
    if (durationMs >= 100) {
      op.slowCalls += 1;
      this._sqlitePerf.slowOperationCount += 1;
    }
    this._sqlitePerf.maxDurationMs = Math.max(this._sqlitePerf.maxDurationMs, durationMs);
    this._sqlitePerf.lastOperation = {
      name,
      durationMs,
      rows,
      atMs: op.lastAtMs,
      error: error ? String(error?.message || error) : null,
    };
  }

  _measureSqliteOperation(name, fn, detailsFn = null) {
    const startedAt = performance.now();
    try {
      const result = fn();
      const details = detailsFn ? detailsFn(result) : {};
      this._recordSqliteOperation(name, startedAt, details);
      return result;
    } catch (err) {
      this._recordSqliteOperation(name, startedAt, { error: err });
      throw err;
    }
  }

  getSqlitePerformanceStats() {
    const operations = {};
    for (const [name, op] of Object.entries(this._sqlitePerf.operations)) {
      operations[name] = {
        ...op,
        totalDurationMs: Number(op.totalDurationMs.toFixed(2)),
        maxDurationMs: Number(op.maxDurationMs.toFixed(2)),
        lastDurationMs: Number(op.lastDurationMs.toFixed(2)),
        avgDurationMs: op.calls > 0 ? Number((op.totalDurationMs / op.calls).toFixed(2)) : 0,
      };
    }
    const lastOperation = this._sqlitePerf.lastOperation
      ? {
          ...this._sqlitePerf.lastOperation,
          durationMs: Number(this._sqlitePerf.lastOperation.durationMs.toFixed(2)),
        }
      : null;
    return {
      operations,
      slowOperationCount: this._sqlitePerf.slowOperationCount,
      maxDurationMs: Number(this._sqlitePerf.maxDurationMs.toFixed(2)),
      lastOperation,
    };
  }

  ensureRollupsReady(customRates = undefined) {
    this._measureSqliteOperation(
      'ensureRollupsReady',
      () => this._ensureRollupsReadyInternal(customRates),
      (result) => ({ rows: result?.rowsProcessed ?? null, work: result?.didWork !== false })
    );
  }

  _ensureRollupsReadyInternal(customRates = undefined) {
    const pSig = `${PRICING_SCHEMA_REV}:${this.getPricingVersionTag()}`;
    const tzSig = currentTzSig();
    if (this._materializedPricingSig === null) {
      this._materializedPricingSig = this.getMeta('rollup_pricing_sig') || '';
    }
    if (this._materializedTzSig === null) {
      this._materializedTzSig = this.getMeta('rollup_tz_sig') || '';
    }
    const sigChanged = this._materializedPricingSig !== pSig || this._materializedTzSig !== tzSig;
    // The rollup is a derived cache. Rebuild it directly once per process instead of trusting
    // historical trigger state blindly; this also repairs installations whose rows predate the
    // materialized local_day/cost columns or whose trigger-maintained totals have drifted.
    const startupRebuild = this._rollupStartupRebuildDone !== true;
    const hasUnmat = !sigChanged && Boolean(this.hasUnmaterializedStmt.get());
    if (!sigChanged && !hasUnmat && !startupRebuild) {
      return { didWork: false, rowsProcessed: 0 };
    }

    const effectiveCustomRates =
      customRates !== undefined
        ? customRates
        : this.customPricingPath
          ? loadCustomPricing(this.customPricingPath)
          : null;

    let rowsProcessed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (sigChanged) {
        this.db.exec('DELETE FROM daily_rollup;');
        const rows = this.db
          .prepare(
            `SELECT turn_uid, host, model, completed_at_ms, total_input_tokens,
                    uncached_input_tokens, cache_read_tokens, cache_write_tokens,
                    output_tokens, call_count, explicit_cost_usd, usage_buckets_json, service_tier, local_day
             FROM turns`
          )
          .all();
        rowsProcessed = rows.length;
        for (const r of rows) {
          const buckets = sanitizeUsageBuckets(r.usage_buckets_json);
          const cc = computeCachedCostFields(
            {
              host: r.host,
              model: r.model,
              completedAtMs: r.completed_at_ms,
              totalInputTokens: Number(r.total_input_tokens) || 0,
              uncachedInputTokens: Number(r.uncached_input_tokens) || 0,
              cacheReadTokens: Number(r.cache_read_tokens) || 0,
              cacheWriteTokens: Number(r.cache_write_tokens) || 0,
              outputTokens: Number(r.output_tokens) || 0,
              callCount: Math.max(1, Number(r.call_count) || 1),
              explicitCostUsd: r.explicit_cost_usd,
              usageBuckets: buckets,
              serviceTier: r.service_tier ?? null,
            },
            effectiveCustomRates
          );
          const dayKey = toLocalDateKey(Number(r.completed_at_ms) || 0);
          this.updateMaterializedStmt.run(
            cc.costUsd,
            cc.savingsUsd,
            cc.priced,
            cc.partial,
            pSig,
            dayKey,
            r.turn_uid
          );
        }
        this.setMeta('rollup_pricing_sig', pSig);
        this.setMeta('rollup_tz_sig', tzSig);
        this._materializedPricingSig = pSig;
        this._materializedTzSig = tzSig;
      } else {
        const rows = this.db
          .prepare(
            `SELECT turn_uid, host, model, completed_at_ms, total_input_tokens,
                    uncached_input_tokens, cache_read_tokens, cache_write_tokens,
                    output_tokens, call_count, explicit_cost_usd, usage_buckets_json, service_tier
             FROM turns
             WHERE local_day = ''`
          )
          .all();
        rowsProcessed = rows.length;
        for (const r of rows) {
          const buckets = sanitizeUsageBuckets(r.usage_buckets_json);
          const cc = computeCachedCostFields(
            {
              host: r.host,
              model: r.model,
              completedAtMs: r.completed_at_ms,
              totalInputTokens: Number(r.total_input_tokens) || 0,
              uncachedInputTokens: Number(r.uncached_input_tokens) || 0,
              cacheReadTokens: Number(r.cache_read_tokens) || 0,
              cacheWriteTokens: Number(r.cache_write_tokens) || 0,
              outputTokens: Number(r.output_tokens) || 0,
              callCount: Math.max(1, Number(r.call_count) || 1),
              explicitCostUsd: r.explicit_cost_usd,
              usageBuckets: buckets,
              serviceTier: r.service_tier ?? null,
            },
            effectiveCustomRates
          );
          const dayKey = toLocalDateKey(Number(r.completed_at_ms) || 0);
          this.updateMaterializedStmt.run(
            cc.costUsd,
            cc.savingsUsd,
            cc.priced,
            cc.partial,
            pSig,
            dayKey,
            r.turn_uid
          );
        }
      }
      if (sigChanged || startupRebuild) {
        // Rebuild from the canonical turns table after any cost/local-day materialization above.
        // Trigger-maintained totals are incremental-only; this direct aggregation is authoritative.
        this.db.exec('DELETE FROM daily_rollup;');
        this.db.exec(`
          INSERT INTO daily_rollup (
            local_day, tool, model, workspace_path,
            turn_count, call_count, total_input_tokens, uncached_input_tokens,
            cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
            tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
            priced_turn_count, unpriced_turn_count
          )
          SELECT
            local_day,
            tool,
            COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model_key,
            COALESCE(TRIM(workspace_path), '') AS workspace_key,
            COUNT(*),
            COALESCE(SUM(MAX(1, COALESCE(call_count, 1))), 0),
            COALESCE(SUM(total_input_tokens), 0),
            COALESCE(SUM(uncached_input_tokens), 0),
            COALESCE(SUM(cache_read_tokens), 0),
            COALESCE(SUM(cache_write_tokens), 0),
            COALESCE(SUM(output_tokens), 0),
            COALESCE(SUM(COALESCE(thinking_tokens, 0)), 0),
            COALESCE(SUM(CASE WHEN tps IS NOT NULL AND tps > 0 AND COALESCE(timed_output_tokens, output_tokens) > 0 THEN CAST(COALESCE(timed_output_tokens, output_tokens) AS REAL) ELSE 0.0 END), 0.0),
            COALESCE(SUM(CASE WHEN tps IS NOT NULL AND tps > 0 AND COALESCE(timed_output_tokens, output_tokens) > 0 THEN CAST(COALESCE(timed_output_tokens, output_tokens) AS REAL) / tps ELSE 0.0 END), 0.0),
            COALESCE(SUM(CASE WHEN cached_cost_priced = 1 THEN cached_cost_usd ELSE 0.0 END), 0.0),
            COALESCE(SUM(CASE WHEN cached_cost_priced = 1 THEN cached_savings_usd ELSE 0.0 END), 0.0),
            COALESCE(SUM(CASE WHEN cached_cost_priced = 1 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN cached_cost_priced = 0 OR cached_cost_partial = 1 THEN 1 ELSE 0 END), 0)
          FROM turns
          WHERE local_day != ''
          GROUP BY local_day, tool, model_key, workspace_key
        `);
      }
      this._rollupStartupRebuildDone = true;
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this._invalidateWriteCaches();
    return { didWork: true, rowsProcessed };
  }

  /**
   * Insert or update a turn; returns `{ changed, record }`.
   * @param {object} rawTurn
   * @param {{ enrich?: boolean, customRates?: Record<string, any> | null, pricingSig?: string, inTransaction?: boolean }} [opts]
   */
  upsertTurn(rawTurn, opts = {}) {
    return this._measureSqliteOperation(
      'upsertTurn',
      () => this._upsertTurnInternal(rawTurn, opts),
      () => ({ rows: 1 })
    );
  }

  _upsertTurnInternal(rawTurn, opts = {}) {
    const enrich = opts.enrich !== false;
    const t = normalizeTurn(rawTurn);
    const prev = this.getExistingStmt.get(t.turnUid);

    let resolvedExplicitCostUsd = t.explicitCostUsd;
    const matchedCloudUids = [];
    // Bidirectional deduplication: if a local Cursor hook turn arrives after a cursor-cloud API event
    // for the same session, remove the overlapping cloud placeholder while preserving its billed explicitCostUsd.
    if (t.tool === 'cursor' && t.host !== 'cursor-cloud' && t.sessionId) {
      const cloudRows = this.cursorCloudBySessionStmt.all(t.sessionId);
      if (cloudRows.length > 0) {
        let recoveredCost = 0;
        let hasRecoveredCost = false;
        for (const cr of cloudRows) {
          const crMs = Number(cr.completed_at_ms) || 0;
          const crIn = Number(cr.total_input_tokens) || 0;
          const crOut = Number(cr.output_tokens) || 0;
          const closeInTime = Math.abs(crMs - t.completedAtMs) <= 6 * 3600_000;
          const inputMatch = closeInTime && crIn > 0 && crIn === t.totalInputTokens;
          const outputMatch = Math.abs(crMs - t.completedAtMs) <= 20_000 && crOut > 0 && crOut === t.outputTokens;
          const midTurnWindowMatch =
            Boolean(t.startedAtMs) &&
            crMs >= t.startedAtMs - 60_000 &&
            crMs <= t.completedAtMs + 20_000 &&
            crIn <= t.totalInputTokens;
          if (inputMatch || outputMatch || midTurnWindowMatch) {
            matchedCloudUids.push(cr.turn_uid);
            if (
              typeof cr.explicit_cost_usd === 'number' &&
              Number.isFinite(cr.explicit_cost_usd) &&
              cr.explicit_cost_usd >= 0
            ) {
              recoveredCost += cr.explicit_cost_usd;
              hasRecoveredCost = true;
            }
          }
        }
        if (
          hasRecoveredCost &&
          resolvedExplicitCostUsd === null &&
          (!prev || prev.explicit_cost_usd === null)
        ) {
          resolvedExplicitCostUsd = Number(recoveredCost.toFixed(6));
        }
      }
    }

    const usageBucketsJson =
      Array.isArray(t.usageBuckets) && t.usageBuckets.length > 0 ? JSON.stringify(t.usageBuckets) : null;
    const prevBuckets = prev ? sanitizeUsageBuckets(prev.usage_buckets_json) : null;
    const nextBuckets = sanitizeUsageBuckets(t.usageBuckets);
    const preserveBuckets =
      Boolean(prev) &&
      bucketsHaveNamedModel(prevBuckets) &&
      !bucketsHaveNamedModel(nextBuckets) &&
      t.model === 'unknown' &&
      prev.total_input_tokens === t.totalInputTokens &&
      prev.output_tokens === t.outputTokens;
    const effectiveUsageBucketsJson = preserveBuckets ? prev.usage_buckets_json : usageBucketsJson;

    const preserveStreaming =
      Boolean(prev) &&
      prev.tps_method === 'streaming_decode' &&
      t.tpsMethod !== 'streaming_decode' &&
      prev.output_tokens === t.outputTokens;

    const customRates =
      opts.customRates !== undefined
        ? opts.customRates
        : this.customPricingPath
          ? loadCustomPricing(this.customPricingPath)
          : null;
    const pSig = opts.pricingSig || `${PRICING_SCHEMA_REV}:${this.getPricingVersionTag()}`;
    const localDay = toLocalDateKey(t.completedAtMs);

    const changed =
      !prev ||
      prev.completed_at_ms !== t.completedAtMs ||
      prev.total_input_tokens !== t.totalInputTokens ||
      prev.uncached_input_tokens !== t.uncachedInputTokens ||
      prev.cache_read_tokens !== t.cacheReadTokens ||
      prev.cache_write_tokens !== t.cacheWriteTokens ||
      prev.output_tokens !== t.outputTokens ||
      prev.timed_output_tokens !== t.timedOutputTokens ||
      (t.thinkingTokens !== null && prev.thinking_tokens !== t.thinkingTokens) ||
      (!preserveStreaming && (prev.tps !== t.tps || (t.tps !== null && prev.tps_method !== t.tpsMethod))) ||
      prev.call_count !== t.callCount ||
      (!prev.reply_preview && Boolean(t.replyPreview)) ||
      (prev.model === 'unknown' && t.model !== 'unknown') ||
      (!preserveStreaming && t.model !== 'unknown' && prev.model !== t.model) ||
      (!prev.workspace_path && Boolean(t.workspacePath)) ||
      (t.accountId !== null && prev.account_id !== t.accountId) ||
      (resolvedExplicitCostUsd !== null && prev.explicit_cost_usd !== resolvedExplicitCostUsd) ||
      (effectiveUsageBucketsJson !== null && prev.usage_buckets_json !== effectiveUsageBucketsJson) ||
      (t.serviceTier !== null && prev.service_tier !== t.serviceTier) ||
      !prev.local_day ||
      prev.cached_pricing_sig !== pSig;

    if (changed || matchedCloudUids.length > 0) {
      const manageTx = !opts.inTransaction && !this.db.isTransaction;
      if (manageTx) this.db.exec('BEGIN IMMEDIATE');
      try {
        if (changed) {
          const effectiveModel = t.model !== 'unknown' ? t.model : prev ? prev.model : t.model;
          const effectiveExplicitCost =
            resolvedExplicitCostUsd !== null ? resolvedExplicitCostUsd : prev ? prev.explicit_cost_usd : null;
          const effectiveBucketsObj =
            effectiveUsageBucketsJson !== null
              ? preserveBuckets
                ? prevBuckets
                : nextBuckets
              : prevBuckets;
          const effectiveServiceTier =
            t.serviceTier !== null ? t.serviceTier : prev ? (prev.service_tier ?? null) : null;
          const cc = computeCachedCostFields(
            {
              host: t.host,
              model: effectiveModel,
              completedAtMs: t.completedAtMs,
              totalInputTokens: t.totalInputTokens,
              uncachedInputTokens: t.uncachedInputTokens,
              cacheReadTokens: t.cacheReadTokens,
              cacheWriteTokens: t.cacheWriteTokens,
              outputTokens: t.outputTokens,
              callCount: t.callCount,
              explicitCostUsd: effectiveExplicitCost,
              usageBuckets: effectiveBucketsObj,
              serviceTier: effectiveServiceTier,
            },
            customRates
          );

          this.upsertStmt.run(
            t.turnUid,
            t.tool,
            t.host,
            t.sessionId,
            t.turnId,
            t.model,
            t.workspacePath,
            t.workspaceHash,
            t.accountId ?? null,
            t.startedAtMs,
            t.completedAtMs,
            t.callCount,
            t.totalInputTokens,
            t.uncachedInputTokens,
            t.cacheReadTokens,
            t.cacheWriteTokens,
            t.outputTokens,
            t.timedOutputTokens,
            t.thinkingTokens,
            t.cacheRatePct,
            t.durationMs,
            t.modelActiveMs,
            t.ttftMs,
            t.tps,
            t.tpsMethod,
            t.replyPreview,
            resolvedExplicitCostUsd,
            effectiveUsageBucketsJson,
            t.serviceTier,
            cc.costUsd,
            cc.savingsUsd,
            cc.priced,
            cc.partial,
            pSig,
            localDay
          );
        }

        if (matchedCloudUids.length > 0) {
          for (const uid of matchedCloudUids) {
            this.deleteTurnStmt.run(uid);
            this.deleteTurnSourceStmt.run(uid);
          }
        }
        if (manageTx) this.db.exec('COMMIT');
      } catch (err) {
        if (manageTx) this.db.exec('ROLLBACK');
        throw err;
      }
      this._invalidateWriteCaches();
    }

    if (!enrich) {
      return {
        changed: changed || matchedCloudUids.length > 0,
        record: null,
        turnUid: t.turnUid,
      };
    }

    const mergedRow = prev ? (changed ? this.getExistingStmt.get(t.turnUid) : prev) : null;
    const finalRecordInput =
      resolvedExplicitCostUsd !== t.explicitCostUsd
        ? { ...t, explicitCostUsd: resolvedExplicitCostUsd }
        : t;
    return {
      changed: changed || matchedCloudUids.length > 0,
      record: mergedRow ? this.rowToTurn(mergedRow) : this.enrichRecord(finalRecordInput, { customRates }),
    };
  }

  /**
   * Batch insert/update many turns in a single transaction.
   * @param {Array<object>} rawTurns
   * @param {{ enrichChanged?: boolean }} [opts]
   */
  upsertTurnsBatch(rawTurns, opts = {}) {
    return this._measureSqliteOperation(
      'upsertTurnsBatch',
      () => this._upsertTurnsBatchInternal(rawTurns, opts),
      (result) => ({ rows: result?.total ?? (Array.isArray(rawTurns) ? rawTurns.length : 0) })
    );
  }

  _upsertTurnsBatchInternal(rawTurns, { enrichChanged = false } = {}) {
    if (!Array.isArray(rawTurns) || rawTurns.length === 0) {
      return { changedCount: 0, changedRecords: [], total: 0 };
    }
    const customRates = this.customPricingPath ? loadCustomPricing(this.customPricingPath) : null;
    const pSig = `${PRICING_SCHEMA_REV}:${this.getPricingVersionTag()}`;
    const changedUids = [];
    let changedCount = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of rawTurns) {
        const res = this.upsertTurn(raw, {
          enrich: false,
          customRates,
          pricingSig: pSig,
          inTransaction: true,
        });
        if (res.changed) {
          changedCount += 1;
          if (enrichChanged && res.turnUid) changedUids.push(res.turnUid);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const changedRecords =
      enrichChanged && changedUids.length > 0 ? this._getTurnsByUidInternal(changedUids, { cache: false }) : [];
    return { changedCount, changedRecords, total: rawTurns.length };
  }

  getPricingVersionTag() {
    let base = PRICING_DATA_VERSION;
    const feedTag = getFeedPricingMeta()?.versionTag;
    if (feedTag) base = `${base}+feed:${feedTag}`;
    if (!this.customPricingPath || !existsSync(this.customPricingPath)) return base;
    try {
      const st = statSync(this.customPricingPath);
      return `${base}+custom:${st.mtimeMs || 0}:${st.size || 0}`;
    } catch {
      return base;
    }
  }

  /**
   * Attach formatted inline text and session cumulative totals (for hover/detail view).
   * @param {ReturnType<typeof normalizeTurn>} t
   * @param {{ sessionAgg?: any, customRates?: Record<string, any> | null }} [opts]
   */
  enrichRecord(t, opts = {}) {
    const agg =
      opts.sessionAgg !== undefined
        ? opts.sessionAgg
        : this.sessionAggStmt.get(t.tool, t.sessionId) || {
            turn_count: 1,
            call_count: t.callCount,
            total_input_tokens: t.totalInputTokens,
            uncached_input_tokens: t.uncachedInputTokens,
            cache_read_tokens: t.cacheReadTokens,
            cache_write_tokens: t.cacheWriteTokens,
            output_tokens: t.outputTokens,
          };
    const sessionTotal = {
      turnCount: Number(agg.turn_count),
      callCount: Number(agg.call_count),
      totalInputTokens: Number(agg.total_input_tokens),
      uncachedInputTokens: Number(agg.uncached_input_tokens),
      cacheReadTokens: Number(agg.cache_read_tokens),
      cacheWriteTokens: Number(agg.cache_write_tokens),
      outputTokens: Number(agg.output_tokens),
    };
    const customRates =
      opts.customRates !== undefined
        ? opts.customRates
        : this.customPricingPath
          ? loadCustomPricing(this.customPricingPath)
          : null;
    const cost = estimateTurnCost(t, customRates);
    const modelBreakdown = computeTurnModelBreakdown(t, customRates);
    return {
      ...t,
      toolLabel: TOOL_LABELS[t.tool] || t.tool,
      inlineText: formatInlineSummary(t),
      estimatedCostUsd: cost.costUsd,
      cacheSavingsUsd: cost.savingsUsd,
      costBreakdown:
        cost.priced && cost.costUsd !== null
          ? {
              uncachedInputUsd: cost.uncachedCostUsd,
              cacheReadUsd: cost.cacheReadCostUsd,
              cacheWriteUsd: cost.cacheWriteCostUsd,
              outputUsd: cost.outputCostUsd,
              partial: cost.partial === true,
            }
          : null,
      ...(modelBreakdown ? { modelBreakdown } : {}),
      sessionTotal,
    };
  }

  rowToNormalizedTurn(row) {
    if (!row) return null;
    const normalized = normalizeTurn({
      turnUid: row.turn_uid,
      tool: row.tool,
      host: row.host,
      sessionId: row.session_id,
      turnId: row.turn_id,
      model: row.model,
      workspacePath: row.workspace_path,
      workspaceHash: row.workspace_hash,
      accountId: row.account_id || null,
      startedAtMs: row.started_at_ms,
      completedAtMs: row.completed_at_ms,
      callCount: row.call_count,
      totalInputTokens: row.total_input_tokens,
      uncachedInputTokens: row.uncached_input_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      outputTokens: row.output_tokens,
      timedOutputTokens: row.timed_output_tokens,
      thinkingTokens: row.thinking_tokens,
      durationMs: row.duration_ms,
      modelActiveMs: row.model_active_ms,
      ttftMs: row.ttft_ms,
      tps: row.tps,
      tpsMethod: row.tps_method,
      replyPreview: row.reply_preview || null,
      explicitCostUsd: row.explicit_cost_usd ?? null,
      usageBuckets: sanitizeUsageBuckets(row.usage_buckets_json),
      serviceTier: row.service_tier ?? null,
    });
    if (normalized && typeof row.cached_pricing_sig === 'string' && row.cached_pricing_sig) {
      normalized.pricingSig = row.cached_pricing_sig;
    }
    return normalized;
  }

  batchEnrichRows(rows) {
    if (!rows || rows.length === 0) return [];
    const normalized = rows.map((r) => this.rowToNormalizedTurn(r)).filter(Boolean);
    if (normalized.length === 0) return [];

    const pairMap = new Map();
    for (const t of normalized) {
      const k = `${t.tool}\0${t.sessionId}`;
      if (!pairMap.has(k)) pairMap.set(k, [t.tool, t.sessionId]);
    }
    const pairs = Array.from(pairMap.values());
    const aggMap = new Map();
    const chunkSize = 100;
    for (let i = 0; i < pairs.length; i += chunkSize) {
      const chunk = pairs.slice(i, i + chunkSize);
      const clauses = chunk.map(() => `(tool = ? AND session_id = ?)`).join(' OR ');
      const params = chunk.flat();
      const aggRows = this.db
        .prepare(
          `SELECT
            tool,
            session_id,
            COUNT(*) AS turn_count,
            COALESCE(SUM(call_count), 0) AS call_count,
            COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
            COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens
          FROM turns
          WHERE ${clauses}
          GROUP BY tool, session_id`
        )
        .all(...params);
      for (const r of aggRows) {
        aggMap.set(`${r.tool}\0${r.session_id}`, r);
      }
    }

    const customRates = this.customPricingPath ? loadCustomPricing(this.customPricingPath) : null;
    return normalized.map((t) => {
      const fallbackAgg = {
        turn_count: 1,
        call_count: t.callCount,
        total_input_tokens: t.totalInputTokens,
        uncached_input_tokens: t.uncachedInputTokens,
        cache_read_tokens: t.cacheReadTokens,
        cache_write_tokens: t.cacheWriteTokens,
        output_tokens: t.outputTokens,
      };
      return this.enrichRecord(t, {
        sessionAgg: aggMap.get(`${t.tool}\0${t.sessionId}`) || fallbackAgg,
        customRates,
      });
    });
  }

  rowToTurn(row) {
    if (!row) return null;
    return this.enrichRecord(this.rowToNormalizedTurn(row));
  }

  /** Files ingested under an older parser revision read as not ingested, so they get re-parsed. */
  getIngestedFile(filePath) {
    const r = this.getIngestedStmt.get(filePath, INGEST_PARSER_REV);
    return r ? { mtimeMs: Number(r.mtime_ms), sizeBytes: r.size_bytes ?? null } : null;
  }

  setIngestedFile(filePath, mtimeMs, sizeBytes = null) {
    this.setIngestedStmt.run(filePath, mtimeMs, sizeBytes, INGEST_PARSER_REV);
  }

  isCallOwnedByOtherFile(callKey, filePath) {
    const r = this.getCallOwnerStmt.get(callKey);
    return Boolean(r && r.file_path !== filePath);
  }

  /** First file to contain a call owns it; later claims by other files are ignored. */
  claimCallKeys(filePath, callKeys) {
    if (!callKeys || callKeys.size === 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of callKeys) this.claimCallStmt.run(key, filePath);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  _ingestFileId(filePath, { create = false } = {}) {
    if (typeof filePath !== 'string' || !filePath) return null;
    const cached = this._ingestFileIds.get(filePath);
    if (cached !== undefined) return cached;
    let row = this.getIngestFileIdStmt.get(filePath);
    if (!row && create) {
      this.insertIngestFileStmt.run(filePath);
      row = this.getIngestFileIdStmt.get(filePath);
    }
    if (!row) return null;
    const id = Number(row.id);
    this._ingestFileIds.set(filePath, id);
    return id;
  }

  isCodexCallOwnedByOtherFile(callKey, filePath) {
    const r = this.getCodexCallOwnerStmt.get(callKey);
    if (!r) return false;
    return Number(r.file_id) !== this._ingestFileId(filePath);
  }

  /** Codex counterpart of claimCallKeys: the first file to contain a call owns it. */
  claimCodexCallKeys(filePath, callKeys) {
    if (!callKeys || callKeys.size === 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const fileId = this._ingestFileId(filePath, { create: true });
      for (const key of callKeys) this.claimCodexCallStmt.run(key, fileId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      // A rolled-back insert may have minted this id; never reuse it from the cache.
      this._ingestFileIds.delete(filePath);
      throw err;
    }
  }

  deleteTurns(...args) {
    return this._measureSqliteOperation(
      'deleteTurns',
      () => this._deleteTurnsInternal(...args),
      (result) => ({ rows: Array.isArray(args[0]) ? args[0].length : 0 })
    );
  }

  _deleteTurnsInternal(turnUids) {
    if (!Array.isArray(turnUids) || turnUids.length === 0) return 0;
    let removed = 0;
    const manageTx = !this.db.isTransaction;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const uid of turnUids) {
        removed += Number(this.deleteTurnStmt.run(uid).changes) || 0;
        this.deleteTurnSourceStmt.run(uid);
      }
      if (manageTx) this.db.exec('COMMIT');
    } catch (err) {
      if (manageTx) this.db.exec('ROLLBACK');
      throw err;
    }
    if (removed > 0) {
      this._invalidateWriteCaches();
    }
    return removed;
  }

  /** Delete rows for one tool whose ids are absent from an authoritative full-parse keep set. */
  deleteMissingToolTurns(tool, keepTurnUids) {
    if (typeof tool !== 'string' || !tool.trim()) return 0;
    const keep = keepTurnUids instanceof Set ? keepTurnUids : new Set(keepTurnUids || []);
    const stale = this.db
      .prepare('SELECT turn_uid FROM turns WHERE tool = ?')
      .all(tool)
      .map((r) => String(r.turn_uid))
      .filter((uid) => !keep.has(uid));
    return this.deleteTurns(stale);
  }

  /**
   * Record that filePath now produces exactly turnUids: turns it produced on an earlier parse but no
   * longer does are deleted, and each uid's source is (re)pointed at filePath.
   */
  syncFileTurns(...args) {
    return this._measureSqliteOperation(
      'syncFileTurns',
      () => this._syncFileTurnsInternal(...args),
      (result) => ({ rows: Array.isArray(args[1]) ? args[1].length : 0 })
    );
  }

  _syncFileTurnsInternal(filePath, turnUids) {
    const keep = new Set(turnUids || []);
    const existingRows = this.listFileTurnsStmt.all(filePath);
    const existing = new Set(existingRows.map((r) => r.turn_uid));
    const stale = [];
    for (const uid of existing) {
      if (!keep.has(uid)) stale.push(uid);
    }
    const toAdd = [];
    for (const uid of keep) {
      if (!existing.has(uid)) toAdd.push(uid);
    }
    if (stale.length === 0 && toAdd.length === 0) return 0;

    let removed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const uid of stale) {
        removed += Number(this.deleteTurnStmt.run(uid).changes) || 0;
        this.deleteTurnSourceStmt.run(uid);
      }
      for (const uid of toAdd) this.setTurnSourceStmt.run(uid, filePath);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (removed > 0) {
      this._invalidateWriteCaches();
    }
    return removed;
  }

  getMeta(key) {
    const r = this.getMetaStmt.get(String(key));
    return r ? String(r.value) : null;
  }

  setMeta(key, value) {
    this.setMetaStmt.run(String(key), String(value));
  }

  completeIngestReset() {
    if (!this.ingestResetPending) return;
    this.setMeta('ingest_parser_rev', INGEST_PARSER_REV);
    this.ingestResetPending = false;
  }

  setCodexParent(sessionId, parentId) {
    if (typeof sessionId !== 'string' || typeof parentId !== 'string') return;
    const sid = sessionId.trim();
    const pid = parentId.trim();
    if (!sid || !pid || sid === pid) return;
    this.setCodexParentStmt.run(sid, pid);
  }

  resolveCodexLineageRoot(sessionId, parentId = null) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { rootId: '', hasKnownParent: false };
    const pid = typeof parentId === 'string' && parentId.trim() && parentId.trim() !== sid ? parentId.trim() : null;
    if (pid) {
      this.setCodexParent(sid, pid);
    }
    let cur = pid || this.getCodexParentStmt.get(sid)?.parent_id || null;
    const visited = new Set([sid]);
    let rootId = sid;
    let hasKnownParent = false;
    let depth = 0;
    while (cur && !visited.has(cur) && depth < 64) {
      visited.add(cur);
      depth += 1;
      rootId = cur;
      if (!hasKnownParent) {
        const hasTurn = this.hasCodexTurnStmt.get(cur);
        // Every key starting "codex:tc:<cur>:" sorts in [prefix, prefix with ':' bumped to ';').
        const hasOwner = this.hasCodexCallOwnerPrefixStmt.get(`codex:tc:${cur}:`, `codex:tc:${cur};`);
        if (hasTurn || hasOwner) hasKnownParent = true;
      }
      const nextParent = this.getCodexParentStmt.get(cur)?.parent_id || null;
      if (nextParent) hasKnownParent = true;
      cur = nextParent;
    }
    return { rootId, hasKnownParent };
  }

  getCodexIngestResetPending() {
    return this.getMeta('codex_ingest_rev') !== String(INGEST_PARSER_REV);
  }

  completeCodexIngestReset() {
    this.setMeta('codex_ingest_rev', INGEST_PARSER_REV);
  }

  purgeLegacyDuplicateCodexTurns() {
    const info = this.db
      .prepare(
        `DELETE FROM turns
         WHERE tool = 'codex'
           AND turn_uid NOT IN (SELECT turn_uid FROM turn_source)
           AND EXISTS (
             SELECT 1
             FROM turns t2
             JOIN turn_source ts ON ts.turn_uid = t2.turn_uid
             WHERE t2.tool = 'codex'
               AND t2.turn_id = turns.turn_id
               AND t2.total_input_tokens = turns.total_input_tokens
               AND t2.output_tokens = turns.output_tokens
           )`
      )
      .run();
    const removed = Number(info?.changes) || 0;
    if (removed > 0) {
      this._invalidateWriteCaches();
    }
    return removed;
  }

  getCursorLocalHookRows() {
    return this.db
      .prepare(
        `SELECT session_id, workspace_path, started_at_ms, completed_at_ms, total_input_tokens, output_tokens
         FROM turns
         WHERE tool = 'cursor' AND host != 'cursor-cloud'`
      )
      .all();
  }

  deleteTurnByUid(...args) {
    return this._measureSqliteOperation(
      'deleteTurnByUid',
      () => this._deleteTurnByUidInternal(...args),
      (result) => ({ rows: result ? 1 : 0 })
    );
  }

  _deleteTurnByUidInternal(turnUid) {
    if (typeof turnUid !== 'string' || !turnUid.trim()) return false;
    const cleanUid = turnUid.trim();
    const info = this.db.prepare(`DELETE FROM turns WHERE turn_uid = ?`).run(cleanUid);
    if (info && info.changes > 0) {
      this.deleteTurnSourceStmt.run(cleanUid);
      this._invalidateWriteCaches();
      return true;
    }
    return false;
  }

  getLatestByTool() {
    const tools = ['codex', 'claude', 'antigravity', 'cursor', 'codebuddy', 'devin'];
    const rawByTool = new Map();
    const rowsToEnrich = [];
    for (const tool of tools) {
      const row = this.latestNonCloudByToolStmt.get(tool) || this.latestAnyByToolStmt.get(tool) || null;
      rawByTool.set(tool, row);
      if (row) rowsToEnrich.push(row);
    }
    const enriched = this.batchEnrichRows(rowsToEnrich);
    const byUid = new Map(enriched.map((t) => [t.turnUid, t]));
    const result = {};
    for (const tool of tools) {
      const row = rawByTool.get(tool);
      result[tool] = row ? byUid.get(row.turn_uid) || null : null;
    }
    return result;
  }

  /** Cheap budget usage from the trigger-maintained daily_rollup (no full usage scan). */
  getCostBudgetUsage({ nowMs = Date.now() } = {}) {
    const todayKey = toLocalDateKey(nowMs);
    const weekStartKey = toLocalDateKey(startOfLocalDayMs(nowMs) - 6 * 86_400_000);
    const nowD = new Date(nowMs);
    const monthStartKey = toLocalDateKey(new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime());
    const minKey = weekStartKey < monthStartKey ? weekStartKey : monthStartKey;
    const rows = this.db
      .prepare(
        `SELECT local_day, tool, COALESCE(SUM(cost_usd_sum), 0) AS cost
         FROM daily_rollup WHERE local_day >= ? AND model NOT LIKE 'grok-bot%' GROUP BY local_day, tool`
      )
      .all(minKey);
    let todayCostUsd = 0;
    let trailing7dCostUsd = 0;
    let monthCostUsd = 0;
    const byTool = Object.create(null);
    for (const r of rows) {
      const c = Number(r.cost) || 0;
      const t = r.tool;
      if (!byTool[t]) {
        byTool[t] = { todayCostUsd: 0, trailing7dCostUsd: 0, monthCostUsd: 0 };
      }
      if (r.local_day >= weekStartKey) {
        trailing7dCostUsd += c;
        byTool[t].trailing7dCostUsd += c;
      }
      if (r.local_day >= monthStartKey) {
        monthCostUsd += c;
        byTool[t].monthCostUsd += c;
      }
      if (r.local_day === todayKey) {
        todayCostUsd += c;
        byTool[t].todayCostUsd += c;
      }
    }
    for (const t of Object.keys(byTool)) {
      byTool[t].todayCostUsd = Number(byTool[t].todayCostUsd.toFixed(6));
      byTool[t].trailing7dCostUsd = Number(byTool[t].trailing7dCostUsd.toFixed(6));
      byTool[t].monthCostUsd = Number(byTool[t].monthCostUsd.toFixed(6));
    }
    return {
      todayCostUsd: Number(todayCostUsd.toFixed(6)),
      trailing7dCostUsd: Number(trailing7dCostUsd.toFixed(6)),
      monthCostUsd: Number(monthCostUsd.toFixed(6)),
      byTool,
    };
  }

  /**
   * Offline usage summary for one Claude host (e.g. Magpie) over today and trailing 7 days.
   * Queried from turns because daily_rollup has no host column.
   */
  getHostUsageBudget({ host = 'claude-magpie', nowMs = Date.now() } = {}) {
    const todayStartMs = startOfLocalDayMs(nowMs);
    const weekStartMs = todayStartMs - 6 * 86_400_000;
    const costExpr =
      'COALESCE(CASE WHEN cached_cost_priced = 1 THEN cached_cost_usd END, explicit_cost_usd, 0)';
    const row = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN completed_at_ms >= ? THEN ${costExpr} ELSE 0 END), 0) AS today_cost,
          COALESCE(SUM(${costExpr}), 0) AS week_cost,
          COALESCE(SUM(CASE WHEN completed_at_ms >= ? THEN total_input_tokens ELSE 0 END), 0) AS today_input,
          COALESCE(SUM(total_input_tokens), 0) AS week_input,
          COALESCE(SUM(CASE WHEN completed_at_ms >= ? THEN output_tokens ELSE 0 END), 0) AS today_output,
          COALESCE(SUM(output_tokens), 0) AS week_output,
          COALESCE(SUM(CASE WHEN completed_at_ms >= ? THEN 1 ELSE 0 END), 0) AS today_turns,
          COUNT(*) AS week_turns,
          COALESCE(SUM(CASE WHEN tps IS NOT NULL AND tps > 0 AND COALESCE(timed_output_tokens, output_tokens) > 0
            THEN COALESCE(timed_output_tokens, output_tokens) ELSE 0 END), 0) AS week_tps_output,
          COALESCE(SUM(CASE WHEN tps IS NOT NULL AND tps > 0 AND COALESCE(timed_output_tokens, output_tokens) > 0
            THEN CAST(COALESCE(timed_output_tokens, output_tokens) AS REAL) / tps ELSE 0 END), 0) AS week_active_seconds
         FROM turns
         WHERE tool = 'claude' AND host = ? AND completed_at_ms >= ?`
      )
      .get(todayStartMs, todayStartMs, todayStartMs, todayStartMs, host, weekStartMs);
    const round = (v) => Number((Number(v) || 0).toFixed(6));
    const weekOutput = Number(row?.week_output) || 0;
    const weekTpsOutput = Number(row?.week_tps_output) || 0;
    const activeSeconds = Number(row?.week_active_seconds) || 0;
    const tps = activeSeconds > 0 && weekTpsOutput > 0 ? Number((weekTpsOutput / activeSeconds).toFixed(1)) : null;
    return {
      todayCostUsd: round(row?.today_cost),
      trailing7dCostUsd: round(row?.week_cost),
      todayTokens: round(row?.today_input) + round(row?.today_output),
      trailing7dTokens: round(row?.week_input) + round(row?.week_output),
      todayTurns: Math.round(Number(row?.today_turns) || 0),
      trailing7dTurns: Math.round(Number(row?.week_turns) || 0),
      trailing7dTps: tps,
    };
  }

  getRecentTurns(...args) {
    return this._measureSqliteOperation(
      'getRecentTurns',
      () => this._getRecentTurnsInternal(...args),
      (result) => ({ rows: Array.isArray(result) ? result.length : 0 })
    );
  }

  _getRecentTurnsInternal(limit = 20, tool = null, { excludeHosts = null, sessionId = null, account = null, includeAutomation = false } = {}) {
    const excluded = Array.isArray(excludeHosts)
      ? excludeHosts.filter((h) => typeof h === 'string' && h.length > 0)
      : [];
    const accountFilter = typeof account === 'string' && account.trim() ? account.trim() : null;
    // Reads vastly outnumber writes (CDP pushes poll every few seconds per tool), so results
    // are memoized per write generation. Consumers only serialize the rows, never mutate them.
    const cacheKey = JSON.stringify([
      this.writeGeneration,
      this.getPricingVersionTag(),
      limit,
      tool || null,
      sessionId || null,
      accountFilter,
      [...excluded].sort(),
      includeAutomation === true,
    ]);
    const cached = getBoundedCache(this._recentTurnsCache, cacheKey);
    if (cached) return cached;
    const clauses = [];
    const params = [];
    if (tool) {
      clauses.push('tool = ?');
      params.push(tool);
    }
    if (sessionId) {
      clauses.push('session_id = ?');
      params.push(sessionId);
    }
    if (accountFilter) {
      clauses.push('account_id = ?');
      params.push(accountFilter);
    }
    if (excluded.length > 0) {
      clauses.push(`host NOT IN (${excluded.map(() => '?').join(', ')})`);
      params.push(...excluded);
    }
    if (includeAutomation !== true) {
      clauses.push(STATS_MODEL_SQL);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM turns ${whereSql} ORDER BY completed_at_ms DESC LIMIT ?`)
      .all(...params, limit);
    const enriched = this.batchEnrichRows(rows);
    if (enriched.length <= RECENT_TURNS_CACHE_MAX_ROWS) {
      setBoundedCache(this._recentTurnsCache, cacheKey, enriched, RECENT_TURNS_CACHE_MAX_ENTRIES);
    }
    return enriched;
  }

  searchTurns(...args) {
    return this._measureSqliteOperation(
      'searchTurns',
      () => this._searchTurnsInternal(...args),
      (result) => ({ rows: result?.turns?.length ?? 0 })
    );
  }

  /**
   * Full-history server-side search with keyset pagination.
   * cursor format: `${completedAtMs}:${turnUid}` from the last row of the previous page.
   */
  _searchTurnsInternal({
    q = null,
    tool = null,
    model = null,
    workspace = null,
    account = null,
    fromMs = null,
    toMs = null,
    limit = 50,
    cursor = null,
    includeAutomation = false,
  } = {}) {
    const clauses = [];
    const params = [];
    if (typeof tool === 'string' && tool.trim() && tool.trim() !== 'all') {
      clauses.push('tool = ?');
      params.push(tool.trim());
    }
    if (typeof account === 'string' && account.trim()) {
      clauses.push('account_id = ?');
      params.push(account.trim());
    }
    if (typeof model === 'string' && model.trim()) {
      clauses.push('model LIKE ?');
      params.push(`%${model.trim()}%`);
    }
    if (typeof workspace === 'string' && workspace.trim()) {
      clauses.push('workspace_path LIKE ?');
      params.push(`%${workspace.trim()}%`);
    }
    if (typeof q === 'string' && q.trim()) {
      const like = `%${q.trim()}%`;
      clauses.push('(model LIKE ? OR workspace_path LIKE ? OR reply_preview LIKE ? OR session_id LIKE ? OR turn_id LIKE ?)');
      params.push(like, like, like, like, like);
    }
    if (Number.isFinite(fromMs)) {
      clauses.push('completed_at_ms >= ?');
      params.push(Math.trunc(fromMs));
    }
    if (Number.isFinite(toMs)) {
      clauses.push('completed_at_ms <= ?');
      params.push(Math.trunc(toMs));
    }
    if (typeof cursor === 'string' && cursor.includes(':')) {
      const sep = cursor.indexOf(':');
      const cursorMs = Number(cursor.slice(0, sep));
      const cursorUid = cursor.slice(sep + 1);
      if (Number.isFinite(cursorMs) && cursorUid) {
        clauses.push('(completed_at_ms < ? OR (completed_at_ms = ? AND turn_uid < ?))');
        params.push(Math.trunc(cursorMs), Math.trunc(cursorMs), cursorUid);
      }
    }
    if (includeAutomation !== true) {
      clauses.push(STATS_MODEL_SQL);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const pageLimit = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
    const rows = this.db
      .prepare(`SELECT * FROM turns ${whereSql} ORDER BY completed_at_ms DESC, turn_uid DESC LIMIT ?`)
      .all(...params, pageLimit + 1);
    const hasMore = rows.length > pageLimit;
    const pageRows = hasMore ? rows.slice(0, pageLimit) : rows;
    const enriched = this.batchEnrichRows(pageRows);
    const last = pageRows[pageRows.length - 1];
    return {
      turns: enriched,
      nextCursor: hasMore && last ? `${last.completed_at_ms}:${last.turn_uid}` : null,
    };
  }

  getUnpricedModels({ limit = 50 } = {}) {
    this.ensureRollupsReady();
    const safeLimit = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
    return this.db
      .prepare(
        `SELECT tool, model, COUNT(*) AS turnCount,
                COALESCE(SUM(total_input_tokens + output_tokens), 0) AS totalTokens,
                MAX(completed_at_ms) AS lastSeenAtMs
         FROM turns
         WHERE cached_cost_priced = 0
           AND model IS NOT NULL
           AND TRIM(model) != ''
           AND LOWER(TRIM(model)) != 'unknown'
           AND ${STATS_MODEL_SQL}
         GROUP BY tool, model
         ORDER BY turnCount DESC, totalTokens DESC
         LIMIT ?`
      )
      .all(safeLimit)
      .map((r) => ({
        tool: r.tool,
        model: r.model,
        turnCount: Number(r.turnCount) || 0,
        totalTokens: Number(r.totalTokens) || 0,
        lastSeenAtMs: Number(r.lastSeenAtMs) || 0,
      }));
  }

  getTurnsByUid(turnUids) {
    return this._measureSqliteOperation(
      'getTurnsByUid',
      () => this._getTurnsByUidInternal(turnUids),
      (result) => ({ rows: Array.isArray(result) ? result.length : 0 })
    );
  }

  _getTurnsByUidInternal(turnUids, { cache = true } = {}) {
    if (!Array.isArray(turnUids) || turnUids.length === 0) return [];
    // Same write-generation memoization as getRecentTurns: CDP pushes re-fetch the same uid
    // list every few seconds while the underlying rows rarely change.
    const useCache = cache !== false && turnUids.length <= TURNS_BY_UID_CACHE_MAX_ROWS;
    const cacheKey = useCache
      ? JSON.stringify([this.writeGeneration, this.getPricingVersionTag(), turnUids])
      : null;
    if (useCache) {
      const cached = getBoundedCache(this._turnsByUidCache, cacheKey);
      if (cached) return cached;
    }
    const rowByUid = new Map();
    const chunkSize = 500;
    for (let i = 0; i < turnUids.length; i += chunkSize) {
      const chunk = turnUids.slice(i, i + chunkSize).filter(Boolean);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`SELECT * FROM turns WHERE turn_uid IN (${placeholders})`)
        .all(...chunk);
      for (const r of rows) rowByUid.set(r.turn_uid, r);
    }
    const orderedRows = turnUids.map((uid) => rowByUid.get(uid)).filter(Boolean);
    const enriched = this.batchEnrichRows(orderedRows);
    if (useCache && enriched.length <= TURNS_BY_UID_CACHE_MAX_ROWS) {
      setBoundedCache(this._turnsByUidCache, cacheKey, enriched, TURNS_BY_UID_CACHE_MAX_ENTRIES);
    }
    return enriched;
  }

  /**
   * Aggregate recent sessions grouped by (tool, session_id) ordered by MAX(completed_at_ms) DESC.
   * @param {{ tool?: string | null, limit?: number, nowMs?: number, sessionTitles?: Map<string, { title?: string | null, workspacePath?: string | null, updatedAtMs?: number | null }> | null, enabledTools?: Record<string, boolean> | null }} [opts]
   */
  getRecentSessions(...args) {
    return this._measureSqliteOperation(
      'getRecentSessions',
      () => this._getRecentSessionsInternal(...args),
      (result) => ({ rows: Array.isArray(result) ? result.length : 0 })
    );
  }

  _getRecentSessionsInternal({
    tool = null,
    limit = 5,
    nowMs = Date.now(),
    sessionTitles = null,
    enabledTools = null,
  } = {}) {
    const effectiveTool =
      typeof tool === 'string' && tool.trim() && tool.trim() !== 'all' ? tool.trim() : null;
    const resolvedLimit = Math.min(100, Math.max(1, Math.round(Number(limit) || 5)));

    const disabledTools =
      !effectiveTool && enabledTools && typeof enabledTools === 'object'
        ? Object.entries(enabledTools)
            .filter(([, enabled]) => enabled === false)
            .map(([k]) => k)
            .sort()
        : [];
    const titleMap = sessionTitles instanceof Map ? sessionTitles : null;
    const parentEdges = [];
    if (titleMap) {
      for (const [sid, entry] of titleMap.entries()) {
        if (typeof entry?.parentSessionId === 'string' && entry.parentSessionId.trim()) {
          parentEdges.push(`${sid}->${entry.parentSessionId.trim()}`);
        }
      }
    }
    const parentEdgeCount = parentEdges.length;
    const parentEdgeSig = parentEdgeCount > 0 ? parentEdges.sort().join('|') : '0';

    const resolveRootSessionId = (sTool, sid) => {
      if (sTool !== 'antigravity' || !titleMap || parentEdgeCount === 0) return sid;
      let cur = sid;
      const visited = new Set([cur]);
      while (true) {
        const entry = titleMap.get(cur);
        const parent =
          typeof entry?.parentSessionId === 'string' && entry.parentSessionId.trim()
            ? entry.parentSessionId.trim()
            : null;
        if (!parent || visited.has(parent)) break;
        visited.add(parent);
        cur = parent;
      }
      return cur;
    };

    const pricingVer = this.getPricingVersionTag();
    const cacheKey = `${this.writeGeneration}|${pricingVer}|${effectiveTool || ''}|${resolvedLimit}|${disabledTools.join(',')}|${parentEdgeSig}`;

    const applyOverlay = (baseItems) => {
      return baseItems.map((item) => {
        const titleEntry = titleMap ? titleMap.get(item.sessionId) || null : null;
        const workspacePath =
          item.latestWorkspacePath || normalizeWorkspacePath(titleEntry?.workspacePath) || null;
        const title =
          truncateSessionTitle(titleEntry?.title, 80) ||
          truncateSessionTitle(item.firstReplyPreview, 60) ||
          workspaceBasename(workspacePath) ||
          shortSessionId(item.sessionId);

        const titleUpdatedAtMs =
          typeof titleEntry?.updatedAtMs === 'number' && Number.isFinite(titleEntry.updatedAtMs)
            ? titleEntry.updatedAtMs
            : null;
        const effectiveActiveAtMs =
          titleUpdatedAtMs !== null ? Math.max(item.lastActiveAtMs, titleUpdatedAtMs) : item.lastActiveAtMs;
        const isActive = effectiveActiveAtMs > 0 && nowMs - effectiveActiveAtMs <= ACTIVE_SESSION_WINDOW_MS;

        const out = {
          sessionId: item.sessionId,
          tool: item.tool,
          title,
          workspacePath,
          model: item.model,
          modelCount: item.modelCount,
          totalTokens: item.totalTokens,
          thinkingTokens: item.thinkingTokens,
          avgTps: item.avgTps,
          estimatedCostUsd: item.estimatedCostUsd,
          turnCount: item.turnCount,
          lastActiveAtMs: item.lastActiveAtMs,
          isActive,
        };
        if (item.subagentCount > 0) {
          out.subagentCount = item.subagentCount;
        }
        return out;
      });
    };

    const cached = this._recentSessionsCache.get(cacheKey);
    // Base items derive only from turns rows and parent edges — both already covered by the
    // writeGeneration / parentEdgeSig key parts — while the time-dependent bits (isActive,
    // titles) are re-applied per call in applyOverlay. The TTL is a safety rail against
    // invalidation bugs, not a correctness requirement, so it can be generous: usage polls
    // arrive every 30-45s and a 15s TTL was guaranteeing a miss on every single call.
    if (
      cached &&
      Math.abs(nowMs - cached.nowMs) < RECENT_SESSIONS_CACHE_TTL_MS
    ) {
      return applyOverlay(cached.items);
    }

    this.ensureRollupsReady();

    const clauses = [];
    const params = [];
    if (effectiveTool) {
      clauses.push('tool = ?');
      params.push(effectiveTool);
    } else if (disabledTools.length > 0) {
      clauses.push(`tool NOT IN (${disabledTools.map(() => '?').join(', ')})`);
      params.push(...disabledTools);
    }
    clauses.push(STATS_MODEL_SQL);
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const scanLimit = parentEdgeCount > 0 ? Math.max(resolvedLimit * 40, 200) : resolvedLimit;
    const rawGrouped = this.db
      .prepare(
        `SELECT tool, session_id, MAX(completed_at_ms) AS last_active_at_ms
         FROM turns
         ${whereSql}
         GROUP BY tool, session_id
         ORDER BY last_active_at_ms DESC
         LIMIT ?`
      )
      .all(...params, scanLimit);

    if (rawGrouped.length === 0) {
      setBoundedCache(this._recentSessionsCache, cacheKey, { nowMs, items: [] }, 32);
      return [];
    }

    const mergedMap = new Map();
    for (const r of rawGrouped) {
      const rootId = resolveRootSessionId(r.tool, r.session_id);
      const key = `${r.tool}\0${rootId}`;
      const ts = Number(r.last_active_at_ms) || 0;
      let group = mergedMap.get(key);
      if (!group) {
        group = {
          tool: r.tool,
          session_id: rootId,
          last_active_at_ms: ts,
          memberIds: new Set([rootId]),
        };
        mergedMap.set(key, group);
      } else if (ts > group.last_active_at_ms) {
        group.last_active_at_ms = ts;
      }
      group.memberIds.add(r.session_id);
    }

    const grouped = Array.from(mergedMap.values())
      .sort((a, b) => b.last_active_at_ms - a.last_active_at_ms)
      .slice(0, resolvedLimit);

    if (parentEdgeCount > 0 && titleMap) {
      const agGroupsByRoot = new Map();
      for (const g of grouped) {
        if (g.tool === 'antigravity') agGroupsByRoot.set(g.session_id, g);
      }
      if (agGroupsByRoot.size > 0) {
        for (const candidateId of titleMap.keys()) {
          const rootId = resolveRootSessionId('antigravity', candidateId);
          const g = agGroupsByRoot.get(rootId);
          if (g) {
            g.memberIds.add(candidateId);
          }
        }
      }
    }

    const queryPairs = [];
    for (const g of grouped) {
      for (const memberId of g.memberIds) {
        queryPairs.push([g.tool, memberId]);
      }
    }
    const turnRows = [];
    const pairChunkSize = 100;
    for (let i = 0; i < queryPairs.length; i += pairChunkSize) {
      const chunk = queryPairs.slice(i, i + pairChunkSize);
      const pairClauses = chunk.map(() => `(tool = ? AND session_id = ?)`).join(' OR ');
      const pairParams = chunk.flat();
      const rows = this.db
        .prepare(
          `SELECT
            tool, host, session_id, model, workspace_path, completed_at_ms,
            call_count, total_input_tokens, uncached_input_tokens,
            cache_read_tokens, cache_write_tokens, output_tokens, timed_output_tokens,
            thinking_tokens, tps, reply_preview,
            cached_cost_usd, cached_savings_usd, cached_cost_priced, cached_cost_partial
           FROM turns
           WHERE (${pairClauses}) AND (model IS NULL OR model NOT LIKE 'grok-bot%')
           ORDER BY completed_at_ms ASC, rowid ASC`
        )
        .all(...pairParams);
      turnRows.push(...rows);
    }

    const rowsByKey = new Map();
    for (const r of turnRows) {
      const rootId = resolveRootSessionId(r.tool, r.session_id);
      const key = `${r.tool}\0${rootId}`;
      let list = rowsByKey.get(key);
      if (!list) {
        list = [];
        rowsByKey.set(key, list);
      }
      list.push(r);
    }

    const baseItems = grouped.map((g) => {
      const sTool = g.tool;
      const sessionId = g.session_id;
      const sessionRows = rowsByKey.get(`${sTool}\0${sessionId}`) || [];
      const acc = createUsageAccumulator();
      const nonUnknownModels = new Set();
      const subagentSet = new Set();
      let latestKnownModel = null;
      let rootReplyPreview = null;
      let fallbackReplyPreview = null;
      let latestWorkspacePath = null;
      let lastActiveAtMs = Number(g.last_active_at_ms) || 0;

      for (const row of sessionRows) {
        addCachedRowToAccumulator(acc, row);
        if (row.session_id !== sessionId) {
          subagentSet.add(row.session_id);
        }
        const ts = Number(row.completed_at_ms) || 0;
        if (ts > lastActiveAtMs) lastActiveAtMs = ts;
        const m = typeof row.model === 'string' ? row.model.trim() : '';
        if (m && m !== 'unknown') {
          nonUnknownModels.add(m);
          latestKnownModel = m;
        }
        if (typeof row.reply_preview === 'string' && row.reply_preview.trim()) {
          if (row.session_id === sessionId && !rootReplyPreview) {
            rootReplyPreview = row.reply_preview.trim();
          } else if (!fallbackReplyPreview) {
            fallbackReplyPreview = row.reply_preview.trim();
          }
        }
        const ws = normalizeWorkspacePath(row.workspace_path);
        if (ws) latestWorkspacePath = ws;
      }

      const fin = finalizeAccumulator(acc);
      return {
        sessionId,
        tool: sTool,
        firstReplyPreview: rootReplyPreview || fallbackReplyPreview,
        latestWorkspacePath,
        model: latestKnownModel,
        modelCount: nonUnknownModels.size,
        subagentCount: subagentSet.size,
        totalTokens: fin.totalTokens,
        thinkingTokens: fin.thinkingTokens,
        avgTps: fin.avgTps,
        estimatedCostUsd: fin.estimatedCostUsd,
        turnCount: fin.turnCount,
        lastActiveAtMs,
      };
    });

    setBoundedCache(this._recentSessionsCache, cacheKey, { nowMs, items: baseItems }, 32);
    return applyOverlay(baseItems);
  }

  /**
   * Match turn for an IDE window strictly scoped by tool when `tool` is provided.
   * Only falls back across tools when `tool` is omitted.
   */
  getMatchForIde(...args) {
    return this._measureSqliteOperation(
      'getMatchForIde',
      () => this._getMatchForIdeInternal(...args),
      (result) => ({ rows: result ? 1 : 0 })
    );
  }

  _getMatchForIdeInternal({ tool = null, workspacePath = null, workspaceHash = null } = {}) {
    if (tool) {
      if (workspacePath) {
        const r = this.matchToolWsStmt.get(tool, workspacePath);
        if (r) return this.rowToTurn(r);
      }
      if (workspaceHash) {
        const r = this.matchToolHashStmt.get(tool, workspaceHash);
        if (r) return this.rowToTurn(r);
      }
      const r = this.matchToolStmt.get(tool);
      return r ? this.rowToTurn(r) : null;
    }

    if (workspacePath) {
      const r = this.matchAnyWsStmt.get(workspacePath);
      if (r) return this.rowToTurn(r);
    }
    if (workspaceHash) {
      const r = this.matchAnyHashStmt.get(workspaceHash);
      if (r) return this.rowToTurn(r);
    }
    return this._getRecentTurnsInternal(1)[0] || null;
  }

  getTodaySummary(nowMs = Date.now(), tool = null, enabledTools = null) {
    this.ensureRollupsReady();
    const todayKey = toLocalDateKey(nowMs);
    const rollupRows = tool
      ? this.db
          .prepare(
            `SELECT tool, turn_count, call_count, total_input_tokens, uncached_input_tokens,
                    cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
                    tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
                    priced_turn_count, unpriced_turn_count
             FROM daily_rollup
             WHERE tool = ? AND local_day = ? AND model NOT LIKE 'grok-bot%'`
          )
          .all(tool, todayKey)
      : this.db
          .prepare(
            `SELECT tool, turn_count, call_count, total_input_tokens, uncached_input_tokens,
                    cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
                    tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
                    priced_turn_count, unpriced_turn_count
             FROM daily_rollup
             WHERE local_day = ? AND model NOT LIKE 'grok-bot%'`
          )
          .all(todayKey);
    const rows =
      !tool && enabledTools ? rollupRows.filter((r) => enabledTools[r.tool] !== false) : rollupRows;
    const acc = createUsageAccumulator();
    for (const row of rows) {
      addRollupToAccumulator(acc, row);
    }
    return finalizeAccumulator(acc);
  }

  /**
   * Aggregate usage, cost, and cache savings over `days` local calendar days (0 or 'all' = all history).
   * @param {{ days?: number | string | null, tool?: string | null, nowMs?: number, quotasByTool?: Record<string, any> | null, enabledTools?: Record<string, boolean> | null, externalData?: any, sessionTitles?: Map<string, any> | null }} [opts]
   */
  getUsageSummary(...args) {
    return this._measureSqliteOperation(
      'getUsageSummary',
      () => this._getUsageSummaryInternal(...args),
      () => ({})
    );
  }

  _getUsageSummaryInternal({
    days = 7,
    tool = null,
    nowMs = Date.now(),
    quotasByTool = null,
    enabledTools = null,
    externalData = null,
    sessionTitles = null,
  } = {}) {
    const todayStartMs = startOfLocalDayMs(nowMs);
    const parsedDays = Number(days);
    const resolvedDays =
      days === 'all' || days === 0 || days === '0' || days === null
        ? 0
        : Number.isFinite(parsedDays) && parsedDays > 0
          ? Math.min(36500, Math.max(1, Math.round(parsedDays)))
          : 7;

    this.ensureRollupsReady();

    const enabledKey = buildEnabledToolsKey(enabledTools);
    const pricingVer = this.getPricingVersionTag();
    const localDayKey = toLocalDateKey(nowMs);
    const minuteBucket = Math.floor(nowMs / 60_000);
    // Base historical aggregates (today/totals/byTool/byModel/byProject/byWorkspace/daily) only
    // change when DB rows change, pricing changes, or the local calendar day rolls over — keep
    // them out of the per-minute cache bucket so all-history scans are not repeated every minute.
    const baseCacheKey = `${this.writeGeneration}|${pricingVer}|${localDayKey}|${resolvedDays}|${tool || ''}|${enabledKey}`;
    const cardsCacheKey = `${this.writeGeneration}|${pricingVer}|${localDayKey}|${minuteBucket}|${enabledKey}`;

    let customRatesLoaded = false;
    let customRatesCache = null;
    const getCustomRates = () => {
      if (!customRatesLoaded) {
        customRatesCache = this.customPricingPath ? loadCustomPricing(this.customPricingPath) : null;
        customRatesLoaded = true;
      }
      return customRatesCache;
    };

    const overlayQuotas = (base, cards) => {
      const overlaidCards = {};
      for (const [k, card] of Object.entries(cards)) {
        const q = quotasByTool?.[k] || null;
        const recentSessions =
          k === 'all'
            ? this._getRecentSessionsInternal({
                tool: null,
                limit: 5,
                nowMs,
                sessionTitles,
                enabledTools,
              })
            : CARD_TOOL_KEYS.includes(k)
              ? this._getRecentSessionsInternal({
                  tool: k,
                  limit: 5,
                  nowMs,
                  sessionTitles,
                })
              : Array.isArray(card.recentSessions)
                ? card.recentSessions
                : [];
        overlaidCards[k] = {
          ...card,
          accountEmail: q?.accountEmail ?? null,
          planTitle: q?.planTitle ?? null,
          quotaWindows: Array.isArray(q?.quotaWindows) ? q.quotaWindows : [],
          resetCreditsText: q?.resetCreditsText ?? null,
          quotaHint: q?.quotaHint ?? null,
          stale: q?.stale === true,
          ...(Array.isArray(q?.accounts) && q.accounts.length > 0 ? { accounts: q.accounts } : {}),
          recentSessions,
        };
      }
      if (externalData && typeof externalData === 'object') {
        if (externalData.cards && typeof externalData.cards === 'object') {
          for (const [extKey, extCard] of Object.entries(externalData.cards)) {
            overlaidCards[extKey] = extCard;
          }
        }
        if (
          overlaidCards.all &&
          Array.isArray(externalData.overviewWindows) &&
          externalData.overviewWindows.length > 0
        ) {
          overlaidCards.all = {
            ...overlaidCards.all,
            quotaWindows: [
              ...(overlaidCards.all.quotaWindows || []),
              ...externalData.overviewWindows,
            ],
          };
        }
        if (overlaidCards.all && Number(externalData.activeAccounts) > 0) {
          const builtInCountMatch = String(overlaidCards.all.accountEmail || '').match(/^(\d+)/);
          const builtInCount = builtInCountMatch ? Number(builtInCountMatch[1]) : 0;
          const totalCount = builtInCount + Number(externalData.activeAccounts);
          overlaidCards.all = {
            ...overlaidCards.all,
            accountEmail: `${totalCount} 个已登录账号`,
          };
        }
      }
      return {
        ...base,
        generatedAtMs: nowMs,
        cards: overlaidCards,
        ...(externalData
          ? {
              externalProviders: Array.isArray(externalData.providers) ? externalData.providers : [],
              providersDir: externalData.providersDir || null,
            }
          : {}),
      };
    };

    const getCards = () => {
      let cards = this._cardsCache.get(cardsCacheKey);
      if (!cards) {
        cards = this.buildCardsByTool(nowMs, getCustomRates(), null, enabledTools);
        setBoundedCache(this._cardsCache, cardsCacheKey, cards, 8);
      }
      return cards;
    };

    const cached = this._usageBaseCache.get(baseCacheKey);
    if (cached) {
      return overlayQuotas(cached, getCards());
    }

    let sinceMs = 0;
    let sinceDayKey = null;
    if (resolvedDays > 0) {
      const nowDate = new Date(nowMs);
      sinceMs = new Date(
        nowDate.getFullYear(),
        nowDate.getMonth(),
        nowDate.getDate() - (resolvedDays - 1)
      ).getTime();
      sinceDayKey = toLocalDateKey(sinceMs);
    }

    const rollupRows = tool
      ? sinceDayKey
        ? this.db
            .prepare(
              `SELECT * FROM daily_rollup WHERE tool = ? AND local_day >= ? ORDER BY local_day ASC`
            )
            .all(tool, sinceDayKey)
        : this.db
            .prepare(`SELECT * FROM daily_rollup WHERE tool = ? ORDER BY local_day ASC`)
            .all(tool)
      : sinceDayKey
        ? this.db
            .prepare(`SELECT * FROM daily_rollup WHERE local_day >= ? ORDER BY local_day ASC`)
            .all(sinceDayKey)
        : this.db.prepare(`SELECT * FROM daily_rollup ORDER BY local_day ASC`).all();
    const statsRows = rollupRows.filter((r) => !isStatsExcludedModel(r.model));
    const rows =
      !tool && enabledTools ? statsRows.filter((r) => enabledTools[r.tool] !== false) : statsRows;

    const totalsAcc = createUsageAccumulator();
    const todayAcc = createUsageAccumulator();
    const toolMap = new Map();
    const modelMap = new Map();
    const projectMap = new Map();
    const workspaceMap = new Map();
    const dailyMap = new Map();

    if (resolvedDays >= 1 && resolvedDays <= 90) {
      const nowDate = new Date(nowMs);
      for (let i = resolvedDays - 1; i >= 0; i -= 1) {
        const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - i);
        const key = toLocalDateKey(d.getTime());
        dailyMap.set(key, createUsageAccumulator());
      }
    }

    for (const row of rows) {
      addRollupToAccumulator(totalsAcc, row);
      if (row.local_day === localDayKey) {
        addRollupToAccumulator(todayAcc, row);
      }

      const tKey = row.tool;
      if (!toolMap.has(tKey)) toolMap.set(tKey, createUsageAccumulator());
      addRollupToAccumulator(toolMap.get(tKey), row);

      const mName = row.model || 'unknown';
      const mKey = `${tKey}\0${mName}`;
      if (!modelMap.has(mKey)) {
        modelMap.set(mKey, { tool: tKey, model: mName, acc: createUsageAccumulator() });
      }
      addRollupToAccumulator(modelMap.get(mKey).acc, row);

      const rawWs = typeof row.workspace_path === 'string' ? row.workspace_path.trim() : '';
      const projKey = rawWs || '__independent__';
      if (!projectMap.has(projKey)) {
        const name = rawWs ? (rawWs.split('/').filter(Boolean).pop() || rawWs) : '独立对话';
        projectMap.set(projKey, {
          name,
          path: rawWs || '未绑定工作区目录',
          acc: createUsageAccumulator(),
        });
      }
      addRollupToAccumulator(projectMap.get(projKey).acc, row);

      const normWs = normalizeWorkspacePath(row.workspace_path);
      const wsKey = normWs || UNBOUND_WORKSPACE_LABEL;
      if (!workspaceMap.has(wsKey)) {
        workspaceMap.set(wsKey, {
          workspacePath: wsKey,
          workspaceName: normWs ? workspaceBasename(normWs) : UNBOUND_WORKSPACE_LABEL,
          acc: createUsageAccumulator(),
          tools: new Set(),
        });
      }
      const wsEntry = workspaceMap.get(wsKey);
      addRollupToAccumulator(wsEntry.acc, row);
      if (tKey) wsEntry.tools.add(tKey);

      const dayKey = row.local_day;
      if (!dailyMap.has(dayKey)) dailyMap.set(dayKey, createUsageAccumulator());
      addRollupToAccumulator(dailyMap.get(dayKey), row);
    }

    const totals = finalizeAccumulator(totalsAcc);
    const today = resolvedDays === 1 ? totals : finalizeAccumulator(todayAcc);

    const byTool = Array.from(toolMap.entries())
      .map(([tKey, acc]) => {
        const stats = finalizeAccumulator(acc);
        return {
          tool: tKey,
          toolLabel: TOOL_LABELS[tKey] || tKey,
          sharePct:
            totals.totalTokens > 0
              ? Number(((stats.totalTokens / totals.totalTokens) * 100).toFixed(1))
              : 0,
          ...stats,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byModel = Array.from(modelMap.values())
      .map(({ tool: tKey, model, acc }) => {
        const stats = finalizeAccumulator(acc);
        return {
          tool: tKey,
          toolLabel: TOOL_LABELS[tKey] || tKey,
          model,
          priced: stats.pricedTurnCount > 0,
          sharePct:
            totals.totalTokens > 0
              ? Number(((stats.totalTokens / totals.totalTokens) * 100).toFixed(1))
              : 0,
          ...stats,
        };
      })
      .sort(
        (a, b) =>
          (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
      );

    const byProject = Array.from(projectMap.values())
      .map(({ name, path, acc }) => {
        const stats = finalizeAccumulator(acc);
        return {
          name,
          path,
          sharePct:
            totals.totalTokens > 0
              ? Number(((stats.totalTokens / totals.totalTokens) * 100).toFixed(1))
              : 0,
          ...stats,
        };
      })
      .sort(
        (a, b) =>
          (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
      );

    const totalWindowCost =
      typeof totals.estimatedCostUsd === 'number' &&
      Number.isFinite(totals.estimatedCostUsd) &&
      totals.estimatedCostUsd > 0
        ? totals.estimatedCostUsd
        : 0;
    const byWorkspace = Array.from(workspaceMap.values())
      .map(({ workspacePath, workspaceName, acc, tools }) => {
        const stats = finalizeAccumulator(acc);
        const sharePct =
          totalWindowCost > 0
            ? stats.estimatedCostUsd !== null && stats.estimatedCostUsd > 0
              ? Number(((stats.estimatedCostUsd / totalWindowCost) * 100).toFixed(1))
              : 0
            : totals.totalTokens > 0
              ? Number(((stats.totalTokens / totals.totalTokens) * 100).toFixed(1))
              : 0;
        return {
          workspacePath,
          workspaceName,
          turnCount: stats.turnCount,
          totalTokens: stats.totalTokens,
          thinkingTokens: stats.thinkingTokens,
          outputTokens: stats.outputTokens,
          estimatedCostUsd: stats.estimatedCostUsd,
          sharePct,
          tools: Array.from(tools).sort(),
        };
      })
      .sort(
        (a, b) =>
          (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
      )
      .slice(0, 12);

    const daily = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, acc]) => ({
        date,
        ...finalizeAccumulator(acc),
      }));

    const baseResult = {
      days: resolvedDays,
      tool: tool || null,
      sinceMs,
      today,
      totals,
      byTool,
      byModel,
      byProject,
      byWorkspace,
      daily,
    };
    setBoundedCache(this._usageBaseCache, baseCacheKey, baseResult);
    return overlayQuotas(baseResult, getCards());
  }

  buildLatestTurnMetrics(rows, todayFin) {
    let latestTpsRow = null;
    let latestLocalRow = null;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (!latestLocalRow && r.host !== 'cursor-cloud') latestLocalRow = r;
      if (!latestTpsRow && typeof r.tps === 'number' && Number.isFinite(r.tps) && r.tps > 0) {
        latestTpsRow = r;
      }
      if (latestLocalRow && latestTpsRow) break;
    }
    const latestRow = latestTpsRow || latestLocalRow || (rows.length > 0 ? rows[rows.length - 1] : null);
    let tpsText = null;
    if (latestTpsRow && typeof latestTpsRow.tps === 'number' && latestTpsRow.tps > 0) {
      tpsText = formatTps(latestTpsRow.tps);
    } else if (todayFin && typeof todayFin.avgTps === 'number' && Number.isFinite(todayFin.avgTps) && todayFin.avgTps > 0) {
      tpsText = `均 ${formatTps(todayFin.avgTps)}`;
    }

    let cacheText = null;
    if (latestRow && Number(latestRow.cache_read_tokens) > 0 && Number(latestRow.total_input_tokens) > 0) {
      const cacheStr = formatCacheRate(latestRow.cache_read_tokens, latestRow.total_input_tokens);
      if (cacheStr !== '--') {
        cacheText = `缓存 ${cacheStr}`;
      }
    }

    const parts = [];
    if (tpsText) parts.push(tpsText.startsWith('均 ') ? `今日均速 ${tpsText.slice(2)}` : `最近速率 ${tpsText}`);
    if (cacheText) parts.push(cacheText);

    return {
      latestTpsText: tpsText,
      latestCacheText: cacheText,
      latestTurnSubline: parts.length > 0 ? parts.join(' · ') : null,
    };
  }

  buildCodexBarCardSnapshot(rows, nowMs = Date.now(), customRates = null, quotaInfo = null) {
    const todayStartMs = startOfLocalDayMs(nowMs);
    const nowDate = new Date(nowMs);
    const days30StartMs = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() - 29
    ).getTime();
    const monthStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();
    const weekMs = 7 * 86_400_000;

    const todayAcc = createUsageAccumulator();
    const days30Acc = createUsageAccumulator();
    const monthAcc = createUsageAccumulator();
    const windowAccs = [
      createUsageAccumulator(),
      createUsageAccumulator(),
      createUsageAccumulator(),
      createUsageAccumulator(),
    ];
    const dailyMap = new Map();
    for (let i = 29; i >= 0; i -= 1) {
      const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - i);
      const ms = d.getTime();
      dailyMap.set(toLocalDateKey(ms), {
        label: toZhMonthDay(ms),
        acc: createUsageAccumulator(),
        models: new Map(),
      });
    }
    const modelMap = new Map();
    const projectMap = new Map();

    for (const row of rows) {
      const ts = Number(row.completed_at_ms) || 0;
      if (ts >= todayStartMs) {
        addTurnToAccumulator(todayAcc, row, customRates);
      }
      if (ts >= monthStartMs && ts <= nowMs) {
        addTurnToAccumulator(monthAcc, row, customRates);
      }
      if (ts >= days30StartMs) {
        addTurnToAccumulator(days30Acc, row, customRates);
        const dayKey = toLocalDateKey(ts);
        const bucket = dailyMap.get(dayKey);
        const mName = row.model && row.model !== 'unknown' ? row.model : null;
        if (bucket) {
          addTurnToAccumulator(bucket.acc, row, customRates);
          if (mName) {
            if (!bucket.models.has(mName)) bucket.models.set(mName, createUsageAccumulator());
            addTurnToAccumulator(bucket.models.get(mName), row, customRates);
          }
        }

        if (mName) {
          if (!modelMap.has(mName)) modelMap.set(mName, createUsageAccumulator());
          addTurnToAccumulator(modelMap.get(mName), row, customRates);
        }

        const rawWs = typeof row.workspace_path === 'string' ? row.workspace_path.trim() : '';
        const projKey = rawWs || '__independent__';
        if (!projectMap.has(projKey)) {
          const name = rawWs ? (rawWs.split('/').filter(Boolean).pop() || rawWs) : '独立对话';
          projectMap.set(projKey, {
            name,
            path: rawWs || '未绑定工作区目录',
            acc: createUsageAccumulator(),
          });
        }
        addTurnToAccumulator(projectMap.get(projKey).acc, row, customRates);
      }
      if (ts <= nowMs) {
        const diff = Math.max(0, nowMs - ts);
        const idx = Math.floor(diff / weekMs);
        if (idx >= 0 && idx < 4) {
          addTurnToAccumulator(windowAccs[idx], row, customRates);
        }
      }
    }

    const todayFin = finalizeAccumulator(todayAcc);
    const days30Fin = finalizeAccumulator(days30Acc);
    const monthFin = finalizeAccumulator(monthAcc);
    const winFinals = windowAccs.map((a) => finalizeAccumulator(a));

    let topModel = null;
    let topScore = null;
    for (const [modelName, acc] of modelMap.entries()) {
      const fin = finalizeAccumulator(acc);
      const score = [fin.totalTokens, fin.turnCount, fin.estimatedCostUsd ?? -1];
      if (
        !topScore ||
        score[0] > topScore[0] ||
        (score[0] === topScore[0] && score[1] > topScore[1]) ||
        (score[0] === topScore[0] && score[1] === topScore[1] && score[2] > topScore[2])
      ) {
        topModel = modelName;
        topScore = score;
      }
    }

    const daily30 = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, { label, acc, models }]) => {
        const fin = finalizeAccumulator(acc);
        const dayModels = Array.from(models.entries())
          .map(([model, mAcc]) => {
            const mFin = finalizeAccumulator(mAcc);
            return {
              model,
              costUsd: mFin.estimatedCostUsd,
              totalTokens: mFin.totalTokens,
            };
          })
          .sort((a, b) => ((b.costUsd ?? -1) - (a.costUsd ?? -1)) || (b.totalTokens - a.totalTokens))
          .slice(0, 4);
        return {
          date,
          label,
          totalTokens: fin.totalTokens,
          costUsd: fin.estimatedCostUsd,
          turnCount: fin.turnCount,
          models: dayModels,
        };
      });

    const projects = Array.from(projectMap.values())
      .map(({ name, path, acc }) => {
        const fin = finalizeAccumulator(acc);
        return {
          name,
          path,
          costUsd: fin.estimatedCostUsd,
          totalTokens: fin.totalTokens,
          turnCount: fin.turnCount,
        };
      })
      .sort((a, b) => ((b.costUsd ?? -1) - (a.costUsd ?? -1)) || (b.totalTokens - a.totalTokens))
      .slice(0, 6);

    const recentWindows = winFinals.map((fin, idx) => {
      const endMs = nowMs - idx * weekMs;
      const startMs = endMs - weekMs;
      return {
        index: idx,
        title: CARD_WINDOW_TITLES[idx],
        rangeText: formatZhRange(startMs, endMs),
        costUsd: fin.estimatedCostUsd,
        totalTokens: fin.totalTokens,
        turnCount: fin.turnCount,
      };
    });

    const latestMetrics = this.buildLatestTurnMetrics(rows, todayFin);

    return {
      accountEmail: quotaInfo?.accountEmail ?? null,
      planTitle: quotaInfo?.planTitle ?? null,
      quotaWindows: Array.isArray(quotaInfo?.quotaWindows) ? quotaInfo.quotaWindows : [],
      resetCreditsText: quotaInfo?.resetCreditsText ?? null,
      quotaHint: quotaInfo?.quotaHint ?? null,
      ...(Array.isArray(quotaInfo?.accounts) && quotaInfo.accounts.length > 0 ? { accounts: quotaInfo.accounts } : {}),
      latestTpsText: latestMetrics.latestTpsText,
      latestCacheText: latestMetrics.latestCacheText,
      latestTurnSubline: latestMetrics.latestTurnSubline,
      today: {
        costUsd: todayFin.estimatedCostUsd,
        totalTokens: todayFin.totalTokens,
        totalInputTokens: todayFin.totalInputTokens,
        outputTokens: todayFin.outputTokens,
        turnCount: todayFin.turnCount,
        callCount: todayFin.callCount,
        cacheRatePct: todayFin.cacheRatePct,
        avgTps: todayFin.avgTps,
        cacheSavingsUsd: todayFin.cacheSavingsUsd,
      },
      currentWindow: {
        costUsd: winFinals[0].estimatedCostUsd,
        totalTokens: winFinals[0].totalTokens,
        turnCount: winFinals[0].turnCount,
      },
      days30: {
        costUsd: days30Fin.estimatedCostUsd,
        totalTokens: days30Fin.totalTokens,
        turnCount: days30Fin.turnCount,
      },
      month: {
        costUsd: monthFin.estimatedCostUsd,
        totalTokens: monthFin.totalTokens,
        turnCount: monthFin.turnCount,
      },
      daily30,
      projects,
      recentWindows,
      recentSessions: [],
      topModel,
    };
  }

  _buildCardSnapshotFromRollups({
    rollupRows,
    monthRollupRows = rollupRows,
    windowAccs,
    latestRows,
    nowMs = Date.now(),
    quotaInfo = null,
  }) {
    const todayKey = toLocalDateKey(nowMs);
    const nowDate = new Date(nowMs);
    const weekMs = 7 * 86_400_000;

    const todayAcc = createUsageAccumulator();
    const days30Acc = createUsageAccumulator();
    const monthAcc = createUsageAccumulator();
    const dailyMap = new Map();
    for (let i = 29; i >= 0; i -= 1) {
      const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - i);
      const ms = d.getTime();
      dailyMap.set(toLocalDateKey(ms), {
        label: toZhMonthDay(ms),
        acc: createUsageAccumulator(),
        models: new Map(),
      });
    }
    const modelMap = new Map();
    const projectMap = new Map();

    for (const row of rollupRows) {
      if (row.local_day === todayKey) {
        addRollupToAccumulator(todayAcc, row);
      }
      addRollupToAccumulator(days30Acc, row);

      const bucket = dailyMap.get(row.local_day);
      const mName = row.model && row.model !== 'unknown' ? row.model : null;
      if (bucket) {
        addRollupToAccumulator(bucket.acc, row);
        if (mName) {
          if (!bucket.models.has(mName)) bucket.models.set(mName, createUsageAccumulator());
          addRollupToAccumulator(bucket.models.get(mName), row);
        }
      }
      if (mName) {
        if (!modelMap.has(mName)) modelMap.set(mName, createUsageAccumulator());
        addRollupToAccumulator(modelMap.get(mName), row);
      }
      const rawWs = typeof row.workspace_path === 'string' ? row.workspace_path.trim() : '';
      const projKey = rawWs || '__independent__';
      if (!projectMap.has(projKey)) {
        const name = rawWs ? (rawWs.split('/').filter(Boolean).pop() || rawWs) : '独立对话';
        projectMap.set(projKey, {
          name,
          path: rawWs || '未绑定工作区目录',
          acc: createUsageAccumulator(),
        });
      }
      addRollupToAccumulator(projectMap.get(projKey).acc, row);
    }
    for (const row of monthRollupRows) {
      if (row.local_day <= todayKey) addRollupToAccumulator(monthAcc, row);
    }

    const todayFin = finalizeAccumulator(todayAcc);
    const days30Fin = finalizeAccumulator(days30Acc);
    const monthFin = finalizeAccumulator(monthAcc);
    const winFinals = windowAccs.map((a) => finalizeAccumulator(a));

    let topModel = null;
    let topScore = null;
    for (const [modelName, acc] of modelMap.entries()) {
      const fin = finalizeAccumulator(acc);
      const score = [fin.totalTokens, fin.turnCount, fin.estimatedCostUsd ?? -1];
      if (
        !topScore ||
        score[0] > topScore[0] ||
        (score[0] === topScore[0] && score[1] > topScore[1]) ||
        (score[0] === topScore[0] && score[1] === topScore[1] && score[2] > topScore[2])
      ) {
        topModel = modelName;
        topScore = score;
      }
    }

    const daily30 = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, { label, acc, models }]) => {
        const fin = finalizeAccumulator(acc);
        const dayModels = Array.from(models.entries())
          .map(([model, mAcc]) => {
            const mFin = finalizeAccumulator(mAcc);
            return {
              model,
              costUsd: mFin.estimatedCostUsd,
              totalTokens: mFin.totalTokens,
            };
          })
          .sort((a, b) => ((b.costUsd ?? -1) - (a.costUsd ?? -1)) || (b.totalTokens - a.totalTokens))
          .slice(0, 4);
        return {
          date,
          label,
          totalTokens: fin.totalTokens,
          costUsd: fin.estimatedCostUsd,
          turnCount: fin.turnCount,
          models: dayModels,
        };
      });

    const projects = Array.from(projectMap.values())
      .map(({ name, path, acc }) => {
        const fin = finalizeAccumulator(acc);
        return {
          name,
          path,
          costUsd: fin.estimatedCostUsd,
          totalTokens: fin.totalTokens,
          turnCount: fin.turnCount,
        };
      })
      .sort((a, b) => ((b.costUsd ?? -1) - (a.costUsd ?? -1)) || (b.totalTokens - a.totalTokens))
      .slice(0, 6);

    const recentWindows = winFinals.map((fin, idx) => {
      const endMs = nowMs - idx * weekMs;
      const startMs = endMs - weekMs;
      return {
        index: idx,
        title: CARD_WINDOW_TITLES[idx],
        rangeText: formatZhRange(startMs, endMs),
        costUsd: fin.estimatedCostUsd,
        totalTokens: fin.totalTokens,
        turnCount: fin.turnCount,
      };
    });

    const latestMetrics = this.buildLatestTurnMetrics(latestRows, todayFin);

    return {
      accountEmail: quotaInfo?.accountEmail ?? null,
      planTitle: quotaInfo?.planTitle ?? null,
      quotaWindows: Array.isArray(quotaInfo?.quotaWindows) ? quotaInfo.quotaWindows : [],
      resetCreditsText: quotaInfo?.resetCreditsText ?? null,
      quotaHint: quotaInfo?.quotaHint ?? null,
      ...(Array.isArray(quotaInfo?.accounts) && quotaInfo.accounts.length > 0 ? { accounts: quotaInfo.accounts } : {}),
      latestTpsText: latestMetrics.latestTpsText,
      latestCacheText: latestMetrics.latestCacheText,
      latestTurnSubline: latestMetrics.latestTurnSubline,
      today: {
        costUsd: todayFin.estimatedCostUsd,
        totalTokens: todayFin.totalTokens,
        totalInputTokens: todayFin.totalInputTokens,
        outputTokens: todayFin.outputTokens,
        turnCount: todayFin.turnCount,
        callCount: todayFin.callCount,
        cacheRatePct: todayFin.cacheRatePct,
        avgTps: todayFin.avgTps,
        cacheSavingsUsd: todayFin.cacheSavingsUsd,
      },
      currentWindow: {
        costUsd: winFinals[0].estimatedCostUsd,
        totalTokens: winFinals[0].totalTokens,
        turnCount: winFinals[0].turnCount,
      },
      days30: {
        costUsd: days30Fin.estimatedCostUsd,
        totalTokens: days30Fin.totalTokens,
        turnCount: days30Fin.turnCount,
      },
      month: {
        costUsd: monthFin.estimatedCostUsd,
        totalTokens: monthFin.totalTokens,
        turnCount: monthFin.turnCount,
      },
      daily30,
      projects,
      recentWindows,
      recentSessions: [],
      topModel,
    };
  }

  buildCardsByTool(nowMs = Date.now(), _customRates = null, quotasByTool = null, enabledTools = null) {
    this.ensureRollupsReady(_customRates !== null ? _customRates : undefined);
    const nowDate = new Date(nowMs);
    const days30StartMs = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() - 29
    ).getTime();
    const days30StartKey = toLocalDateKey(days30StartMs);
    const monthStartKey = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-01`;
    const minMs = Math.min(days30StartMs, nowMs - 28 * 86_400_000);
    const winStartMs = nowMs - 28 * 86_400_000;

    const rollupRows = this.db
      .prepare(`SELECT * FROM daily_rollup WHERE local_day >= ? ORDER BY local_day ASC`)
      .all(days30StartKey);
    const monthRollupRows = this.db
      .prepare(`SELECT * FROM daily_rollup WHERE local_day >= ? AND local_day <= ? ORDER BY local_day ASC`)
      .all(monthStartKey, toLocalDateKey(nowMs));

    const statsRollupRows = rollupRows.filter((r) => !isStatsExcludedModel(r.model));
    const rollupsByTool = new Map(CARD_TOOL_KEYS.map((k) => [k, []]));
    const enabledRollups = [];
    for (const r of statsRollupRows) {
      if (rollupsByTool.has(r.tool)) rollupsByTool.get(r.tool).push(r);
      if (!enabledTools || enabledTools[r.tool] !== false) enabledRollups.push(r);
    }
    const monthRowsByTool = new Map(CARD_TOOL_KEYS.map((k) => [k, []]));
    const enabledMonthRows = [];
    for (const r of monthRollupRows) {
      if (isStatsExcludedModel(r.model)) continue;
      if (monthRowsByTool.has(r.tool)) monthRowsByTool.get(r.tool).push(r);
      if (!enabledTools || enabledTools[r.tool] !== false) enabledMonthRows.push(r);
    }

    const winRows = this.db
      .prepare(
        `SELECT
          tool,
          CAST((? - completed_at_ms) / 604800000 AS INTEGER) AS win_idx,
          COUNT(*) AS turn_count,
          COALESCE(SUM(MAX(1, call_count)), 0) AS call_count,
          COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(COALESCE(thinking_tokens, 0)), 0) AS thinking_tokens,
          COALESCE(SUM(CASE WHEN tps IS NOT NULL AND tps > 0 AND COALESCE(timed_output_tokens, output_tokens) > 0 THEN CAST(COALESCE(timed_output_tokens, output_tokens) AS REAL) ELSE 0.0 END), 0.0) AS tps_output_sum,
          COALESCE(SUM(CASE WHEN tps IS NOT NULL AND tps > 0 AND COALESCE(timed_output_tokens, output_tokens) > 0 THEN CAST(COALESCE(timed_output_tokens, output_tokens) AS REAL) / tps ELSE 0.0 END), 0.0) AS tps_duration_sec_sum,
          COALESCE(SUM(CASE WHEN cached_cost_priced = 1 THEN cached_cost_usd ELSE 0.0 END), 0.0) AS cost_usd_sum,
          COALESCE(SUM(CASE WHEN cached_cost_priced = 1 THEN cached_savings_usd ELSE 0.0 END), 0.0) AS savings_usd_sum,
          COALESCE(SUM(CASE WHEN cached_cost_priced = 1 THEN 1 ELSE 0 END), 0) AS priced_turn_count,
          COALESCE(SUM(CASE WHEN cached_cost_priced = 0 OR cached_cost_partial = 1 THEN 1 ELSE 0 END), 0) AS unpriced_turn_count
        FROM turns
        WHERE completed_at_ms >= ? AND completed_at_ms <= ?
          AND (model IS NULL OR model NOT LIKE 'grok-bot%')
        GROUP BY tool, win_idx
        HAVING win_idx >= 0 AND win_idx < 4`
      )
      .all(nowMs, winStartMs, nowMs);

    const makeWinAccs = () => [
      createUsageAccumulator(),
      createUsageAccumulator(),
      createUsageAccumulator(),
      createUsageAccumulator(),
    ];
    const winAccsByTool = new Map(CARD_TOOL_KEYS.map((k) => [k, makeWinAccs()]));
    const allWinAccs = makeWinAccs();
    for (const wr of winRows) {
      const idx = Number(wr.win_idx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= 4) continue;
      const toolAccs = winAccsByTool.get(wr.tool);
      if (toolAccs) addRollupToAccumulator(toolAccs[idx], wr);
      if (!enabledTools || enabledTools[wr.tool] !== false) {
        addRollupToAccumulator(allWinAccs[idx], wr);
      }
    }

    const latestTpsStmt = this.db.prepare(
      `SELECT tool, host, completed_at_ms, tps, cache_read_tokens, total_input_tokens, rowid AS _rid
       FROM turns WHERE tool = ? AND completed_at_ms >= ? AND tps > 0
         AND (model IS NULL OR model NOT LIKE 'grok-bot%')
       ORDER BY completed_at_ms DESC, rowid DESC LIMIT 1`
    );
    const latestLocalStmt = this.db.prepare(
      `SELECT tool, host, completed_at_ms, tps, cache_read_tokens, total_input_tokens, rowid AS _rid
       FROM turns WHERE tool = ? AND completed_at_ms >= ? AND host != 'cursor-cloud'
         AND (model IS NULL OR model NOT LIKE 'grok-bot%')
       ORDER BY completed_at_ms DESC, rowid DESC LIMIT 1`
    );
    const latestFallbackStmt = this.db.prepare(
      `SELECT tool, host, completed_at_ms, tps, cache_read_tokens, total_input_tokens, rowid AS _rid
       FROM turns WHERE tool = ? AND completed_at_ms >= ?
         AND (model IS NULL OR model NOT LIKE 'grok-bot%')
       ORDER BY completed_at_ms DESC, rowid DESC LIMIT 1`
    );

    const latestRowsByTool = new Map();
    const allLatestPool = [];
    for (const k of CARD_TOOL_KEYS) {
      const tRows = [];
      const rTps = latestTpsStmt.get(k, minMs);
      const rLoc = latestLocalStmt.get(k, minMs);
      if (rLoc) tRows.push(rLoc);
      if (rTps && (!rLoc || rTps._rid !== rLoc._rid)) tRows.push(rTps);
      if (tRows.length === 0) {
        const rFb = latestFallbackStmt.get(k, minMs);
        if (rFb) tRows.push(rFb);
      }
      tRows.sort((a, b) => (a.completed_at_ms - b.completed_at_ms) || (a._rid - b._rid));
      latestRowsByTool.set(k, tRows);
      if (!enabledTools || enabledTools[k] !== false) {
        allLatestPool.push(...tRows);
      }
    }
    allLatestPool.sort((a, b) => (a.completed_at_ms - b.completed_at_ms) || (a._rid - b._rid));

    const cards = {
      all: this._buildCardSnapshotFromRollups({
        rollupRows: enabledRollups,
        monthRollupRows: enabledMonthRows,
        windowAccs: allWinAccs,
        latestRows: allLatestPool,
        nowMs,
        quotaInfo: quotasByTool?.all || null,
      }),
    };
    for (const k of CARD_TOOL_KEYS) {
      const card = this._buildCardSnapshotFromRollups({
        rollupRows: rollupsByTool.get(k) || [],
        monthRollupRows: monthRowsByTool.get(k) || [],
        windowAccs: winAccsByTool.get(k),
        latestRows: latestRowsByTool.get(k) || [],
        nowMs,
        quotaInfo: quotasByTool?.[k] || null,
      });
      if (k === 'cursor') {
        const syncError = this.getMeta?.('cursor_history_sync_error_kind') || '';
        if (syncError === 'unauthorized' || syncError === 'no_credentials') {
          card.quotaHint = 'Cursor 登录态已过期，云端计费事件已停止同步，请重新登录';
        } else if (syncError && !card.quotaHint) {
          card.quotaHint = 'Cursor 云端计费事件同步失败，请检查网络或稍后刷新';
        }
      }
      cards[k] = card;
    }
    return cards;
  }

  getState(...args) {
    return this._measureSqliteOperation(
      'getState',
      () => this._getStateInternal(...args),
      (result) => ({ rows: Array.isArray(result?.recent) ? result.recent.length : 0 })
    );
  }

  _getStateInternal(limit = 20, enabledTools = null) {
    this.ensureRollupsReady();
    const enabledKey = buildEnabledToolsKey(enabledTools);
    const pricingVer = this.getPricingVersionTag();
    const nowMs = Date.now();
    const dayKey = toLocalDateKey(nowMs);
    const cacheKey = `${this.writeGeneration}|${pricingVer}|${dayKey}|${limit}|${enabledKey}`;
    const cached = this._stateCache.get(cacheKey);
    if (cached) {
      return { ...cached, updatedAtMs: nowMs };
    }
    const recent = this._getRecentTurnsInternal(limit);
    const state = {
      updatedAtMs: nowMs,
      latest: recent[0] || null,
      byTool: this.getLatestByTool(),
      todaySummary: this.getTodaySummary(nowMs, null, enabledTools),
      recent,
    };
    setBoundedCache(this._stateCache, cacheKey, state, 8);
    return state;
  }

  /**
   * Build structured daily/range thermal-receipt payload ("Day Card").
   */
  getReceiptData(...args) {
    return this._measureSqliteOperation(
      'getReceiptData',
      () => this._getReceiptDataInternal(...args),
      (result) => ({ rows: Array.isArray(result?.items) ? result.items.length : 0 })
    );
  }

  _getReceiptDataInternal({
    date = null,
    scope = 'day',
    tool = null,
    groupBy = 'model',
    enabledTools = null,
    nowMs = Date.now(),
  } = {}) {
    const range = parseLocalDateRange(date, scope, nowMs);
    const normalizedGroup = groupBy === 'tool' || groupBy === 'project' ? groupBy : 'model';
    const enabledKey = buildEnabledToolsKey(enabledTools);
    const pricingVer = this.getPricingVersionTag();
    const cacheKey = `${this.writeGeneration}|${pricingVer}|${range.date}|${range.scope}|${tool || ''}|${normalizedGroup}|${enabledKey}|${toLocalDateKey(nowMs)}`;
    this.ensureRollupsReady();
    const cached = this._receiptCache.get(cacheKey);
    if (cached) {
      return { ...cached, generatedAtMs: nowMs };
    }

    const rawRows = tool
      ? this.db
          .prepare(
            `SELECT tool, model, workspace_path, completed_at_ms, call_count,
                    total_input_tokens, uncached_input_tokens, cache_read_tokens,
                    cache_write_tokens, output_tokens, timed_output_tokens, thinking_tokens, tps,
                    cached_cost_usd, cached_savings_usd, cached_cost_priced, cached_cost_partial
             FROM turns
             WHERE tool = ? AND completed_at_ms >= ? AND completed_at_ms < ?
               AND (model IS NULL OR model NOT LIKE 'grok-bot%')
             ORDER BY completed_at_ms ASC`
          )
          .all(tool, range.startMs, range.endMs)
      : this.db
          .prepare(
            `SELECT tool, model, workspace_path, completed_at_ms, call_count,
                    total_input_tokens, uncached_input_tokens, cache_read_tokens,
                    cache_write_tokens, output_tokens, timed_output_tokens, thinking_tokens, tps,
                    cached_cost_usd, cached_savings_usd, cached_cost_priced, cached_cost_partial
             FROM turns
             WHERE completed_at_ms >= ? AND completed_at_ms < ?
               AND (model IS NULL OR model NOT LIKE 'grok-bot%')
             ORDER BY completed_at_ms ASC`
          )
          .all(range.startMs, range.endMs);
    const rows =
      !tool && enabledTools ? rawRows.filter((r) => enabledTools[r.tool] !== false) : rawRows;

    const totalsAcc = createUsageAccumulator();
    const itemMap = new Map();
    const agentMap = new Map();
    const projectMap = new Map();
    const modelCostMap = new Map();
    const toolSet = new Set();
    const hourlyCounts = new Array(24).fill(0);
    let firstTurnAtMs = null;
    let lastTurnAtMs = null;

    for (const row of rows) {
      const toolKey = typeof row.tool === 'string' && row.tool.trim() ? row.tool.trim() : 'unknown';
      addCachedRowToAccumulator(totalsAcc, row);
      toolSet.add(toolKey);
      const ts = Number(row.completed_at_ms) || 0;
      if (ts > 0 && Number.isFinite(ts)) {
        if (firstTurnAtMs === null || ts < firstTurnAtMs) firstTurnAtMs = ts;
        if (lastTurnAtMs === null || ts > lastTurnAtMs) lastTurnAtMs = ts;
        const hour = new Date(ts).getHours();
        if (Number.isInteger(hour) && hour >= 0 && hour < 24) {
          hourlyCounts[hour] += 1;
        }
      }

      const rawWs = typeof row.workspace_path === 'string' ? row.workspace_path.trim() : '';
      const projName = rawWs ? (rawWs.split('/').filter(Boolean).pop() || rawWs) : '独立对话';
      const projKey = rawWs || '__independent__';
      if (!projectMap.has(projKey)) {
        projectMap.set(projKey, { name: projName, path: rawWs || '未绑定工作区目录', acc: createUsageAccumulator() });
      }
      addCachedRowToAccumulator(projectMap.get(projKey).acc, row);

      const mName = typeof row.model === 'string' && row.model.trim() ? row.model.trim() : 'unknown';
      if (!modelCostMap.has(mName)) modelCostMap.set(mName, createUsageAccumulator());
      addCachedRowToAccumulator(modelCostMap.get(mName), row);

      if (!agentMap.has(toolKey)) {
        agentMap.set(toolKey, {
          tool: toolKey,
          label: String(TOOL_LABELS[toolKey] || toolKey).toUpperCase(),
          acc: createUsageAccumulator(),
          models: new Map(),
        });
      }
      const ag = agentMap.get(toolKey);
      addCachedRowToAccumulator(ag.acc, row);
      if (!ag.models.has(mName)) {
        ag.models.set(mName, { model: mName, label: mName.toUpperCase(), acc: createUsageAccumulator() });
      }
      addCachedRowToAccumulator(ag.models.get(mName).acc, row);

      let gKey;
      let gLabel;
      let gSublabel;
      let gTool = toolKey;
      if (normalizedGroup === 'tool') {
        gKey = toolKey;
        gLabel = TOOL_LABELS[toolKey] || toolKey;
        gSublabel = toolKey;
      } else if (normalizedGroup === 'project') {
        gKey = projKey;
        gLabel = projName;
        gSublabel = rawWs || '独立对话';
        gTool = null;
      } else {
        gKey = `${toolKey}\0${mName}`;
        gLabel = mName;
        gSublabel = TOOL_LABELS[toolKey] || toolKey;
      }
      if (!itemMap.has(gKey)) {
        itemMap.set(gKey, { id: gKey, label: gLabel, sublabel: gSublabel, tool: gTool, acc: createUsageAccumulator() });
      }
      addCachedRowToAccumulator(itemMap.get(gKey).acc, row);
    }

    const totalsBase = finalizeAccumulator(totalsAcc);
    const grossCostUsd =
      totalsBase.estimatedCostUsd !== null
        ? Number(((totalsBase.estimatedCostUsd || 0) + (totalsBase.cacheSavingsUsd || 0)).toFixed(4))
        : null;
    const totals = { ...totalsBase, grossCostUsd };

    const items = Array.from(itemMap.values())
      .map(({ id, label, sublabel, tool: itemTool, acc }) => {
        const stats = finalizeAccumulator(acc);
        const gross =
          stats.estimatedCostUsd !== null
            ? Number(((stats.estimatedCostUsd || 0) + (stats.cacheSavingsUsd || 0)).toFixed(4))
            : null;
        return {
          id,
          label,
          sublabel,
          tool: itemTool,
          priced: stats.pricedTurnCount > 0,
          sharePct:
            totals.totalTokens > 0
              ? Number(((stats.totalTokens / totals.totalTokens) * 100).toFixed(1))
              : 0,
          grossCostUsd: gross,
          ...stats,
        };
      })
      .sort(
        (a, b) =>
          (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
      );

    let peakHour = null;
    let peakCount = 0;
    for (let h = 0; h < 24; h += 1) {
      if (hourlyCounts[h] > peakCount) {
        peakCount = hourlyCounts[h];
        peakHour = `${String(h).padStart(2, '0')}:00`;
      }
    }

    const topProjEntry = Array.from(projectMap.values())
      .map((p) => ({ name: p.name, path: p.path, stats: finalizeAccumulator(p.acc) }))
      .sort((a, b) => (b.stats.estimatedCostUsd ?? -1) - (a.stats.estimatedCostUsd ?? -1) || b.stats.totalTokens - a.stats.totalTokens)[0];
    const topModelEntry = Array.from(modelCostMap.entries())
      .map(([m, acc]) => ({ model: m, stats: finalizeAccumulator(acc) }))
      .sort((a, b) => (b.stats.estimatedCostUsd ?? -1) - (a.stats.estimatedCostUsd ?? -1) || b.stats.totalTokens - a.stats.totalTokens)[0];

    // Also provide recent 90 days of active dates for Day Card navigation
    const since90Ms = nowMs - 90 * 86_400_000;
    const since90DayKey = toLocalDateKey(since90Ms);
    const histRollups = tool
      ? this.db
          .prepare(
            `SELECT local_day, tool, turn_count, call_count, total_input_tokens, uncached_input_tokens,
                    cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
                    tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
                    priced_turn_count, unpriced_turn_count
             FROM daily_rollup
             WHERE tool = ? AND local_day >= ? AND model NOT LIKE 'grok-bot%'
             ORDER BY local_day DESC`
          )
          .all(tool, since90DayKey)
      : this.db
          .prepare(
            `SELECT local_day, tool, turn_count, call_count, total_input_tokens, uncached_input_tokens,
                    cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
                    tps_output_sum, tps_duration_sec_sum, cost_usd_sum, savings_usd_sum,
                    priced_turn_count, unpriced_turn_count
             FROM daily_rollup
             WHERE local_day >= ? AND model NOT LIKE 'grok-bot%'
             ORDER BY local_day DESC`
          )
          .all(since90DayKey);
    const filteredHist =
      !tool && enabledTools ? histRollups.filter((r) => enabledTools[r.tool] !== false) : histRollups;
    const availMap = new Map();
    for (const r of filteredHist) {
      const dk = r.local_day;
      if (!availMap.has(dk)) availMap.set(dk, createUsageAccumulator());
      addRollupToAccumulator(availMap.get(dk), r);
    }
    const availableDates = Array.from(availMap.entries())
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([d, acc]) => {
        const s = finalizeAccumulator(acc);
        return {
          date: d,
          turnCount: s.turnCount,
          totalInputTokens: s.totalInputTokens,
          outputTokens: s.outputTokens,
          totalTokens: s.totalTokens,
          estimatedCostUsd: s.estimatedCostUsd,
          cacheSavingsUsd: s.cacheSavingsUsd,
        };
      });

    const agentBreakdown = Array.from(agentMap.values())
      .map((ag) => {
        const stats = finalizeAccumulator(ag.acc);
        const models = Array.from(ag.models.values())
          .map((m) => {
            const ms = finalizeAccumulator(m.acc);
            return {
              model: m.model,
              label: m.label,
              priced: ms.pricedTurnCount > 0,
              turnCount: ms.turnCount,
              callCount: ms.callCount,
              totalTokens: ms.totalTokens,
              estimatedCostUsd: ms.estimatedCostUsd,
            };
          })
          .sort(
            (a, b) =>
              (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
          );
        return {
          tool: ag.tool,
          label: ag.label,
          priced: stats.pricedTurnCount > 0,
          turnCount: stats.turnCount,
          callCount: stats.callCount,
          totalTokens: stats.totalTokens,
          estimatedCostUsd: stats.estimatedCostUsd,
          models,
        };
      })
      .sort(
        (a, b) =>
          (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || b.totalTokens - a.totalTokens
      );

    // Compute consecutive active streak ending on range.date (querying 365 days ending on range.date)
    const [ay, am, ad] = range.date.split('-').map(Number);
    const streakStartMs = new Date(ay, am - 1, ad - 365, 0, 0, 0, 0).getTime();
    const streakStartDayKey = toLocalDateKey(streakStartMs);
    const streakRows = tool
      ? this.db
          .prepare(
            `SELECT DISTINCT local_day, tool FROM daily_rollup WHERE tool = ? AND local_day >= ? AND local_day <= ? AND model NOT LIKE 'grok-bot%'`
          )
          .all(tool, streakStartDayKey, range.date)
      : this.db
          .prepare(
            `SELECT DISTINCT local_day, tool FROM daily_rollup WHERE local_day >= ? AND local_day <= ? AND model NOT LIKE 'grok-bot%'`
          )
          .all(streakStartDayKey, range.date);
    const filteredStreakRows =
      !tool && enabledTools ? streakRows.filter((r) => enabledTools[r.tool] !== false) : streakRows;
    const activeDateSet = new Set();
    for (const r of filteredStreakRows) {
      activeDateSet.add(r.local_day);
    }
    let streakDays = 0;
    for (let offset = 0; offset < 365; offset += 1) {
      const probe = new Date(ay, am - 1, ad - offset);
      const key = toLocalDateKey(probe.getTime());
      if (activeDateSet.has(key)) {
        streakDays += 1;
      } else {
        break;
      }
    }

    // Compute ratio vs recent 30 active days daily average spend
    const recent30Costs = availableDates
      .slice(0, 30)
      .map((d) => d.estimatedCostUsd)
      .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
    const dailyAvgUsd =
      recent30Costs.length > 0
        ? recent30Costs.reduce((sum, v) => sum + v, 0) / recent30Costs.length
        : null;
    const spanDays = range.scope === 'week' ? 7 : range.scope === 'month' ? 30 : 1;
    const currentPerDayUsd =
      typeof totals.estimatedCostUsd === 'number' && Number.isFinite(totals.estimatedCostUsd)
        ? totals.estimatedCostUsd / spanDays
        : null;
    const vsDailyAvgRatio =
      dailyAvgUsd && dailyAvgUsd > 0 && currentPerDayUsd !== null && currentPerDayUsd > 0
        ? Number((currentPerDayUsd / dailyAvgUsd).toFixed(1))
        : null;

    const compactDate = range.date.replace(/-/g, '');
    const receiptNo = `ATM-${compactDate}-${String(totals.turnCount).padStart(3, '0')}`;
    const receipt = {
      receiptNo,
      scope: range.scope,
      date: range.date,
      startDate: range.startDate,
      weekdayLabel: range.weekdayLabel,
      rangeLabel: range.rangeLabel,
      groupBy: normalizedGroup,
      toolFilter: tool || 'all',
      generatedAtMs: nowMs,
      activeTools: Array.from(toolSet),
      streakDays,
      vsDailyAvgRatio,
      totals,
      items,
      agentBreakdown,
      highlights: {
        firstTurnAtMs,
        lastTurnAtMs,
        peakHour,
        hourlyCounts,
        topProject: topProjEntry
          ? {
              name: topProjEntry.name,
              path: topProjEntry.path,
              costUsd: topProjEntry.stats.estimatedCostUsd,
              totalTokens: topProjEntry.stats.totalTokens,
            }
          : null,
        topModel: topModelEntry
          ? {
              model: topModelEntry.model,
              costUsd: topModelEntry.stats.estimatedCostUsd,
              totalTokens: topModelEntry.stats.totalTokens,
            }
          : null,
      },
      availableDates,
      barcodeSeed: `${receiptNo}:${totals.totalTokens}:${totals.estimatedCostUsd ?? 0}`,
    };
    receipt.punchlines = buildReceiptPunchlines(receipt);
    setBoundedCache(this._receiptCache, cacheKey, receipt);
    return receipt;
  }

  saveFingerprintRun(run) {
    const id = run.id || `fp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const createdAtMs = Number(run.createdAtMs) || Date.now();
    this.db
      .prepare(
        `INSERT INTO fingerprint_runs (
          id, created_at_ms, target_type, target_name, tool,
          requested_model, response_model, mode, verdict, score,
          js_distance, summary, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          verdict = excluded.verdict,
          score = excluded.score,
          js_distance = excluded.js_distance,
          summary = excluded.summary,
          details_json = excluded.details_json`
      )
      .run(
        id,
        createdAtMs,
        run.targetType || 'endpoint',
        run.targetName || 'unknown',
        run.tool || null,
        run.requestedModel || null,
        run.responseModel || null,
        run.mode || 'quick',
        run.verdict || 'unknown',
        typeof run.score === 'number' && Number.isFinite(run.score) ? Math.round(run.score) : null,
        typeof run.jsDistance === 'number' && Number.isFinite(run.jsDistance) ? run.jsDistance : null,
        run.summary || '',
        JSON.stringify(run.details || {})
      );
    return { ...run, id, createdAtMs };
  }

  listFingerprintRuns(limit = 30) {
    const parsedLimit = Math.trunc(Number(limit));
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(100, parsedLimit) : 30;
    const rows = this.db
      .prepare(`SELECT * FROM fingerprint_runs ORDER BY created_at_ms DESC LIMIT ?`)
      .all(safeLimit);
    return rows.map((r) => {
      let details = {};
      try {
        details = r.details_json ? JSON.parse(r.details_json) : {};
      } catch {}
      return {
        id: r.id,
        createdAtMs: r.created_at_ms,
        targetType: r.target_type,
        targetName: r.target_name,
        tool: r.tool || null,
        requestedModel: r.requested_model || null,
        responseModel: r.response_model || null,
        mode: r.mode,
        verdict: r.verdict,
        score: r.score !== null && r.score !== undefined ? Number(r.score) : null,
        jsDistance: r.js_distance !== null && r.js_distance !== undefined ? Number(r.js_distance) : null,
        summary: r.summary || '',
        details,
      };
    });
  }

  recordQuotaSnapshots(entries, nowMs = Date.now()) {
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    const latestStmt = this.db.prepare(
      `SELECT remaining_pct, reset_at_ms, captured_at_ms
       FROM quota_snapshots
       WHERE tool = ? AND account_key = ? AND window_id = ?
       ORDER BY captured_at_ms DESC LIMIT 1`
    );
    const insertStmt = this.db.prepare(
      `INSERT INTO quota_snapshots (
        tool, account_key, window_id, window_title, window_kind,
        remaining_pct, pace_pct, window_seconds, reset_at_ms, captured_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let inserted = 0;
    const MIN_INTERVAL_MS = 15 * 60_000;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        if (!e || !e.tool || !e.windowId || typeof e.remainingPct !== 'number' || !Number.isFinite(e.remainingPct)) {
          continue;
        }
        const tool = String(e.tool);
        const accountKey = String(e.accountKey || 'default');
        const windowId = String(e.windowId);
        const resetAtMs = typeof e.resetAtMs === 'number' && Number.isFinite(e.resetAtMs) ? Math.round(e.resetAtMs) : null;
        const latest = latestStmt.get(tool, accountKey, windowId);
        if (latest) {
          const sameReset = (latest.reset_at_ms ?? null) === resetAtMs;
          const pctDiff = Math.abs(Number(latest.remaining_pct) - e.remainingPct);
          if (sameReset && pctDiff < 1.0 && nowMs - Number(latest.captured_at_ms) < MIN_INTERVAL_MS) {
            continue;
          }
        }
        insertStmt.run(
          tool,
          accountKey,
          windowId,
          String(e.windowTitle || windowId),
          e.windowKind ? String(e.windowKind) : null,
          Number(e.remainingPct.toFixed(2)),
          typeof e.pacePct === 'number' && Number.isFinite(e.pacePct) ? Number(e.pacePct.toFixed(2)) : null,
          typeof e.windowSeconds === 'number' && e.windowSeconds > 0 ? Math.round(e.windowSeconds) : null,
          resetAtMs,
          Math.round(nowMs)
        );
        inserted += 1;
      }
      if (nowMs - this._lastQuotaPruneMs >= 3600_000) {
        this._lastQuotaPruneMs = nowMs;
        this.db.prepare(`DELETE FROM quota_snapshots WHERE captured_at_ms < ?`).run(Math.round(nowMs - 90 * 86_400_000));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  getQuotaHistory({ tool, accountKey = null, windowId = null, hours = 168, limit = 1500, nowMs = Date.now() } = {}) {
    if (!tool) return { tool: null, accountKey: null, hours, series: [], cycles: [] };
    const safeHours = Math.min(24 * 90, Math.max(1, Number(hours) || 168));
    const safeLimit = Math.min(5000, Math.max(10, Math.trunc(Number(limit) || 1500)));
    const sinceMs = Math.round(nowMs - safeHours * 3600_000);
    const clauses = ['tool = ?', 'captured_at_ms >= ?'];
    const params = [String(tool), sinceMs];
    if (accountKey) {
      clauses.push('account_key = ?');
      params.push(String(accountKey));
    }
    if (windowId) {
      clauses.push('window_id = ?');
      params.push(String(windowId));
    }
    const rows = this.db
      .prepare(
        `SELECT account_key, window_id, window_title, window_kind, remaining_pct, pace_pct,
                window_seconds, reset_at_ms, captured_at_ms
         FROM quota_snapshots
         WHERE ${clauses.join(' AND ')}
         ORDER BY captured_at_ms ASC
         LIMIT ?`
      )
      .all(...params, safeLimit);

    const seriesMap = new Map();
    const cycleMap = new Map();
    for (const r of rows) {
      const sKey = `${r.account_key}\0${r.window_id}`;
      if (!seriesMap.has(sKey)) {
        seriesMap.set(sKey, {
          accountKey: r.account_key,
          windowId: r.window_id,
          windowTitle: r.window_title || r.window_id,
          windowKind: r.window_kind || null,
          windowSeconds: r.window_seconds ?? null,
          points: [],
        });
      }
      seriesMap.get(sKey).points.push({
        capturedAtMs: r.captured_at_ms,
        remainingPct: r.remaining_pct,
        pacePct: r.pace_pct ?? null,
        resetAtMs: r.reset_at_ms ?? null,
      });

      const cKey = `${r.account_key}\0${r.window_id}\0${r.reset_at_ms ?? 'none'}`;
      if (!cycleMap.has(cKey)) {
        cycleMap.set(cKey, {
          accountKey: r.account_key,
          windowId: r.window_id,
          windowTitle: r.window_title || r.window_id,
          windowKind: r.window_kind || null,
          resetAtMs: r.reset_at_ms ?? null,
          minRemainingPct: r.remaining_pct,
          maxRemainingPct: r.remaining_pct,
          firstCapturedAtMs: r.captured_at_ms,
          lastCapturedAtMs: r.captured_at_ms,
          pointCount: 0,
        });
      }
      const c = cycleMap.get(cKey);
      if (r.remaining_pct < c.minRemainingPct) c.minRemainingPct = r.remaining_pct;
      if (r.remaining_pct > c.maxRemainingPct) c.maxRemainingPct = r.remaining_pct;
      c.lastCapturedAtMs = r.captured_at_ms;
      c.pointCount += 1;
    }

    return {
      tool: String(tool),
      accountKey: accountKey || null,
      hours: safeHours,
      series: Array.from(seriesMap.values()),
      cycles: Array.from(cycleMap.values()).sort((a, b) => b.lastCapturedAtMs - a.lastCapturedAtMs).slice(0, 20),
    };
  }

  upsertAccountQuota(tool, accountKey, data, nowMs = Date.now()) {
    if (!tool || !accountKey || !data) return;
    const existing = this.db
      .prepare(`SELECT label FROM account_quotas WHERE tool = ? AND account_key = ?`)
      .get(String(tool), String(accountKey));
    const label = data.label !== undefined ? data.label : existing?.label ?? null;
    this.db
      .prepare(
        `INSERT INTO account_quotas (
          tool, account_key, account_email, label, plan_title, snapshot_json, last_seen_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool, account_key) DO UPDATE SET
          account_email = COALESCE(excluded.account_email, account_quotas.account_email),
          label = COALESCE(excluded.label, account_quotas.label),
          plan_title = COALESCE(excluded.plan_title, account_quotas.plan_title),
          snapshot_json = excluded.snapshot_json,
          last_seen_at_ms = excluded.last_seen_at_ms`
      )
      .run(
        String(tool),
        String(accountKey),
        data.accountEmail || null,
        label || null,
        data.planTitle || null,
        JSON.stringify(data),
        Math.round(nowMs)
      );
  }

  setAccountLabel(tool, accountKey, label) {
    if (!tool || !accountKey) return false;
    const res = this.db
      .prepare(`UPDATE account_quotas SET label = ? WHERE tool = ? AND account_key = ?`)
      .run(label ? String(label) : null, String(tool), String(accountKey));
    return res.changes > 0;
  }

  listAccountQuotas(tool = null) {
    const rows = tool
      ? this.db
          .prepare(`SELECT * FROM account_quotas WHERE tool = ? ORDER BY last_seen_at_ms DESC`)
          .all(String(tool))
      : this.db.prepare(`SELECT * FROM account_quotas ORDER BY tool ASC, last_seen_at_ms DESC`).all();
    return rows.map((r) => {
      let snapshot = null;
      try {
        snapshot = JSON.parse(r.snapshot_json);
      } catch {}
      return {
        tool: r.tool,
        accountKey: r.account_key,
        accountEmail: r.account_email || snapshot?.accountEmail || null,
        label: r.label || snapshot?.label || null,
        planTitle: r.plan_title || snapshot?.planTitle || null,
        lastSeenAtMs: r.last_seen_at_ms,
        snapshot,
      };
    });
  }

  deleteAccountQuota(tool, accountKey) {
    if (!tool || !accountKey) return false;
    const res = this.db
      .prepare(`DELETE FROM account_quotas WHERE tool = ? AND account_key = ?`)
      .run(String(tool), String(accountKey));
    return res.changes > 0;
  }

  getSessionTurns({ tool, sessionId, limit = 200 } = {}) {
    if (!tool || !sessionId) return { tool: tool || null, sessionId: sessionId || null, turns: [], summary: null };
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 200)));
    const rows = this.db
      .prepare(
        `SELECT * FROM turns
         WHERE tool = ? AND session_id = ?
         ORDER BY completed_at_ms ASC, turn_uid ASC
         LIMIT ?`
      )
      .all(String(tool), String(sessionId), safeLimit);
    const enriched = this.batchEnrichRows(rows);
    let prevTurn = null;
    let cumulativeCostUsd = 0;
    let ttlDropCount = 0;
    let peakInputTokens = 0;
    const timeline = enriched.map((t, idx) => {
      const gapFromPrevMs =
        prevTurn && typeof t.completedAtMs === 'number' && typeof prevTurn.completedAtMs === 'number'
          ? Math.max(0, (t.startedAtMs ?? t.completedAtMs) - prevTurn.completedAtMs)
          : null;
      let cacheDropPct = null;
      let cacheTtlSuspected = false;
      if (
        prevTurn &&
        typeof prevTurn.cacheRatePct === 'number' &&
        typeof t.cacheRatePct === 'number' &&
        prevTurn.cacheRatePct >= 40 &&
        prevTurn.cacheRatePct - t.cacheRatePct >= 25
      ) {
        cacheDropPct = Number((prevTurn.cacheRatePct - t.cacheRatePct).toFixed(1));
        if (gapFromPrevMs !== null && gapFromPrevMs > 5 * 60_000) {
          cacheTtlSuspected = true;
          ttlDropCount += 1;
        }
      }
      const thinkingRatioPct =
        typeof t.thinkingTokens === 'number' && t.outputTokens > 0
          ? Number(Math.min(100, (t.thinkingTokens / Math.max(1, t.outputTokens)) * 100).toFixed(1))
          : null;
      if (typeof t.estimatedCostUsd === 'number' && Number.isFinite(t.estimatedCostUsd)) {
        cumulativeCostUsd += t.estimatedCostUsd;
      }
      if ((t.totalInputTokens || 0) > peakInputTokens) {
        peakInputTokens = t.totalInputTokens || 0;
      }
      prevTurn = t;
      return {
        index: idx + 1,
        ...t,
        gapFromPrevMs,
        cacheDropPct,
        cacheTtlSuspected,
        thinkingRatioPct,
        cumulativeCostUsd: Number(cumulativeCostUsd.toFixed(6)),
      };
    });
    return {
      tool: String(tool),
      sessionId: String(sessionId),
      turns: timeline,
      summary: {
        turnCount: timeline.length,
        ttlDropCount,
        peakInputTokens,
        totalCostUsd: Number(cumulativeCostUsd.toFixed(6)),
        firstTurnAtMs: timeline[0]?.completedAtMs ?? null,
        lastTurnAtMs: timeline[timeline.length - 1]?.completedAtMs ?? null,
      },
    };
  }

  getAnalytics({ days = 7, tool = null, nowMs = Date.now(), idleGapMs = 15 * 60_000 } = {}) {
    const resolvedDays = days === 0 || days === 'all' ? 0 : Math.min(36500, Math.max(1, Math.round(Number(days) || 7)));
    const sinceMs = resolvedDays === 0 ? 0 : startOfLocalDayMs(nowMs) - (resolvedDays - 1) * 86_400_000;
    const clauses = ['completed_at_ms >= ?', "host != 'cursor-cloud'", STATS_MODEL_SQL];
    const params = [sinceMs];
    if (tool && tool !== 'all') {
      clauses.push('tool = ?');
      params.push(String(tool));
    }
    const rows = this.db
      .prepare(
        `SELECT tool, session_id, started_at_ms, completed_at_ms, duration_ms,
                total_input_tokens, cache_read_tokens, cache_write_tokens, uncached_input_tokens
         FROM turns
         WHERE ${clauses.join(' AND ')}
         ORDER BY completed_at_ms ASC`
      )
      .all(...params);

    const intervals = [];
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, turnCount: 0, activeMinutes: 0 }));
    const activeDaySet = new Set();
    let totalIn = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let ttlDropCount = 0;
    let uncachedAfterDropTokens = 0;
    const prevBySession = new Map();

    for (const r of rows) {
      const end = Number(r.completed_at_ms) || 0;
      if (end <= 0) continue;
      const rawStart = Number(r.started_at_ms);
      const rawDur = Number(r.duration_ms);
      const span =
        Number.isFinite(rawStart) && rawStart > 0 && rawStart <= end && end - rawStart <= 6 * 3600_000
          ? end - rawStart
          : Math.min(Math.max(Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 15_000, 5_000), 10 * 60_000);
      const start = end - span;
      intervals.push([start, end]);

      const d = new Date(end);
      const hr = d.getHours();
      hourly[hr].turnCount += 1;
      hourly[hr].activeMinutes += span / 60_000;
      activeDaySet.add(toLocalDateKey(end));

      const tin = Number(r.total_input_tokens) || 0;
      const cr = Number(r.cache_read_tokens) || 0;
      const cw = Number(r.cache_write_tokens) || 0;
      const uin = Number(r.uncached_input_tokens) || 0;
      totalIn += tin;
      totalCacheRead += cr;
      totalCacheWrite += cw;

      const sKey = `${r.tool}\0${r.session_id}`;
      const rate = tin > 0 ? (cr / tin) * 100 : null;
      const prev = prevBySession.get(sKey);
      if (prev && rate !== null && prev.rate !== null && prev.rate >= 40 && prev.rate - rate >= 25 && start - prev.end > 5 * 60_000) {
        ttlDropCount += 1;
        uncachedAfterDropTokens += uin + cw;
      }
      prevBySession.set(sKey, { end, rate });
    }

    intervals.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of intervals) {
      if (merged.length === 0) {
        merged.push([s, e]);
        continue;
      }
      const last = merged[merged.length - 1];
      if (s - last[1] <= idleGapMs) {
        if (e > last[1]) last[1] = e;
      } else {
        merged.push([s, e]);
      }
    }
    let totalActiveMs = 0;
    let longestSessionMs = 0;
    for (const [s, e] of merged) {
      const dur = Math.max(0, e - s);
      totalActiveMs += dur;
      if (dur > longestSessionMs) longestSessionMs = dur;
    }

    const activeMinutes = Number((totalActiveMs / 60_000).toFixed(1));
    const activeHours = Number((activeMinutes / 60).toFixed(2));
    const activeDays = activeDaySet.size;
    return {
      days: resolvedDays,
      tool: tool && tool !== 'all' ? String(tool) : null,
      turnCount: rows.length,
      activeMinutes,
      activeHours,
      activeDays,
      avgMinutesPerActiveDay: activeDays > 0 ? Number((activeMinutes / activeDays).toFixed(1)) : 0,
      longestSessionMinutes: Number((longestSessionMs / 60_000).toFixed(1)),
      hourly: hourly.map((h) => ({
        hour: h.hour,
        turnCount: h.turnCount,
        activeMinutes: Number(h.activeMinutes.toFixed(1)),
      })),
      cacheDiagnostics: {
        avgCacheRatePct: totalIn > 0 ? Number(((totalCacheRead / totalIn) * 100).toFixed(1)) : null,
        ttlDropCount,
        totalCacheReadTokens: totalCacheRead,
        totalCacheWriteTokens: totalCacheWrite,
        uncachedAfterDropTokens,
      },
    };
  }

  getExportRows({ granularity = 'daily', days = 30, tool = null, limit = 10000, nowMs = Date.now() } = {}) {
    this.ensureRollupsReady();
    const resolvedDays = days === 0 || days === 'all' ? 0 : Math.min(36500, Math.max(1, Math.round(Number(days) || 30)));
    const sinceMs = resolvedDays === 0 ? 0 : startOfLocalDayMs(nowMs) - (resolvedDays - 1) * 86_400_000;
    const sinceDay = toLocalDateKey(sinceMs);
    const safeLimit = Math.min(50000, Math.max(1, Math.trunc(Number(limit) || 10000)));
    const toolFilter = tool && tool !== 'all' ? String(tool) : null;

    if (granularity === 'turns') {
      const clauses = ['completed_at_ms >= ?', STATS_MODEL_SQL];
      const params = [sinceMs];
      if (toolFilter) {
        clauses.push('tool = ?');
        params.push(toolFilter);
      }
      return this.db
        .prepare(
          `SELECT turn_uid AS turnUid, tool, host, account_id AS accountId, session_id AS sessionId,
                  turn_id AS turnId, model, workspace_path AS workspacePath,
                  completed_at_ms AS completedAtMs, local_day AS localDay,
                  call_count AS callCount, total_input_tokens AS totalInputTokens,
                  cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
                  output_tokens AS outputTokens, thinking_tokens AS thinkingTokens,
                  tps, ttft_ms AS ttftMs, duration_ms AS durationMs,
                  CASE WHEN cached_cost_priced = 1 THEN cached_cost_usd ELSE NULL END AS estimatedCostUsd,
                  CASE WHEN cached_cost_priced = 1 THEN cached_savings_usd ELSE NULL END AS cacheSavingsUsd
           FROM turns
           WHERE ${clauses.join(' AND ')}
           ORDER BY completed_at_ms DESC
           LIMIT ?`
        )
        .all(...params, safeLimit);
    }

    if (granularity === 'sessions') {
      const clauses = ['completed_at_ms >= ?', "host != 'cursor-cloud'", STATS_MODEL_SQL];
      const params = [sinceMs];
      if (toolFilter) {
        clauses.push('tool = ?');
        params.push(toolFilter);
      }
      return this.db
        .prepare(
          `SELECT tool, session_id AS sessionId,
                  MAX(workspace_path) AS workspacePath,
                  MAX(model) AS model,
                  COUNT(*) AS turnCount,
                  SUM(call_count) AS callCount,
                  SUM(total_input_tokens) AS totalInputTokens,
                  SUM(cache_read_tokens) AS cacheReadTokens,
                  SUM(output_tokens) AS outputTokens,
                  SUM(COALESCE(thinking_tokens, 0)) AS thinkingTokens,
                  SUM(CASE WHEN cached_cost_priced = 1 THEN cached_cost_usd ELSE 0 END) AS estimatedCostUsd,
                  MIN(completed_at_ms) AS firstTurnAtMs,
                  MAX(completed_at_ms) AS lastTurnAtMs
           FROM turns
           WHERE ${clauses.join(' AND ')}
           GROUP BY tool, session_id
           ORDER BY lastTurnAtMs DESC
           LIMIT ?`
        )
        .all(...params, safeLimit);
    }

    // Default: daily
    const clauses = ["model NOT LIKE 'grok-bot%'"];
    const params = [];
    if (resolvedDays > 0) {
      clauses.push('local_day >= ?');
      params.push(sinceDay);
    }
    if (toolFilter) {
      clauses.push('tool = ?');
      params.push(toolFilter);
    }
    return this.db
      .prepare(
        `SELECT local_day AS date,
                SUM(turn_count) AS turnCount,
                SUM(call_count) AS callCount,
                SUM(total_input_tokens) AS totalInputTokens,
                SUM(cache_read_tokens) AS cacheReadTokens,
                SUM(output_tokens) AS outputTokens,
                SUM(thinking_tokens) AS thinkingTokens,
                SUM(total_input_tokens + output_tokens) AS totalTokens,
                SUM(cost_usd_sum) AS estimatedCostUsd,
                SUM(savings_usd_sum) AS cacheSavingsUsd
         FROM daily_rollup
         WHERE ${clauses.join(' AND ')}
         GROUP BY local_day
         ORDER BY local_day DESC
         LIMIT ?`
      )
      .all(...params, safeLimit);
  }

  close() {
    this.db.close();
  }
}
