import { chmodSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isCodexOpenAiModel } from '../adapters/codex.mjs';

export const ROLLUP_AU_TRIGGER_SQL = `
  DROP TRIGGER IF EXISTS tr_turns_rollup_au;
  CREATE TRIGGER tr_turns_rollup_au
  AFTER UPDATE OF
    tool, model, workspace_path, call_count, total_input_tokens, uncached_input_tokens,
    cache_read_tokens, cache_write_tokens, output_tokens, timed_output_tokens, thinking_tokens, tps,
    cached_cost_usd, cached_savings_usd, cached_cost_priced, cached_cost_partial, local_day
  ON turns
  WHEN (
    OLD.local_day IS NOT NEW.local_day
    OR OLD.tool IS NOT NEW.tool
    OR COALESCE(NULLIF(TRIM(OLD.model), ''), 'unknown') IS NOT COALESCE(NULLIF(TRIM(NEW.model), ''), 'unknown')
    OR COALESCE(TRIM(OLD.workspace_path), '') IS NOT COALESCE(TRIM(NEW.workspace_path), '')
    OR MAX(1, COALESCE(OLD.call_count, 1)) IS NOT MAX(1, COALESCE(NEW.call_count, 1))
    OR COALESCE(OLD.total_input_tokens, 0) IS NOT COALESCE(NEW.total_input_tokens, 0)
    OR COALESCE(OLD.uncached_input_tokens, 0) IS NOT COALESCE(NEW.uncached_input_tokens, 0)
    OR COALESCE(OLD.cache_read_tokens, 0) IS NOT COALESCE(NEW.cache_read_tokens, 0)
    OR COALESCE(OLD.cache_write_tokens, 0) IS NOT COALESCE(NEW.cache_write_tokens, 0)
    OR COALESCE(OLD.output_tokens, 0) IS NOT COALESCE(NEW.output_tokens, 0)
    OR COALESCE(OLD.timed_output_tokens, OLD.output_tokens) IS NOT COALESCE(NEW.timed_output_tokens, NEW.output_tokens)
    OR COALESCE(OLD.thinking_tokens, 0) IS NOT COALESCE(NEW.thinking_tokens, 0)
    OR OLD.tps IS NOT NEW.tps
    OR COALESCE(OLD.cached_cost_usd, 0.0) IS NOT COALESCE(NEW.cached_cost_usd, 0.0)
    OR COALESCE(OLD.cached_savings_usd, 0.0) IS NOT COALESCE(NEW.cached_savings_usd, 0.0)
    OR COALESCE(OLD.cached_cost_priced, 0) IS NOT COALESCE(NEW.cached_cost_priced, 0)
    OR COALESCE(OLD.cached_cost_partial, 0) IS NOT COALESCE(NEW.cached_cost_partial, 0)
  )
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
`;

export function hardenDbFilePermissions(dbPath) {
  if (!dbPath || dbPath === ':memory:') return;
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

export function initStoreSchema(db, dbPath = ':memory:') {
  hardenDbFilePermissions(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -32000;');
  db.exec(`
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

  db.exec('DROP TABLE IF EXISTS fingerprint_baselines;');

  const verRow = db.prepare('PRAGMA user_version').get();
  const schemaVer = Number(verRow?.user_version || 0);
  if (schemaVer < 1) {
    try { db.exec('ALTER TABLE turns ADD COLUMN reply_preview TEXT;'); } catch {}
    try { db.exec('ALTER TABLE turns ADD COLUMN explicit_cost_usd REAL;'); } catch {}
    db.exec('PRAGMA user_version = 1;');
  }

  if (schemaVer < 2) {
    const staleSessions = db
      .prepare(
        `SELECT DISTINCT session_id FROM turns
         WHERE tool = 'antigravity'
           AND (model = 'unknown' OR (tps IS NOT NULL AND tps_method = 'unavailable'))`
      )
      .all();
    if (staleSessions.length > 0) {
      const delIngested = db.prepare(`DELETE FROM ingested_files WHERE file_path LIKE ?`);
      const delIngestState = db.prepare(`DELETE FROM ingest_state WHERE file_path LIKE ?`);
      for (const row of staleSessions) {
        if (typeof row.session_id === 'string' && row.session_id.trim()) {
          const pattern = `%/${row.session_id}/.system_generated/logs/transcript.jsonl`;
          delIngested.run(pattern);
          delIngestState.run(pattern);
        }
      }
    }
    db.exec('PRAGMA user_version = 2;');
  }

  if (schemaVer < 3) {
    // Clear ingested_files so previously skipped open turns (Antigravity subagents, Codex, CodeBuddy CLI)
    // and historical CodeBuddy IDE fallback timestamps are re-scanned with current parsers.
    db.exec('DELETE FROM ingested_files;');
    db.exec('DELETE FROM ingest_state;');

    // Remove stale mid-turn cursor-cloud partial snapshots that overlap completed local cursor-ide turns.
    const overlapCloudRows = db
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
      const hooksBySessionStmt = db.prepare(
        `SELECT started_at_ms, completed_at_ms, total_input_tokens, output_tokens
         FROM turns
         WHERE tool = 'cursor' AND host != 'cursor-cloud' AND session_id = ?`
      );
      const delCloudStmt = db.prepare(`DELETE FROM turns WHERE turn_uid = ?`);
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
    db.exec('PRAGMA user_version = 3;');
  }

  if (schemaVer < 4) {
    try { db.exec('ALTER TABLE turns ADD COLUMN usage_buckets_json TEXT;'); } catch {}
    // Clear ingested_files so historical Codex, Claude Code, Antigravity, and CodeBuddy CLI
    // sessions are re-scanned once to populate per-call usage_buckets_json.
    db.exec('DELETE FROM ingested_files;');
    db.exec('DELETE FROM ingest_state;');
    db.exec('PRAGMA user_version = 4;');
  }

  const turnCols = new Set(db.prepare('PRAGMA table_info(turns)').all().map((c) => c.name));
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
      try { db.exec(sql); } catch {}
    }
  }

  db.exec(`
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
    CREATE INDEX IF NOT EXISTS idx_quota_snap_tool_captured
      ON quota_snapshots(tool, captured_at_ms ASC);
    CREATE INDEX IF NOT EXISTS idx_quota_snap_captured
      ON quota_snapshots(captured_at_ms);
    CREATE INDEX IF NOT EXISTS idx_turns_unpriced
      ON turns(tool, model)
      WHERE cached_cost_priced = 0;
    CREATE INDEX IF NOT EXISTS idx_turns_completed_uid
      ON turns(completed_at_ms DESC, turn_uid DESC);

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
    ${ROLLUP_AU_TRIGGER_SQL}
  `);

  // Purge any legacy third-party gateway proxy turns (e.g. workbuddy/claude-opus-5.5) recorded under Codex.
  const codexModels = db.prepare(`SELECT DISTINCT model FROM turns WHERE tool = 'codex'`).all();
  const staleCodexModels = codexModels.map((r) => r.model).filter((m) => !isCodexOpenAiModel(m));
  if (staleCodexModels.length > 0) {
    const delStmt = db.prepare(`DELETE FROM turns WHERE tool = 'codex' AND model = ?`);
    for (const m of staleCodexModels) {
      delStmt.run(m);
    }
  }
}
