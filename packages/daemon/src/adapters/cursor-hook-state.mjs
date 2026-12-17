import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizeFsPath } from '../auth.mjs';

export function defaultStateDir() {
  return normalizeFsPath(process.env.AI_TURN_METER_STATE_DIR) || join(homedir(), '.local', 'share', 'ai-turn-meter');
}

function normalizeState(state) {
  if (!state || typeof state !== 'object') state = {};
  if (!state.inflight || typeof state.inflight !== 'object') state.inflight = {};
  if (!state.completedGenIds || typeof state.completedGenIds !== 'object') state.completedGenIds = {};
  if (!state.fallbacks || typeof state.fallbacks !== 'object') state.fallbacks = {};
  return state;
}

function loadState(filePath) {
  try {
    return normalizeState(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return normalizeState({});
  }
}

function saveState(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpFile, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmpFile, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

function pruneOldEntries(state, nowMs) {
  const maxAge = 6 * 3600 * 1000;
  for (const [k, v] of Object.entries(state.inflight || {})) {
    if (!v || nowMs - (v.updatedAtMs || v.startedAtMs || 0) > maxAge) {
      delete state.inflight[k];
    }
  }
  for (const [k, ts] of Object.entries(state.completedGenIds || {})) {
    if (typeof ts !== 'number' || nowMs - ts > maxAge) {
      delete state.completedGenIds[k];
    }
  }
  for (const [convId, refKey] of Object.entries(state.fallbacks || {})) {
    if (!state.inflight[refKey]) delete state.fallbacks[convId];
  }
}

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function withFileLock(stateFile, fn, { timeoutMs = 300, staleLockMs = 5000 } = {}) {
  mkdirSync(dirname(stateFile), { recursive: true });
  const lockPath = `${stateFile}.lock`;
  const deadline = Date.now() + timeoutMs;
  let lockFd = null;
  let lastError = null;

  while (lockFd === null) {
    try {
      lockFd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(lockFd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }));
      } catch {}
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        lastError = err;
        break;
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleLockMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        lastError = err;
        break;
      }
      sleepSyncMs(10);
    }
  }

  if (lockFd === null) {
    const lockedError = new Error(`cursor hook state lock unavailable: ${lastError?.code || 'EEXIST'}`);
    lockedError.code = 'CURSOR_HOOK_STATE_LOCK_UNAVAILABLE';
    lockedError.cause = lastError;
    throw lockedError;
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(lockFd);
    } catch {}
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

function activeConversationEntries(state, convId) {
  const entries = [];
  for (const [key, entry] of Object.entries(state.inflight)) {
    if (!entry || typeof entry !== 'object') continue;
    // New-format conversation fallbacks are refs, not duplicated entry objects.
    if (key === convId && entry.generationId != null) continue;
    if (entry.conversationId === convId) entries.push({ key, entry });
  }
  return entries;
}

function refreshConversationFallback(state, convId) {
  const entries = activeConversationEntries(state, convId);
  if (state.inflight[convId]?.generationId != null) delete state.inflight[convId];
  if (entries.length === 1) state.fallbacks[convId] = entries[0].key;
  else delete state.fallbacks[convId];
}

function findInflightEntry(state, convId, inflightKey, genId) {
  const exact = state.inflight[inflightKey];
  if (exact) return exact;
  const refKey = state.fallbacks?.[convId];
  const referenced = refKey ? state.inflight[refKey] : null;
  if (referenced) {
    if (!genId || referenced.generationId === undefined || referenced.generationId === genId) return referenced;
    return null;
  }
  // Backward compatibility with state files written before fallback refs existed.
  const fallback = state.inflight[convId];
  if (!fallback || !genId) return fallback || null;
  return fallback.generationId === undefined || fallback.generationId === genId ? fallback : null;
}

const TOOL_START_EVENTS = new Set(['preToolUse', 'beforeShellExecution', 'beforeMCPExecution']);
const TOOL_END_EVENTS = new Set(['postToolUse', 'postToolUseFailure', 'afterShellExecution', 'afterMCPExecution']);

function toolEventKind(eventName) {
  if (eventName === 'beforeShellExecution' || eventName === 'afterShellExecution') return 'shell';
  if (eventName === 'beforeMCPExecution' || eventName === 'afterMCPExecution') return 'mcp';
  return 'tool';
}

function toolEventKey(eventName, payload) {
  const rawId = typeof payload?.tool_use_id === 'string' ? payload.tool_use_id.trim() : '';
  if (rawId) return `id:${rawId}`;
  return toolEventKind(eventName);
}

function parseOptionalNonNegInt(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
}

function parseEstimatedCostUsd(estimatedCost) {
  if (!estimatedCost || typeof estimatedCost !== 'object') return null;
  const cents =
    typeof estimatedCost.charged_cents === 'number' &&
    Number.isFinite(estimatedCost.charged_cents) &&
    estimatedCost.charged_cents >= 0
      ? estimatedCost.charged_cents
      : typeof estimatedCost.raw_cost_cents === 'number' &&
          Number.isFinite(estimatedCost.raw_cost_cents) &&
          estimatedCost.raw_cost_cents >= 0
        ? estimatedCost.raw_cost_cents
        : null;
  return cents !== null ? cents / 100 : null;
}

/**
 * Process a single Cursor lifecycle hook JSON event into either updated inflight state
 * or a completed normalized turn payload ready for TurnStore.upsertTurn().
 * Uses a short-lived exclusive lockfile to prevent concurrent read-modify-write races
 * across hook invocations or between daemon and offline fallback.
 *
 * @param {object} payload
 * @param {{ stateDir?: string, nowMs?: number, lockTimeoutMs?: number, staleLockMs?: number }} [opts]
 * @returns {object | null}
 */
export function processCursorHookPayload(payload, { stateDir = defaultStateDir(), nowMs = Date.now(), lockTimeoutMs, staleLockMs } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const eventName = payload.hook_event_name || payload.event;
  if (!eventName) return null;

  const workspacePath =
    (Array.isArray(payload.workspace_roots) && payload.workspace_roots[0]) ||
    payload.cwd ||
    null;

  const isFpIsolatedPath = (p) =>
    typeof p === 'string' && /(?:^|[\\/])ai-turn-meter-fp-cwd(?:[\\/]|$)/.test(p);
  if (isFpIsolatedPath(workspacePath) || isFpIsolatedPath(payload.cwd)) {
    return null;
  }

  const stateFile = join(stateDir, 'cursor-inflight.json');
  return withFileLock(stateFile, () => {
    const state = loadState(stateFile);
    pruneOldEntries(state, nowMs);

    const convId = String(payload.conversation_id || 'default');
    const genId = payload.generation_id ? String(payload.generation_id) : null;
    const inflightKey = genId ? `${convId}:${genId}` : convId;

    if (eventName === 'beforeSubmitPrompt') {
      const entry = {
        conversationId: convId,
        generationId: genId,
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
        toolWaitMs: 0,
        toolActiveStartMs: null,
        activeTools: {},
        workspacePath,
      };
      state.inflight[inflightKey] = entry;
      refreshConversationFallback(state, convId);
      saveState(stateFile, state);
      return null;
    }

    if (TOOL_START_EVENTS.has(eventName)) {
      const entry = findInflightEntry(state, convId, inflightKey, genId);
      if (entry) {
        if (!entry.activeTools || typeof entry.activeTools !== 'object') {
          entry.activeTools = {};
        }
        const key = toolEventKey(eventName, payload);
        if (entry.activeTools[key] === undefined) {
          entry.activeTools[key] = nowMs;
        }
        if (entry.toolActiveStartMs === null) {
          entry.toolActiveStartMs = nowMs;
        }
        entry.updatedAtMs = nowMs;
        saveState(stateFile, state);
      }
      return null;
    }

    if (TOOL_END_EVENTS.has(eventName)) {
      const entry = findInflightEntry(state, convId, inflightKey, genId);
      if (entry) {
        const key = toolEventKey(eventName, payload);
        if (entry.activeTools && typeof entry.activeTools === 'object') {
          if (Object.hasOwn(entry.activeTools, key)) {
            delete entry.activeTools[key];
          } else if (key.startsWith('id:')) {
            const fallbackKind = toolEventKind(eventName);
            if (Object.hasOwn(entry.activeTools, fallbackKind)) {
              delete entry.activeTools[fallbackKind];
            }
          }
          if (Object.keys(entry.activeTools).length === 0) {
            if (entry.toolActiveStartMs !== null && nowMs >= entry.toolActiveStartMs) {
              entry.toolWaitMs += nowMs - entry.toolActiveStartMs;
            }
            entry.toolActiveStartMs = null;
          }
        } else {
          if (entry.toolActiveStartMs !== null && nowMs >= entry.toolActiveStartMs) {
            entry.toolWaitMs += nowMs - entry.toolActiveStartMs;
          }
          entry.toolActiveStartMs = null;
        }
        entry.updatedAtMs = nowMs;
        saveState(stateFile, state);
      }
      return null;
    }

    if (eventName === 'afterAgentResponse' || eventName === 'stop') {
      const turnId = genId || `turn-${nowMs}`;
      const dedupKey = `${convId}:${turnId}`;
      if (state.completedGenIds[dedupKey]) {
        return null;
      }

      const entry = findInflightEntry(state, convId, inflightKey, genId);
      const msgText =
        typeof payload.text === 'string' && payload.text.trim()
          ? payload.text
          : typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim()
            ? payload.last_assistant_message
            : null;
      if (
        entry &&
        (msgText || (eventName === 'stop' && entry.toolActiveStartMs !== null))
      ) {
        if (msgText) entry.replyPreview = msgText;
        if (eventName === 'stop' && entry.toolActiveStartMs !== null) {
          if (nowMs >= entry.toolActiveStartMs) {
            entry.toolWaitMs += nowMs - entry.toolActiveStartMs;
          }
          entry.toolActiveStartMs = null;
          entry.activeTools = {};
        }
        entry.updatedAtMs = nowMs;
        saveState(stateFile, state);
      }

      const hasTokens =
        typeof payload.input_tokens === 'number' || typeof payload.output_tokens === 'number';
      if (!hasTokens) {
        return null;
      }

      if (entry && entry.toolActiveStartMs !== null) {
        if (nowMs >= entry.toolActiveStartMs) {
          entry.toolWaitMs += nowMs - entry.toolActiveStartMs;
        }
        entry.toolActiveStartMs = null;
        entry.activeTools = {};
      }

      const startedAtMs = entry?.startedAtMs ?? null;
      const toolWaitMs = entry?.toolWaitMs ?? 0;

      // Cursor docs: input_tokens is inclusive of cache_read_tokens + cache_write_tokens
      const totalInputTokens = Number(payload.input_tokens) || 0;
      const cacheReadTokens = Number(payload.cache_read_tokens) || 0;
      const cacheWriteTokens = Number(payload.cache_write_tokens) || 0;
      const outputTokens = Number(payload.output_tokens) || 0;
      const thinkingTokens = parseOptionalNonNegInt(payload.reasoning_tokens);
      const explicitCostUsd = parseEstimatedCostUsd(payload.estimated_cost);

      let durationMs = null;
      let modelActiveMs = null;
      let tpsMethod = 'unavailable';

      if (startedAtMs !== null && nowMs >= startedAtMs) {
        durationMs = nowMs - startedAtMs;
        const net = durationMs - toolWaitMs;
        if (net >= 150) {
          modelActiveMs = net;
          tpsMethod = toolWaitMs > 0 ? 'e2e_minus_tools' : 'e2e_turn';
        }
      }

      state.completedGenIds[dedupKey] = nowMs;
      delete state.inflight[inflightKey];
      if (state.inflight[convId] === entry) delete state.inflight[convId];
      refreshConversationFallback(state, convId);
      saveState(stateFile, state);

      return {
        turnUid: `cursor:${convId}:${turnId}`,
        tool: 'cursor',
        host: 'cursor-ide',
        sessionId: convId,
        turnId,
        model: payload.model_id || payload.model || 'unknown',
        workspacePath: workspacePath || entry?.workspacePath || null,
        startedAtMs,
        completedAtMs: nowMs,
        callCount: 1,
        totalInputTokens,
        uncachedInputTokens: Math.max(0, totalInputTokens - cacheReadTokens - cacheWriteTokens),
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        thinkingTokens,
        durationMs,
        modelActiveMs,
        ttftMs: null,
        tpsMethod,
        replyPreview: msgText || entry?.replyPreview || null,
        explicitCostUsd,
      };
    }

    return null;
  }, { timeoutMs: lockTimeoutMs, staleLockMs });
}
