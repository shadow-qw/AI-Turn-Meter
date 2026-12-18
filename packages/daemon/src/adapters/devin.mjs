import { existsSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizePreviewText } from '../format.mjs';
import { accumulateUsageBucket, finalizeUsageBuckets } from '../pricing.mjs';
import { syncAdapterWatchers } from './poll-policy.mjs';

function parseIsoMs(ts) {
  if (typeof ts !== 'string' || !ts.trim()) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function unixToMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function nonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function messageMeta(msg) {
  return msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
}

// Rows flow through several grouping passes; parse each blob at most once and let
// extraction drop the raw string early so large sessions do not linger in memory.
function getMsg(row) {
  if (row._msg !== undefined) return row._msg;
  const msg = parseJsonObject(row.chat_message);
  row._msg = msg;
  return msg;
}

function inferenceFromNode(row, msg) {
  const md = messageMeta(msg);
  const metrics = md.metrics && typeof md.metrics === 'object' ? md.metrics : null;
  if (!metrics) return null;
  const output = nonNeg(metrics.output_tokens);
  const uncachedInput = nonNeg(metrics.input_tokens);
  if (output === null && uncachedInput === null) return null;
  const startedAtMs = parseIsoMs(md.started_generation_at) ?? unixToMs(row.created_at);
  const completedAtMs = parseIsoMs(md.created_at) ?? startedAtMs;
  const totalMs = nonNeg(metrics.total_time_ms);
  return {
    nodeId: Number(row.node_id),
    requestId: typeof md.request_id === 'string' && md.request_id.trim() ? md.request_id.trim() : null,
    model:
      (typeof md.generation_model === 'string' && md.generation_model.trim()) ||
      null,
    startedAtMs,
    completedAtMs,
    uncachedInput: uncachedInput ?? 0,
    cacheRead: nonNeg(metrics.cache_read_tokens) ?? 0,
    cacheWrite: nonNeg(metrics.cache_creation_tokens) ?? 0,
    output: output ?? 0,
    totalMs,
    ttftMs: nonNeg(metrics.ttft_ms),
    finishReason: typeof md.finish_reason === 'string' ? md.finish_reason : null,
    content: typeof msg.content === 'string' ? msg.content : '',
  };
}

function buildMainChain(nodeRows, mainChainId) {
  const byId = new Map();
  for (const row of nodeRows) byId.set(Number(row.node_id), row);
  const chain = [];
  const seen = new Set();
  let cur = Number(mainChainId);
  while (Number.isFinite(cur) && cur >= 0 && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const row = byId.get(cur);
    chain.push(row);
    const parent = row.parent_node_id;
    cur = parent === null || parent === undefined ? NaN : Number(parent);
  }
  chain.reverse();
  return chain;
}

function finalizeDevinTurn(session, userNode, turnNodes, ordinal, idPrefix = 'u') {
  const calls = [];
  const seenRequests = new Set();
  for (const row of turnNodes) {
    const msg = getMsg(row);
    if (!msg || msg.role !== 'assistant') continue;
    const call = inferenceFromNode(row, msg);
    if (!call) continue;
    const dedupeKey = call.requestId ? `req:${call.requestId}` : `node:${call.nodeId}`;
    if (seenRequests.has(dedupeKey)) continue;
    seenRequests.add(dedupeKey);
    calls.push(call);
  }
  if (calls.length === 0) return null;

  const userMsg = getMsg(userNode) || {};
  const userStartedAtMs = unixToMs(userNode.created_at);
  const first = calls[0];
  const last = calls[calls.length - 1];
  const startedAtMs = userStartedAtMs ?? first.startedAtMs;
  const completedAtMs = last.completedAtMs ?? first.completedAtMs ?? startedAtMs;

  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let totalRequestMs = 0;
  let hasRequestMs = false;
  let streamingMs = 0;
  let streamingOutputTokens = 0;
  const minStreamingMs = 150;
  const bucketMap = new Map();
  const models = [];
  let replyPreview = null;

  for (const call of calls) {
    uncachedInputTokens += call.uncachedInput;
    cacheReadTokens += call.cacheRead;
    cacheWriteTokens += call.cacheWrite;
    outputTokens += call.output;
    if (call.totalMs !== null) {
      totalRequestMs += call.totalMs;
      hasRequestMs = true;
    }

    // Devin's ttft is near total_time for most tool-call-only responses, so treating
    // total-ttft as decode time there produces absurd thousands-of-tokens/sec values.
    // Only spans long enough to represent real streaming are used for streaming_decode.
    const decodeMs =
      call.totalMs !== null ? Math.max(0, call.totalMs - (call.ttftMs ?? 0)) : null;
    const usableStreaming =
      decodeMs !== null && decodeMs >= minStreamingMs && call.output > 0;
    if (usableStreaming) {
      streamingMs += decodeMs;
      streamingOutputTokens += call.output;
    }

    if (call.model && !models.includes(call.model)) models.push(call.model);
    const visible = normalizePreviewText(call.content);
    if (visible) replyPreview = visible;
    accumulateUsageBucket(bucketMap, {
      model: call.model,
      uncachedInput: call.uncachedInput,
      cacheRead: call.cacheRead,
      cacheWrite5m: 0,
      cacheWrite1h: call.cacheWrite,
      output: call.output,
      activeMs: usableStreaming ? decodeMs : 0,
      timedOutput: usableStreaming ? call.output : 0,
    });
  }

  const durationMs =
    startedAtMs !== null && completedAtMs !== null && completedAtMs >= startedAtMs
      ? completedAtMs - startedAtMs
      : null;
  const useStreaming = streamingMs >= minStreamingMs && streamingOutputTokens > 0;
  const fallbackActiveMs = hasRequestMs ? totalRequestMs : null;
  const activeMs = useStreaming ? streamingMs : fallbackActiveMs;
  const tpsOutput = useStreaming ? streamingOutputTokens : outputTokens;
  const tps =
    activeMs !== null && activeMs >= minStreamingMs && tpsOutput > 0
      ? Number((tpsOutput / (activeMs / 1000)).toFixed(1))
      : null;
  const tpsMethod =
    tps !== null ? (useStreaming ? 'streaming_decode' : 'active_model') : 'unavailable';

  let ttftMs = null;
  if (first.ttftMs !== null && first.startedAtMs !== null) {
    const queueMs = startedAtMs !== null ? Math.max(0, first.startedAtMs - startedAtMs) : 0;
    ttftMs = Math.round(queueMs + first.ttftMs);
  }

  const turnId = `${idPrefix}${userNode.node_id}`;
  return {
    turnUid: `devin:${session.id}:${turnId}`,
    tool: 'devin',
    host: 'devin-cli',
    sessionId: session.id,
    turnId,
    model: models.length === 1 ? models[0] : session.model || models[0] || 'unknown',
    workspacePath: session.working_directory || null,
    startedAtMs,
    completedAtMs,
    callCount: calls.length,
    totalInputTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingTokens: null,
    durationMs,
    modelActiveMs: activeMs,
    ttftMs,
    tps,
    tpsMethod,
    usageBuckets: finalizeUsageBuckets(bucketMap),
    replyPreview,
  };
}

/**
 * Parse one Devin CLI session forest into user-turn usage records.
 *
 * Devin persists repeated snapshots of the same inference responses while reloading/re-anchoring a
 * session. Those copies share a stable request_id, so only the earliest copy of each request is
 * attributed. That first copy normally still has the original ancestry, which makes the dedupe both
 * safe against reload inflation and able to retain real usage from compacted/off-chain history.
 *
 * Context compaction re-roots the chain but never deletes old nodes, so grouping is done over the
 * whole forest rather than only the visible chain: each unique inference node is attributed to its
 * nearest user-input ancestor via parent links. Inference nodes written after a compaction can no
 * longer reach their input ancestor (the chain is cut at the compaction root); they fall back to
 * the latest preceding user input in node order, which is exactly the turn that was in progress
 * when the compaction hit.
 */
export function parseDevinSessionRows(session, nodeRows) {
  if (!session?.id || !Array.isArray(nodeRows) || nodeRows.length === 0) return [];
  const chain = buildMainChain(nodeRows, session.main_chain_id);
  if (chain.length === 0) return [];
  const chainIds = new Set(chain.map((row) => Number(row.node_id)));

  const sorted = [...nodeRows].sort((a, b) => Number(a.node_id) - Number(b.node_id));
  const byId = new Map();
  const inputIds = [];
  const inputInfoById = new Map();
  for (const row of sorted) {
    const id = Number(row.node_id);
    byId.set(id, row);
    const msg = getMsg(row);
    if (!msg) continue;
    const md = messageMeta(msg);
    if (msg.role === 'user' && (md.is_user_input === true || md.is_user_input === 1)) {
      inputIds.push(id);
      inputInfoById.set(id, {
        // Devin CLI re-writes the same pending user input as a fresh node whenever the
        // session re-anchors (reload/resume). Same message_id means same logical turn.
        mid: typeof msg.message_id === 'string' && msg.message_id ? msg.message_id : null,
      });
    }
  }

  const segmentByKey = new Map();
  const segmentKeyForInput = (inputId) => {
    const mid = inputInfoById.get(inputId)?.mid;
    return mid ? `mid:${mid}` : `node:${inputId}`;
  };
  // Pre-create segments in ascending input order so the anchor is the first (stable) node id.
  for (const inputId of inputIds) {
    const key = segmentKeyForInput(inputId);
    if (!segmentByKey.has(key)) {
      segmentByKey.set(key, {
        anchorRow: byId.get(inputId),
        rows: [],
        onChainInput: false,
        onChainInference: false,
      });
    }
  }

  // Resolve each node to its nearest user-input ancestor, memoized over shared ancestry.
  const resolutionCache = new Map();
  const resolveInputAncestor = (startId) => {
    if (resolutionCache.has(startId)) return resolutionCache.get(startId);
    const path = [];
    let cur = startId;
    let found = null;
    const seen = new Set();
    while (Number.isFinite(cur) && byId.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      if (resolutionCache.has(cur)) {
        found = resolutionCache.get(cur);
        break;
      }
      path.push(cur);
      if (inputInfoById.has(cur)) {
        found = cur;
        break;
      }
      const parent = byId.get(cur).parent_node_id;
      cur = parent === null || parent === undefined ? NaN : Number(parent);
    }
    for (const id of path) resolutionCache.set(id, found);
    resolutionCache.set(startId, found);
    return found;
  };

  const orphanRows = [];
  const seenInferenceKeys = new Set();
  let latestInputId = null;
  for (const row of sorted) {
    const id = Number(row.node_id);
    if (inputInfoById.has(id)) {
      latestInputId = id;
      const seg = segmentByKey.get(segmentKeyForInput(id));
      if (seg && chainIds.has(id)) seg.onChainInput = true;
      continue;
    }
    const msg = getMsg(row);
    if (!msg) continue;
    if (inferenceFromNode(row, msg)) {
      const md = messageMeta(msg);
      const requestKey =
        typeof md.request_id === 'string' && md.request_id.trim()
          ? `req:${md.request_id.trim()}`
          : `node:${id}`;
      if (seenInferenceKeys.has(requestKey)) continue;
      seenInferenceKeys.add(requestKey);
    }
    let inputId = resolveInputAncestor(id);
    if (inputId === null || inputId === undefined) {
      // Post-compaction chain nodes cannot reach their input ancestor; they continue
      // whichever turn was most recently opened before them.
      inputId = latestInputId;
    }
    if (inputId === null || inputId === undefined) {
      orphanRows.push(row);
      continue;
    }
    const seg = segmentByKey.get(segmentKeyForInput(inputId));
    if (!seg) continue;
    seg.rows.push(row);
    if (!seg.onChainInference && chainIds.has(id) && inferenceFromNode(row, msg)) {
      seg.onChainInference = true;
    }
  }

  const turns = [];
  let ordinal = 0;
  // Nodes before the first user input (session bootstrap) keep the synthetic orphan bucket
  // so their usage is not lost.
  if (orphanRows.length > 0) {
    ordinal += 1;
    const rec = finalizeDevinTurn(session, orphanRows[0], orphanRows, ordinal, 'x');
    if (rec) turns.push(rec);
  }
  for (const seg of segmentByKey.values()) {
    ordinal += 1;
    const rec = finalizeDevinTurn(session, seg.anchorRow, seg.rows, ordinal);
    if (rec) turns.push(rec);
  }
  return turns;
}

export function parseDevinSessionsDatabase(db, { maxRecentSessions = Infinity, cache = null } = {}) {
  let sessionRows = db
    .prepare(
      `SELECT id, working_directory, model, main_chain_id, created_at, last_activity_at
       FROM sessions ORDER BY last_activity_at DESC`
    )
    .all();
  if (Number.isFinite(maxRecentSessions)) sessionRows = sessionRows.slice(0, maxRecentSessions);
  const nodeStmt = db.prepare(
    `SELECT node_id, parent_node_id, created_at, chat_message
     FROM message_nodes WHERE session_id = ? AND node_id = ?`
  );
  const metaStmt = db.prepare(
    `SELECT node_id, parent_node_id, created_at,
       CASE WHEN json_valid(chat_message)
         THEN json_extract(chat_message, '$.metadata.is_user_input') END AS is_input,
       CASE WHEN json_valid(chat_message)
         THEN json_extract(chat_message, '$.metadata.metrics.output_tokens') END AS out_tok,
       CASE WHEN json_valid(chat_message)
         THEN json_extract(chat_message, '$.metadata.metrics.input_tokens') END AS in_tok
     FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC`
  );
  const probeStmt = db.prepare(
    'SELECT COUNT(*) AS n, MAX(node_id) AS maxId FROM message_nodes WHERE session_id = ?'
  );
  const turns = [];
  for (const session of sessionRows) {
    try {
      // Session-level memoization: message rows are effectively immutable (re-anchored
      // snapshots arrive as new node ids), so an unchanged row count + max id + main
      // chain means the derived turns are still exact and the whole session can be
      // skipped without reading a single blob.
      let version = null;
      if (cache) {
        const probe = probeStmt.get(session.id);
        version = `${probe?.n ?? 0}:${probe?.maxId ?? 0}:${session.main_chain_id}`;
        const hit = cache.sessions.get(session.id);
        if (hit && hit.version === version) {
          cache.sessions.delete(session.id);
          cache.sessions.set(session.id, hit);
          turns.push(...hit.turns);
          continue;
        }
      }
      const rows = readCompactNodeRows(metaStmt, nodeStmt, session.id, cache?.rows ?? null);
      const sessionTurns = parseDevinSessionRows(session, rows);
      if (cache) {
        cache.sessions.set(session.id, { version, turns: sessionTurns });
        if (cache.sessions.size > 1000) {
          const excess = cache.sessions.size - 1000;
          let i = 0;
          for (const key of cache.sessions.keys()) {
            if (i >= excess) break;
            cache.sessions.delete(key);
            i += 1;
          }
        }
      }
      turns.push(...sessionTurns);
    } catch {
      // Ignore malformed sessions; a single corrupt JSON blob must not block ingestion.
    }
  }
  return turns;
}

export function createDevinParseCache() {
  return { sessions: new Map(), rows: new Map() };
}

// Stream rows instead of materializing the whole session at once: a busy sessions.db
// easily reaches hundreds of MB, and V8 does not return transient scan garbage to the
// OS on macOS. Rows that can never influence grouping (no user-input marker, no metrics)
// keep only their structural fields; relevant rows are parsed exactly once and oversized
// assistant content is truncated well beyond what reply previews can consume.
const CONTENT_KEEP_CHARS = 600;
const ROW_CACHE_CAP = 25000;

function cachePut(rowsCache, key, value) {
  rowsCache.set(key, value);
  if (rowsCache.size > ROW_CACHE_CAP) {
    const excess = rowsCache.size - ROW_CACHE_CAP;
    let i = 0;
    for (const k of rowsCache.keys()) {
      if (i >= excess) break;
      rowsCache.delete(k);
      i += 1;
    }
  }
}

// Keep only the fields the grouping/usage logic reads. A full JSON.parse of an 11 KB
// blob easily triples in heap object overhead, and devin metadata carries telemetry and
// extension payloads this parser never looks at; retaining them per-row would defeat
// the cache entirely.
function compactMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const md = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  const metrics = md?.metrics && typeof md.metrics === 'object' ? md.metrics : null;
  let content = typeof msg.content === 'string' ? msg.content : null;
  if (content !== null && content.length > CONTENT_KEEP_CHARS) {
    content = content.slice(0, CONTENT_KEEP_CHARS);
  }
  return {
    role: typeof msg.role === 'string' ? msg.role : null,
    message_id: typeof msg.message_id === 'string' ? msg.message_id : null,
    content,
    metadata: {
      is_user_input: md?.is_user_input ?? null,
      request_id: typeof md?.request_id === 'string' ? md.request_id : null,
      started_generation_at: md?.started_generation_at ?? null,
      created_at: md?.created_at ?? null,
      generation_model: typeof md?.generation_model === 'string' ? md.generation_model : null,
      finish_reason: typeof md?.finish_reason === 'string' ? md.finish_reason : null,
      metrics: metrics
        ? {
            output_tokens: metrics.output_tokens ?? null,
            input_tokens: metrics.input_tokens ?? null,
            cache_read_tokens: metrics.cache_read_tokens ?? null,
            cache_creation_tokens: metrics.cache_creation_tokens ?? null,
            total_time_ms: metrics.total_time_ms ?? null,
            ttft_ms: metrics.ttft_ms ?? null,
          }
        : null,
    },
  };
}

// Stream only structural columns first; blobs are fetched row-by-row solely for cache
// misses. Blob bytes dominate scan memory (a busy sessions.db holds hundreds of MB) and
// V8 does not return transient scan garbage to the OS on macOS, so unchanged rows must
// never re-enter the JS heap. Cached entries are compact parses (or null for rows that
// cannot influence grouping); fresh blobs are parsed exactly once, truncated far beyond
// what reply previews consume, and the raw string is dropped immediately.
function readCompactNodeRows(metaStmt, nodeStmt, sessionId, rowsCache = null) {
  const rows = [];
  const metaRows =
    typeof metaStmt.iterate === 'function'
      ? metaStmt.iterate(sessionId)
      : metaStmt.all(sessionId);
  for (const meta of metaRows) {
    const row = {
      node_id: meta.node_id,
      parent_node_id: meta.parent_node_id,
      created_at: meta.created_at,
      chat_message: null,
      _msg: null,
    };
    const cacheKey = `${sessionId}:${meta.node_id}`;
    const hit = rowsCache?.get(cacheKey);
    if (hit !== undefined) {
      row._msg = hit.msg;
      if (rowsCache) {
        rowsCache.delete(cacheKey);
        rowsCache.set(cacheKey, hit);
      }
      rows.push(row);
      continue;
    }
    // Classification happens inside SQLite (exact json_extract semantics, never a
    // substring guess): rows that are neither user inputs nor usage-carrying inference
    // messages cannot influence grouping, so their blobs never enter the JS heap at all.
    const relevant =
      meta.is_input === 1 || meta.is_input === true || meta.out_tok !== null || meta.in_tok !== null;
    let msg = null;
    if (relevant) {
      const full = nodeStmt.get(sessionId, meta.node_id);
      const blob = typeof full?.chat_message === 'string' ? full.chat_message : '';
      if (blob !== '') msg = compactMessage(parseJsonObject(blob));
    }
    row._msg = msg;
    if (rowsCache) cachePut(rowsCache, cacheKey, { msg });
    rows.push(row);
  }
  return rows;
}

export function defaultDevinCliRoot() {
  return join(homedir(), '.local', 'share', 'devin', 'cli');
}

function openReadOnlySqlite(dbPath) {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000;');
    return db;
  } catch {
    return new DatabaseSync(`file:${encodeURI(dbPath)}?mode=ro&immutable=1`, { readOnly: true });
  }
}

export function loadDevinSessionTitles(devinRoot = defaultDevinCliRoot()) {
  const out = new Map();
  const dbPath = join(devinRoot, 'sessions.db');
  if (!existsSync(dbPath)) return out;
  let db = null;
  try {
    db = openReadOnlySqlite(dbPath);
    for (const row of db
      .prepare('SELECT id, title, working_directory, last_activity_at FROM sessions')
      .all()) {
      out.set(row.id, {
        title: typeof row.title === 'string' ? row.title : null,
        workspacePath: typeof row.working_directory === 'string' ? row.working_directory : null,
        updatedAtMs: unixToMs(row.last_activity_at),
      });
    }
  } catch {
    // best-effort metadata only
  } finally {
    try { db?.close(); } catch {}
  }
  return out;
}

export class DevinAdapter {
  constructor({
    store,
    onTurns,
    devinRoot = defaultDevinCliRoot(),
    isEnabled = () => true,
  }) {
    this.store = store;
    this.onTurns = onTurns;
    this.devinRoot = devinRoot;
    this.dbPath = join(devinRoot, 'sessions.db');
    this.isEnabled = isEnabled;
    this.watchers = [];
    this._watchedDirs = new Set();
    this._pollMs = null;
    this.timer = null;
    this.backfillTimer = null;
    this.pending = null;
    this.lastScanKey = '';
    this.lastFullScanKey = '';
    this._scanning = false;
    this._scanPromise = null;
    this._stopped = false;
    this._parseCache = createDevinParseCache();
  }

  waitIdle() {
    return this._scanPromise ? this._scanPromise.catch(() => {}) : Promise.resolve();
  }

  async scan({ maxRecentSessions = 20 } = {}) {
    if (this.isEnabled && !this.isEnabled()) return [];
    if (this._scanning) return [];
    if (!existsSync(this.dbPath)) return [];
    this._scanning = true;
    const runPromise = (async () => {
      try {
        const scanStats = {
          filesDiscovered: 1,
          filesConsidered: 1,
          filesSkipped: 0,
          filesParsed: 0,
          filesFailed: 0,
          turnsParsed: 0,
          errorFiles: [],
        };
        const st = statSync(this.dbPath);
        const walPath = `${this.dbPath}-wal`;
        let walSig = '0:0';
        try {
          const ws = statSync(walPath);
          walSig = `${ws.mtimeMs}:${ws.size}`;
        } catch {}
        const scanKey = `${st.mtimeMs}:${st.size}:${walSig}`;
        if (scanKey === this.lastScanKey && (Number.isFinite(maxRecentSessions) || scanKey === this.lastFullScanKey)) {
          scanStats.filesSkipped = 1;
          this.lastScanStats = { ...scanStats, changedCount: 0 };
          return [];
        }

        let db = null;
        let turns = [];
        try {
          db = openReadOnlySqlite(this.dbPath);
          turns = parseDevinSessionsDatabase(db, { maxRecentSessions, cache: this._parseCache });
        } catch (err) {
          this.lastScanError = err?.message || String(err);
          scanStats.filesFailed = 1;
          scanStats.errorFiles = [this.dbPath];
          this.lastScanStats = { ...scanStats, changedCount: 0 };
          return [];
        } finally {
          try { db?.close(); } catch {}
        }

        const changed = [];
        if (turns.length > 0) {
          if (typeof this.store.upsertTurnsBatch === 'function') {
            const batch = this.store.upsertTurnsBatch(turns, { enrichChanged: true });
            if (batch.changedCount > 0) changed.push(...batch.changedRecords);
          } else {
            for (const t of turns) {
              const res = this.store.upsertTurn(t);
              if (res.changed) changed.push(res.record);
            }
          }
        }
        // A full parse is the authoritative forest for this single sqlite file. Earlier app
        // versions ingested duplicated re-anchor shards under turn ids the current parser no
        // longer emits; remove only those stale rows on full scans. Incremental 20-session
        // scans intentionally do not prune because they are not authoritative for older sessions.
        if (!Number.isFinite(maxRecentSessions) && turns.length > 0 && typeof this.store.deleteMissingToolTurns === 'function') {
          const removed = this.store.deleteMissingToolTurns('devin', new Set(turns.map((t) => t.turnUid)));
          if (removed > 0) scanStats.staleTurnsPruned = removed;
        }
        scanStats.filesParsed = 1;
        scanStats.turnsParsed = turns.length;
        this.lastScanKey = scanKey;
        if (!Number.isFinite(maxRecentSessions)) {
          this.lastFullScanKey = scanKey;
        }
        this.lastScanStats = { ...scanStats, changedCount: changed.length };
        if (changed.length > 0 && this.onTurns) this.onTurns(changed);
        return changed;
      } finally {
        this._scanning = false;
      }
    })();
    this._scanPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._scanPromise === runPromise) this._scanPromise = null;
    }
  }

  _syncWatchersAndTimer() {
    if (this._stopped) return;
    const next = syncAdapterWatchers({
      dirs: [this.devinRoot].filter(Boolean),
      watchedDirs: this._watchedDirs,
      watchers: this.watchers,
      fallbackMs: 2500,
      createWatcher: (dir) =>
        watch(dir, { recursive: false }, (_, fn) => {
          if (typeof fn === 'string' && fn.startsWith('sessions.db')) this.scheduleScan();
        }),
    });
    if (!this.timer || this._pollMs !== next.pollMs) {
      if (this.timer) clearInterval(this.timer);
      this._pollMs = next.pollMs;
      this.timer = setInterval(() => {
        if (this._stopped) return;
        this._syncWatchersAndTimer();
        this.scan({ maxRecentSessions: 20 }).catch(() => {});
      }, next.pollMs);
      this.timer.unref?.();
    }
  }

  async start() {
    this._stopped = false;
    await this.scan({ maxRecentSessions: 20 }).catch(() => {});
    if (this._stopped) return;
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      if (!this._stopped) this.scan({ maxRecentSessions: Infinity }).catch(() => {});
    }, 300);
    this.backfillTimer.unref?.();
    this._syncWatchersAndTimer();
  }

  scheduleScan() {
    if (this._stopped || this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      if (this._stopped) return;
      if (this._scanning) {
        this.scheduleScan();
        return;
      }
      this.scan({ maxRecentSessions: 20 }).catch(() => {});
    }, 150);
    this.pending.unref?.();
  }

  stop() {
    this._stopped = true;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    this._watchedDirs.clear();
    if (this.timer) clearInterval(this.timer);
    if (this.backfillTimer) clearTimeout(this.backfillTimer);
    if (this.pending) clearTimeout(this.pending);
    this.timer = null;
    this._pollMs = null;
    this.backfillTimer = null;
    this.pending = null;
  }
}
