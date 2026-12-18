import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { normalizePreviewText } from '../format.mjs';
import { syncAdapterWatchers } from './poll-policy.mjs';

function parseIsoMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  }
  return null;
}

export function parseGeminiCliChatContent(content, { filePath = '', mtimeMs = Date.now() } = {}) {
  const trimmed = String(content || '').trim();
  if (!trimmed) return [];

  let entries = [];
  let sessionId = basename(filePath).replace(/\.(jsonl|json)$/i, '') || 'default';
  let workspacePath = null;

  if (trimmed.startsWith('{') && !trimmed.includes('\n')) {
    try {
      const obj = JSON.parse(trimmed);
      if (Array.isArray(obj.messages)) {
        if (obj.sessionId) sessionId = String(obj.sessionId);
        entries = obj.messages;
      } else {
        entries = [obj];
      }
    } catch {
      return [];
    }
  } else if (trimmed.startsWith('{') && trimmed.endsWith('}') && !trimmed.includes('\n{"type"')) {
    try {
      const obj = JSON.parse(trimmed);
      if (Array.isArray(obj.messages)) {
        if (obj.sessionId) sessionId = String(obj.sessionId);
        entries = obj.messages;
      }
    } catch {
      entries = [];
    }
  }

  if (entries.length === 0) {
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim();
      if (!l) continue;
      try {
        entries.push(JSON.parse(l));
      } catch {}
    }
  }

  const turns = [];
  let lastUserMs = null;
  let lastUserPrompt = null;

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'session_metadata') {
      if (e.sessionId) sessionId = String(e.sessionId);
      if (typeof e.workspacePath === 'string' && e.workspacePath.trim()) {
        workspacePath = e.workspacePath.trim();
      }
      continue;
    }
    if (e.type === 'user' || e.role === 'user') {
      const ts = parseIsoMs(e.timestamp);
      if (ts !== null) lastUserMs = ts;
      const rawPrompt = typeof e.content === 'string' ? normalizePreviewText(e.content) : null;
      if (rawPrompt) lastUserPrompt = rawPrompt;
      continue;
    }
    if (e.type !== 'gemini' && e.role !== 'model') continue;
    const tok = e.tokens;
    if (!tok || typeof tok !== 'object') continue;

    const totalInputTokens = Math.max(0, Math.round(Number(tok.input) || 0));
    const cacheRead = Math.min(totalInputTokens, Math.max(0, Math.round(Number(tok.cached) || 0)));
    const uncached = totalInputTokens - cacheRead;
    const outputTokens = Math.max(0, Math.round(Number(tok.output) || 0));
    const rawThought = tok.thoughts ?? tok.thought;
    const thinkingTokens =
      rawThought !== null && rawThought !== undefined && Number.isFinite(Number(rawThought)) && Number(rawThought) >= 0
        ? Math.round(Number(rawThought))
        : null;
    if (totalInputTokens === 0 && outputTokens === 0) continue;

    const completedAtMs = parseIsoMs(e.timestamp) ?? Math.round(mtimeMs);
    const startedAtMs = lastUserMs !== null && lastUserMs <= completedAtMs ? lastUserMs : null;
    const durationMs = startedAtMs !== null && completedAtMs > startedAtMs ? completedAtMs - startedAtMs : null;
    const turnId = String(e.id || `${i}`);

    turns.push({
      turnUid: `gemini-cli:${sessionId}:${turnId}`,
      tool: 'gemini-cli',
      host: 'gemini-cli',
      sessionId,
      turnId,
      model: typeof e.model === 'string' && e.model.trim() ? e.model.trim() : 'gemini-2.5-pro',
      workspacePath,
      startedAtMs,
      completedAtMs,
      callCount: 1,
      totalInputTokens,
      uncachedInputTokens: uncached,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      outputTokens,
      thinkingTokens,
      durationMs,
      promptPreview: lastUserPrompt,
      replyPreview: normalizePreviewText(e.content),
    });
    lastUserMs = null;
    lastUserPrompt = null;
  }

  return turns;
}

export class GeminiCliAdapter {
  constructor({ store, onTurns, geminiRoot = join(homedir(), '.gemini'), isEnabled = () => true } = {}) {
    this.store = store;
    this.onTurns = onTurns;
    this.geminiRoot = geminiRoot;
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

  listChatFiles() {
    const tmpDir = join(this.geminiRoot, 'tmp');
    if (!existsSync(tmpDir)) return [];
    const out = [];
    try {
      for (const proj of readdirSync(tmpDir, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue;
        const chatsDir = join(tmpDir, proj.name, 'chats');
        if (!existsSync(chatsDir)) continue;
        for (const fn of readdirSync(chatsDir)) {
          if (fn.startsWith('checkpoint-')) continue;
          if (!fn.endsWith('.jsonl') && !fn.endsWith('.json')) continue;
          const fp = join(chatsDir, fn);
          try {
            const st = statSync(fp);
            out.push({ fp, mtimeMs: st.mtimeMs, sizeBytes: st.size });
          } catch {}
        }
      }
    } catch {}
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async scan({ maxRecentFiles = 30 } = {}) {
    if (this.isEnabled && !this.isEnabled()) return [];
    if (this._scanning) return [];
    this._scanning = true;
    const runPromise = (async () => {
      try {
        const discovered = this.listChatFiles();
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
            const content = readFileSync(item.fp, 'utf8');
            const turns = parseGeminiCliChatContent(content, { filePath: item.fp, mtimeMs: item.mtimeMs });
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
      dirs: [join(this.geminiRoot, 'tmp')],
      watchedDirs: this._watchedDirs,
      watchers: this.watchers,
      fallbackMs: 4000,
      createWatcher: (dir) =>
        watch(dir, { recursive: true }, (_, fn) => {
          if (typeof fn === 'string' && (fn.endsWith('.jsonl') || fn.endsWith('.json'))) this.scheduleScan();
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
