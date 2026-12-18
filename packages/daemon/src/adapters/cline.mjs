import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizePreviewText } from '../format.mjs';
import { syncAdapterWatchers } from './poll-policy.mjs';

const EXTENSION_HOSTS = [
  ['saoudrizwan.claude-dev', 'cline'],
  ['rooveterinaryinc.roo-cline', 'roo-code'],
];

function defaultClineStorageRoots(homeDir = homedir()) {
  const roots = [];
  for (const appName of ['Code', 'Cursor', 'Windsurf', 'VSCodium']) {
    const base = join(homeDir, 'Library', 'Application Support', appName, 'User', 'globalStorage');
    for (const [extId, host] of EXTENSION_HOSTS) {
      roots.push({ dir: join(base, extId, 'tasks'), host });
    }
  }
  return roots;
}

export function parseClineUiMessages(rawJson, { taskId, host = 'cline', fallbackTimeMs = Date.now() } = {}) {
  let messages;
  try {
    messages = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(messages)) return [];

  const turns = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object' || m.say !== 'api_req_started' || typeof m.text !== 'string') continue;
    let payload;
    try {
      payload = JSON.parse(m.text);
    } catch {
      continue;
    }
    if (!payload || typeof payload !== 'object') continue;
    const uncached = Math.max(0, Math.round(Number(payload.tokensIn) || 0));
    const outputTokens = Math.max(0, Math.round(Number(payload.tokensOut) || 0));
    const cacheWrite = Math.max(0, Math.round(Number(payload.cacheWrites) || 0));
    const cacheRead = Math.max(0, Math.round(Number(payload.cacheReads) || 0));
    const explicitCost = Number(payload.cost);
    const totalInputTokens = uncached + cacheWrite + cacheRead;
    if (totalInputTokens === 0 && outputTokens === 0 && !(Number.isFinite(explicitCost) && explicitCost > 0)) {
      continue;
    }

    const ts = Number(m.ts) > 0 ? Math.round(Number(m.ts)) : Math.round(fallbackTimeMs);
    let replyPreview = null;
    for (let j = i + 1; j < messages.length && j <= i + 4; j += 1) {
      const nextMsg = messages[j];
      if (nextMsg?.say === 'api_req_started') break;
      if (nextMsg?.say === 'text' && typeof nextMsg.text === 'string' && nextMsg.text.trim()) {
        replyPreview = normalizePreviewText(nextMsg.text);
        break;
      }
    }

    const turnId = `${ts}:${i}`;
    turns.push({
      turnUid: `cline:${host}:${taskId}:${turnId}`,
      tool: 'cline',
      host,
      sessionId: String(taskId),
      turnId,
      model:
        (typeof payload.model === 'string' && payload.model.trim()) ||
        (typeof payload.modelId === 'string' && payload.modelId.trim()) ||
        'unknown',
      completedAtMs: ts,
      callCount: 1,
      totalInputTokens,
      uncachedInputTokens: uncached,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens,
      explicitCostUsd: Number.isFinite(explicitCost) && explicitCost > 0 ? explicitCost : null,
      replyPreview,
    });
  }
  return turns;
}

export class ClineAdapter {
  constructor({ store, onTurns, storageRoots = null, isEnabled = () => true } = {}) {
    this.store = store;
    this.onTurns = onTurns;
    this.roots = Array.isArray(storageRoots)
      ? storageRoots.map((r) => (typeof r === 'string' ? { dir: r, host: r.includes('roo') ? 'roo-code' : 'cline' } : r))
      : defaultClineStorageRoots();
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

  listTaskFiles() {
    const out = [];
    for (const { dir, host } of this.roots) {
      if (!dir || !existsSync(dir)) continue;
      try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const fp = join(dir, ent.name, 'ui_messages.json');
          if (!existsSync(fp)) continue;
          try {
            const st = statSync(fp);
            out.push({ fp, taskId: ent.name, host, mtimeMs: st.mtimeMs, sizeBytes: st.size });
          } catch {}
        }
      } catch {}
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async scan({ maxRecentFiles = 30 } = {}) {
    if (this.isEnabled && !this.isEnabled()) return [];
    if (this._scanning) return [];
    this._scanning = true;
    const runPromise = (async () => {
      try {
        const discovered = this.listTaskFiles();
        const listed = Number.isFinite(maxRecentFiles) ? discovered.slice(0, maxRecentFiles) : discovered;
        const scanStats = {
          filesDiscovered: discovered.length,
          filesConsidered: listed.length,
          filesSkipped: 0,
          filesParsed: 0,
          filesFailed: 0,
          turnsParsed: 0,
          errorFiles: [],
        };
        const changed = [];
        for (const item of listed) {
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
            const raw = readFileSync(item.fp, 'utf8');
            const turns = parseClineUiMessages(raw, {
              taskId: item.taskId,
              host: item.host,
              fallbackTimeMs: item.mtimeMs,
            });
            scanStats.filesParsed += 1;
            scanStats.turnsParsed += turns.length;
            if (turns.length > 0) {
              if (typeof this.store.upsertTurnsBatch === 'function') {
                const batch = this.store.upsertTurnsBatch(turns, { enrichChanged: Boolean(this.onTurns) || turns.length <= 200 });
                if (batch.changedCount > 0) changed.push(...batch.changedRecords);
              } else {
                for (const t of turns) {
                  const res = this.store.upsertTurn(t);
                  if (res.changed) changed.push(res.record);
                }
              }
            }
            this.fileMtimes.set(item.fp, { mtimeMs: item.mtimeMs, sizeBytes: item.sizeBytes });
            this.store.setIngestedFile?.(item.fp, item.mtimeMs, item.sizeBytes);
          } catch (err) {
            scanStats.filesFailed += 1;
            this.lastScanError = err?.message || String(err);
            if (scanStats.errorFiles.length < 3) scanStats.errorFiles.push(item.fp);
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
      dirs: this.roots.map((r) => r.dir).filter(Boolean),
      watchedDirs: this._watchedDirs,
      watchers: this.watchers,
      fallbackMs: 4000,
      createWatcher: (dir) =>
        watch(dir, { recursive: true }, (_, fn) => {
          if (typeof fn === 'string' && fn.endsWith('ui_messages.json')) this.scheduleScan();
        }),
    });
    if (!this.timer || this._pollMs !== next.pollMs) {
      if (this.timer) clearInterval(this.timer);
      this._pollMs = next.pollMs;
      this.timer = setInterval(() => {
        if (this._stopped) return;
        this._syncWatchersAndTimer();
        this.scanGuarded({ maxRecentFiles: 20 });
      }, next.pollMs);
      this.timer.unref?.();
    }
  }

  start() {
    this._stopped = false;
    this.scanGuarded({ maxRecentFiles: 20 });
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
      this.scanGuarded({ maxRecentFiles: 20 });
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
