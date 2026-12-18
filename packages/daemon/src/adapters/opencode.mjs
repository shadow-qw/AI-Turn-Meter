import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncAdapterWatchers } from './poll-policy.mjs';

function defaultOpenCodeRoots(homeDir = homedir()) {
  const roots = [
    join(homeDir, '.local', 'share', 'opencode'),
    join(homeDir, 'Library', 'Application Support', 'opencode'),
  ];
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) {
    const custom = join(xdg, 'opencode');
    if (!roots.includes(custom)) roots.unshift(custom);
  }
  return roots;
}

function unixToMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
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

export function parseOpenCodeMessageRecord(msgData, { sessionId, workspacePath = null, fallbackTimeMs = null, rowId = null } = {}) {
  if (!msgData || typeof msgData !== 'object') return null;
  if (msgData.role && msgData.role !== 'assistant') return null;
  const tokens = msgData.tokens;
  if (!tokens || typeof tokens !== 'object') return null;

  const uncachedInput = Math.max(0, Math.round(Number(tokens.input) || 0));
  const cacheRead = Math.max(0, Math.round(Number(tokens.cache?.read) || 0));
  const cacheWrite = Math.max(0, Math.round(Number(tokens.cache?.write) || 0));
  const outputTokens = Math.max(0, Math.round(Number(tokens.output) || 0));
  const rawReasoning = tokens.reasoning;
  const thinkingTokens =
    rawReasoning !== null &&
    rawReasoning !== undefined &&
    rawReasoning !== '' &&
    Number.isFinite(Number(rawReasoning)) &&
    Number(rawReasoning) >= 0
      ? Math.round(Number(rawReasoning))
      : null;
  const totalInputTokens = uncachedInput + cacheRead + cacheWrite;
  if (totalInputTokens === 0 && outputTokens === 0) return null;

  const sid = String(sessionId || msgData.sessionID || 'default');
  const msgId = String(
    msgData.id || msgData.messageID || rowId || fallbackTimeMs || `${sid}:${totalInputTokens}:${outputTokens}`
  );
  const model =
    (typeof msgData.model?.modelID === 'string' && msgData.model.modelID.trim()) ||
    (typeof msgData.modelID === 'string' && msgData.modelID.trim()) ||
    (typeof msgData.model === 'string' && msgData.model.trim()) ||
    'unknown';
  const createdMs = unixToMs(msgData.time?.created ?? msgData.timestamp);
  const completedMs = unixToMs(msgData.time?.completed ?? msgData.timestamp ?? fallbackTimeMs);
  const safeCompleted = completedMs ?? Date.now();
  const safeStarted = createdMs !== null && createdMs <= safeCompleted ? createdMs : null;
  const durationMs = safeStarted !== null && safeCompleted > safeStarted ? safeCompleted - safeStarted : null;
  const explicitCost = Number(msgData.cost);

  return {
    turnUid: `opencode:${sid}:${msgId}`,
    tool: 'opencode',
    host: 'opencode',
    sessionId: sid,
    turnId: msgId,
    model,
    workspacePath: workspacePath || msgData.path?.root || msgData.path?.cwd || null,
    startedAtMs: safeStarted,
    completedAtMs: safeCompleted,
    callCount: 1,
    totalInputTokens,
    uncachedInputTokens: uncachedInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens,
    thinkingTokens,
    durationMs,
    explicitCostUsd: Number.isFinite(explicitCost) && explicitCost > 0 ? explicitCost : null,
  };
}

export function parseOpenCodeDatabase(db, { maxRecentMessages = 2000 } = {}) {
  if (!db) return [];
  const hasMsg = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message'`).get();
  if (!hasMsg) return [];
  const hasSess = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session'`).get());

  const sessionMap = new Map();
  if (hasSess) {
    try {
      for (const s of db.prepare(`SELECT id, directory FROM session`).all()) {
        if (s?.id) sessionMap.set(s.id, s.directory || null);
      }
    } catch {}
  }

  const limitClause = Number.isFinite(maxRecentMessages) ? `LIMIT ${Math.max(1, Math.trunc(maxRecentMessages))}` : '';
  const rows = db
    .prepare(`SELECT id, session_id, time_created, data FROM message ORDER BY time_created DESC ${limitClause}`)
    .all();
  const turns = [];
  for (const r of rows) {
    if (!r?.data) continue;
    let parsed;
    try {
      parsed = JSON.parse(r.data);
    } catch {
      continue;
    }
    const t = parseOpenCodeMessageRecord(parsed, {
      sessionId: r.session_id || parsed.sessionID,
      workspacePath: sessionMap.get(r.session_id || parsed.sessionID) || null,
      fallbackTimeMs: unixToMs(r.time_created),
      rowId: r.id ?? null,
    });
    if (t) turns.push(t);
  }
  return turns;
}

export class OpenCodeAdapter {
  constructor({ store, onTurns, opencodeRoot = null, isEnabled = () => true } = {}) {
    this.store = store;
    this.onTurns = onTurns;
    this.roots = opencodeRoot ? [opencodeRoot] : defaultOpenCodeRoots();
    this.isEnabled = isEnabled;
    this.watchers = [];
    this._watchedDirs = new Set();
    this._pollMs = null;
    this.fileMtimes = new Map();
    this.timer = null;
    this.backfillTimer = null;
    this.pending = null;
    this._scanning = false;
    this._scanPromise = null;
    this._stopped = false;
    this.lastScanError = null;
    this.lastScanStats = null;
  }

  waitIdle() {
    return this._scanPromise ? this._scanPromise.catch(() => {}) : Promise.resolve();
  }

  _discoverLegacyJsonFiles() {
    const out = [];
    const scanMsgDir = (dir, sessionDirMap = null) => {
      if (!existsSync(dir)) return;
      try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, ent.name);
          if (ent.isDirectory()) {
            scanMsgDir(full, sessionDirMap);
          } else if (ent.isFile() && ent.name.endsWith('.json')) {
            try {
              const st = statSync(full);
              out.push({ fp: full, mtimeMs: st.mtimeMs, sizeBytes: st.size, sessionDirMap });
            } catch {}
          }
        }
      } catch {}
    };

    for (const root of this.roots) {
      if (!existsSync(root)) continue;
      scanMsgDir(join(root, 'storage', 'message'));
      const projDir = join(root, 'project');
      if (existsSync(projDir)) {
        try {
          for (const pEnt of readdirSync(projDir, { withFileTypes: true })) {
            if (!pEnt.isDirectory()) continue;
            scanMsgDir(join(projDir, pEnt.name, 'storage', 'session', 'message'));
          }
        } catch {}
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async scan({ maxRecentFiles = 60 } = {}) {
    if (this.isEnabled && !this.isEnabled()) return [];
    if (this._scanning) return [];
    this._scanning = true;
    const runPromise = (async () => {
      try {
        const scanStats = {
          filesDiscovered: 0,
          filesConsidered: 0,
          filesSkipped: 0,
          filesParsed: 0,
          filesFailed: 0,
          turnsParsed: 0,
          errorFiles: [],
        };
        const changed = [];

        // 1. SQLite opencode.db
        for (const root of this.roots) {
          const dbPath = join(root, 'opencode.db');
          if (!existsSync(dbPath)) continue;
          scanStats.filesDiscovered += 1;
          scanStats.filesConsidered += 1;
          let st;
          try {
            st = statSync(dbPath);
          } catch {
            continue;
          }
          let walSig = '0:0';
          try {
            const ws = statSync(`${dbPath}-wal`);
            walSig = `${ws.mtimeMs}:${ws.size}`;
          } catch {}
          const sigKey = `${st.mtimeMs}:${st.size}:${walSig}`;
          const prevDb = this.fileMtimes.get(dbPath);
          if (prevDb?.sig === sigKey && (Number.isFinite(maxRecentFiles) || prevDb.fullScanned)) {
            scanStats.filesSkipped += 1;
            continue;
          }
          let db = null;
          try {
            db = openReadOnlySqlite(dbPath);
            const maxRows = Number.isFinite(maxRecentFiles) ? maxRecentFiles * 40 : Infinity;
            const turns = parseOpenCodeDatabase(db, { maxRecentMessages: maxRows });
            scanStats.filesParsed += 1;
            scanStats.turnsParsed += turns.length;
            if (turns.length > 0 && typeof this.store.upsertTurnsBatch === 'function') {
              const batch = this.store.upsertTurnsBatch(turns, { enrichChanged: Boolean(this.onTurns) || turns.length <= 200 });
              if (batch.changedCount > 0) changed.push(...batch.changedRecords);
            } else {
              for (const t of turns) {
                const res = this.store.upsertTurn(t);
                if (res.changed) changed.push(res.record);
              }
            }
            this.fileMtimes.set(dbPath, {
              sig: sigKey,
              fullScanned: Boolean(prevDb?.sig === sigKey && prevDb?.fullScanned) || !Number.isFinite(maxRecentFiles),
              mtimeMs: st.mtimeMs,
              sizeBytes: st.size,
            });
          } catch (err) {
            scanStats.filesFailed += 1;
            this.lastScanError = err?.message || String(err);
            if (scanStats.errorFiles.length < 3) scanStats.errorFiles.push(dbPath);
          } finally {
            try { db?.close(); } catch {}
          }
        }

        // 2. Legacy JSON files
        const jsonFiles = this._discoverLegacyJsonFiles();
        scanStats.filesDiscovered += jsonFiles.length;
        const sliced = Number.isFinite(maxRecentFiles) ? jsonFiles.slice(0, maxRecentFiles) : jsonFiles;
        scanStats.filesConsidered += sliced.length;
        const legacyTurns = [];
        for (const item of sliced) {
          const prev = this.fileMtimes.get(item.fp);
          if (prev && prev.mtimeMs === item.mtimeMs && prev.sizeBytes === item.sizeBytes) {
            scanStats.filesSkipped += 1;
            continue;
          }
          const persisted = this.store.getIngestedFile?.(item.fp);
          if (persisted && persisted.mtimeMs === item.mtimeMs && persisted.sizeBytes === item.sizeBytes) {
            this.fileMtimes.set(item.fp, { mtimeMs: item.mtimeMs, sizeBytes: item.sizeBytes });
            scanStats.filesSkipped += 1;
            continue;
          }
          try {
            const parsed = JSON.parse(readFileSync(item.fp, 'utf8'));
            const t = parseOpenCodeMessageRecord(parsed, { fallbackTimeMs: item.mtimeMs });
            if (t) legacyTurns.push(t);
            this.fileMtimes.set(item.fp, { mtimeMs: item.mtimeMs, sizeBytes: item.sizeBytes });
            this.store.setIngestedFile?.(item.fp, item.mtimeMs, item.sizeBytes);
            scanStats.filesParsed += 1;
          } catch {
            scanStats.filesFailed += 1;
            if (scanStats.errorFiles.length < 3) scanStats.errorFiles.push(item.fp);
          }
        }
        if (legacyTurns.length > 0) {
          scanStats.turnsParsed += legacyTurns.length;
          if (typeof this.store.upsertTurnsBatch === 'function') {
            const batch = this.store.upsertTurnsBatch(legacyTurns, { enrichChanged: Boolean(this.onTurns) || legacyTurns.length <= 200 });
            if (batch.changedCount > 0) changed.push(...batch.changedRecords);
          } else {
            for (const t of legacyTurns) {
              const res = this.store.upsertTurn(t);
              if (res.changed) changed.push(res.record);
            }
          }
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

  scanGuarded(opts = {}) {
    return this.scan(opts).catch((err) => {
      this.lastScanError = err?.message || String(err);
      return [];
    });
  }

  _syncWatchersAndTimer() {
    if (this._stopped) return;
    const next = syncAdapterWatchers({
      dirs: this.roots.filter(Boolean),
      watchedDirs: this._watchedDirs,
      watchers: this.watchers,
      fallbackMs: 4000,
      createWatcher: (root) =>
        watch(root, { recursive: false }, (_, fn) => {
          if (typeof fn === 'string' && fn.startsWith('opencode.db')) this.scheduleScan();
        }),
    });
    if (!this.timer || this._pollMs !== next.pollMs) {
      if (this.timer) clearInterval(this.timer);
      this._pollMs = next.pollMs;
      this.timer = setInterval(() => {
        if (this._stopped) return;
        this._syncWatchersAndTimer();
        this.scanGuarded({ maxRecentFiles: 40 });
      }, next.pollMs);
      this.timer.unref?.();
    }
  }

  start() {
    this._stopped = false;
    this.scanGuarded({ maxRecentFiles: 40 });
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      if (!this._stopped) this.scanGuarded({ maxRecentFiles: Infinity });
    }, 500);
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
      this.scanGuarded({ maxRecentFiles: 40 });
    }, 200);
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
