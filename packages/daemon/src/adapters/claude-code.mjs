import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { normalizePreviewText } from '../format.mjs';
import {
  accumulateUsageBucket,
  finalizeUsageBuckets,
  normalizeInferenceGeo,
  normalizeServiceTier,
} from '../pricing.mjs';

function parseTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts > 0 && ts < 1e12 ? ts * 1000 : ts;
  }
  if (typeof ts !== 'string' || !ts.trim()) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function toFiniteNonNeg(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return v;
}

function extractClaudeUsageMetrics(u) {
  if (!u || typeof u !== 'object') return null;
  const uncachedInput = toFiniteNonNeg(u.input_tokens) ?? 0;
  const cacheRead = toFiniteNonNeg(u.cache_read_input_tokens) ?? 0;
  const e5m =
    u.cache_creation && typeof u.cache_creation === 'object'
      ? toFiniteNonNeg(u.cache_creation.ephemeral_5m_input_tokens)
      : null;
  const e1h =
    u.cache_creation && typeof u.cache_creation === 'object'
      ? toFiniteNonNeg(u.cache_creation.ephemeral_1h_input_tokens)
      : null;
  const rawCW = toFiniteNonNeg(u.cache_creation_input_tokens);
  const cacheWrite1h = e1h ?? 0;
  const cacheWrite5m = e5m !== null ? e5m : Math.max(0, (rawCW ?? 0) - cacheWrite1h);
  const cacheWrite = Math.max(rawCW ?? 0, cacheWrite5m + cacheWrite1h);
  const output = toFiniteNonNeg(u.output_tokens) ?? 0;
  const thinking =
    toFiniteNonNeg(u.output_tokens_details?.thinking_tokens) ??
    toFiniteNonNeg(u.thinking_tokens) ??
    toFiniteNonNeg(u.reasoning_output_tokens);
  const speedTier = normalizeServiceTier(u.speed);
  const rawTier = normalizeServiceTier(u.service_tier);
  const serviceTier = speedTier || rawTier;
  const inferenceGeo = normalizeInferenceGeo(u.inference_geo);
  return {
    uncachedInput,
    cacheRead,
    cacheWrite,
    cacheWrite5m,
    cacheWrite1h,
    output,
    thinking,
    serviceTier,
    inferenceGeo,
  };
}

function mergeIntervalsMs(intervals) {
  const valid = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  return total + (curEnd - curStart);
}

/**
 * Classify a Claude Code `type === 'user'` JSONL entry.
 * @param {any} obj
 * @returns {'user_prompt' | 'tool_result' | 'meta' | 'ignore'}
 */
function classifyUserEntry(obj) {
  if (obj?.isMeta === true) return 'meta';
  const content = obj?.message?.content ?? obj?.content;

  if (typeof content === 'string') {
    if (obj?.toolUseResult !== undefined) return 'tool_result';
    return content.trim().length > 0 ? 'user_prompt' : 'ignore';
  }

  if (Array.isArray(content)) {
    let hasToolResult = obj?.toolUseResult !== undefined;
    let hasText = false;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result') {
        hasToolResult = true;
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
        hasText = true;
      }
    }
    if (hasToolResult) return 'tool_result';
    if (hasText) return 'user_prompt';
    return 'ignore';
  }

  return obj?.toolUseResult !== undefined ? 'tool_result' : 'ignore';
}

function extractAssistantTextParts(content) {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts;
}

function contentHasToolUse(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === 'object' && block.type === 'tool_use');
}

function setBoundedParserCache(map, key, val, maxSize = 64) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, val);
}

/**
 * Read `[offset, sizeBytes)` from `fp`, holding back an incomplete trailing JSON line (or
 * partially written multi-byte UTF-8 sequence) until the writer finishes flushing it.
 */
function readFileDelta(fp, offset, sizeBytes) {
  const bytesToRead = sizeBytes - offset;
  if (bytesToRead <= 0) {
    return { lines: [], nextOffset: offset };
  }
  const fd = openSync(fp, 'r');
  const buf = Buffer.allocUnsafe(bytesToRead);
  let totalRead = 0;
  try {
    while (totalRead < bytesToRead) {
      const n = readSync(fd, buf, totalRead, bytesToRead - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }
  if (totalRead === 0) {
    return { lines: [], nextOffset: offset };
  }
  const slice = totalRead === buf.length ? buf : buf.subarray(0, totalRead);
  const lastNl = slice.lastIndexOf(0x0a);
  if (lastNl === slice.length - 1) {
    return {
      lines: slice.toString('utf8').split(/\r?\n/),
      nextOffset: offset + totalRead,
    };
  }

  const completeBuf = lastNl >= 0 ? slice.subarray(0, lastNl + 1) : Buffer.alloc(0);
  const trailingBuf = lastNl >= 0 ? slice.subarray(lastNl + 1) : slice;
  const trailingStr = trailingBuf.toString('utf8');
  if (!trailingStr.trim()) {
    return {
      lines: completeBuf.length > 0 ? completeBuf.toString('utf8').split(/\r?\n/) : [],
      nextOffset: offset + totalRead,
    };
  }
  try {
    const parsed = JSON.parse(trailingStr);
    if (parsed && typeof parsed === 'object') {
      return {
        lines: slice.toString('utf8').split(/\r?\n/),
        nextOffset: offset + totalRead,
      };
    }
  } catch {
    // Incomplete trailing line or split UTF-8 code point; defer until next read.
  }

  return {
    lines: completeBuf.length > 0 ? completeBuf.toString('utf8').split(/\r?\n/) : [],
    nextOffset: offset + completeBuf.length,
  };
}

/**
 * Stateful line-by-line parser for Claude Code JSONL transcripts. Both full-file parsing and
 * byte-offset incremental tailing share this single state machine.
 */
export class ClaudeSessionStreamParser {
  constructor({
    sessionId = null,
    workspacePath = null,
    filePath = '',
    tool = 'claude',
    host = 'claude-code',
  } = {}) {
    this.filePath = filePath;
    this.resolvedTool = typeof tool === 'string' && tool.trim() ? tool.trim() : 'claude';
    this.resolvedHost = typeof host === 'string' && host.trim() ? host.trim() : 'claude-code';
    this.resolvedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    this.resolvedWorkspacePath =
      typeof workspacePath === 'string' && workspacePath.trim() ? workspacePath.trim() : null;
    this.resolvedAgentId = null;
    this.current = null;
    this.turnCounter = 0;
    this.finalizedCount = 0;
    this.finalizedTurnUids = new Set();
    this.currentTurnUid = null;
  }

  _finalSessionId() {
    return this.resolvedSessionId || (this.filePath ? basename(this.filePath, '.jsonl') : '') || 'claude-code-session';
  }

  _turnIdFor(rt) {
    return this.resolvedAgentId ? `agent-${this.resolvedAgentId}-turn-${rt.turnIndex}` : `turn-${rt.turnIndex}`;
  }

  _turnUidFor(rt) {
    return this._turnUidFromTurnId(this._turnIdFor(rt));
  }

  _turnUidFromTurnId(turnId) {
    const sessionScope =
      this.resolvedHost === 'claude-code'
        ? this._finalSessionId()
        : `${this.resolvedHost}:${this._finalSessionId()}`;
    return `${this.resolvedTool}:${sessionScope}:${turnId}`;
  }

  _finalizeRawTurn(rt, droppedTurnUids = null) {
    const usageCalls = rt.callOrder.filter((c) => c.hasUsage);
    const turnId = this._turnIdFor(rt);
    const turnUid = this._turnUidFromTurnId(turnId);
    const markDropped = () => {
      if (rt.hadForeignCall && Array.isArray(droppedTurnUids)) {
        droppedTurnUids.push(turnUid);
      }
    };

    if (usageCalls.length === 0) {
      markDropped();
      return null;
    }

    let uncachedInputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let hasThinking = false;
    let advisorCallCount = 0;
    const bucketMap = new Map();

    for (const c of usageCalls) {
      uncachedInputTokens += c.uncachedInput;
      cacheReadTokens += c.cacheRead;
      cacheWriteTokens += c.cacheWrite;
      outputTokens += c.output;
      if (c.thinking !== null) {
        thinkingTokens += c.thinking;
        hasThinking = true;
      }
      accumulateUsageBucket(bucketMap, {
        model: c.model || rt.model,
        serviceTier: c.serviceTier,
        inferenceGeo: c.inferenceGeo,
        uncachedInput: c.uncachedInput,
        cacheRead: c.cacheRead,
        cacheWrite5m: c.cacheWrite5m,
        cacheWrite1h: c.cacheWrite1h,
        output: c.output,
      });

      if (c.advisorIterations && c.advisorIterations.size > 0) {
        for (const adv of c.advisorIterations.values()) {
          if (
            adv.uncachedInput === 0 &&
            adv.cacheRead === 0 &&
            adv.cacheWrite === 0 &&
            adv.output === 0
          ) {
            continue;
          }
          advisorCallCount += 1;
          uncachedInputTokens += adv.uncachedInput;
          cacheReadTokens += adv.cacheRead;
          cacheWriteTokens += adv.cacheWrite;
          outputTokens += adv.output;
          if (adv.thinking !== null) {
            thinkingTokens += adv.thinking;
            hasThinking = true;
          }
          accumulateUsageBucket(bucketMap, {
            model: adv.model,
            serviceTier: adv.serviceTier || c.serviceTier,
            inferenceGeo: adv.inferenceGeo || c.inferenceGeo,
            uncachedInput: adv.uncachedInput,
            cacheRead: adv.cacheRead,
            cacheWrite5m: adv.cacheWrite5m,
            cacheWrite1h: adv.cacheWrite1h,
            output: adv.output,
          });
        }
      }
    }

    const totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
    if (totalInputTokens === 0 && outputTokens === 0) {
      markDropped();
      return null;
    }
    const usageBuckets = finalizeUsageBuckets(bucketMap);

    let replyPreview = null;
    for (let i = rt.callOrder.length - 1; i >= 0; i -= 1) {
      const joined = rt.callOrder[i].textParts.join(' ').trim();
      if (joined) {
        replyPreview = normalizePreviewText(joined);
        if (replyPreview) break;
      }
    }

    const startedAtMs = rt.startedAtMs;
    const completedAtMs = rt.lastAssistantTsMs ?? startedAtMs ?? Date.now();
    const durationMs =
      startedAtMs !== null && completedAtMs >= startedAtMs ? Math.round(completedAtMs - startedAtMs) : null;

    const clampedToolIntervals =
      startedAtMs !== null
        ? rt.toolIntervals
            .map(([s, e]) => [Math.max(startedAtMs, s), Math.min(completedAtMs, e)])
            .filter(([s, e]) => e > s)
        : rt.toolIntervals;
    const toolWaitMs = Math.round(mergeIntervalsMs(clampedToolIntervals));

    let modelActiveMs = null;
    let tpsMethod = 'unavailable';
    if (durationMs !== null) {
      const withoutTools = Math.max(0, durationMs - toolWaitMs);
      if (toolWaitMs > 0 && withoutTools >= 150) {
        modelActiveMs = withoutTools;
        tpsMethod = 'e2e_minus_tools';
      } else if (durationMs >= 150) {
        modelActiveMs = durationMs;
        tpsMethod = 'e2e_turn';
      } else {
        modelActiveMs = durationMs;
        tpsMethod = 'unavailable';
      }
    }

    const denomMs = modelActiveMs !== null && modelActiveMs >= 150 ? modelActiveMs : null;
    const tps =
      denomMs !== null && outputTokens > 0
        ? Number((outputTokens / (denomMs / 1000)).toFixed(1))
        : null;
    if (tps === null) {
      tpsMethod = 'unavailable';
    }

    return {
      turnUid,
      tool: this.resolvedTool,
      host: this.resolvedHost,
      sessionId: this._finalSessionId(),
      turnId,
      model: rt.model,
      workspacePath: rt.workspacePath || this.resolvedWorkspacePath || null,
      startedAtMs,
      completedAtMs,
      callCount: usageCalls.length + advisorCallCount,
      totalInputTokens,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      thinkingTokens: hasThinking ? thinkingTokens : null,
      durationMs,
      modelActiveMs,
      ttftMs: null,
      tps,
      tpsMethod,
      usageBuckets,
      replyPreview,
    };
  }

  feedLines(
    lines,
    {
      isForeignCall = null,
      seenCallKeys = null,
      droppedTurnUids = null,
    } = {}
  ) {
    const foreignMemo = new Map();
    const callIsForeign = (key) => {
      if (typeof isForeignCall !== 'function') return false;
      if (!foreignMemo.has(key)) foreignMemo.set(key, Boolean(isForeignCall(key)));
      return foreignMemo.get(key);
    };

    const dirtyTurns = [];
    let currentDirty = false;
    let addedNewTurnUid = false;
    let needsFullReparse = false;

    const closeCurrent = () => {
      if (!this.current) return;
      const closed = this.current;
      this.current = null;
      currentDirty = false;
      this.finalizedCount += 1;
      const record = this._finalizeRawTurn(closed, droppedTurnUids);
      if (record) {
        dirtyTurns.push(record);
        if (!this.finalizedTurnUids.has(record.turnUid)) {
          this.finalizedTurnUids.add(record.turnUid);
          addedNewTurnUid = true;
        }
        if (this.currentTurnUid === record.turnUid) {
          this.currentTurnUid = null;
        }
      } else if (this.currentTurnUid === this._turnUidFor(closed)) {
        this.currentTurnUid = null;
      }
    };

    const startTurn = (startedAtMs, cwd = null) => {
      closeCurrent();
      this.turnCounter += 1;
      this.current = {
        turnIndex: this.turnCounter,
        model: 'unknown',
        workspacePath: cwd || this.resolvedWorkspacePath || null,
        startedAtMs,
        lastAssistantTsMs: null,
        pendingToolStartMs: null,
        lastToolResultTsMs: null,
        toolIntervals: [],
        calls: new Map(),
        callOrder: [],
        latestRequestlessKeyByMsgId: new Map(),
        callRound: 0,
        needsNextCallRound: false,
        anonSeq: 0,
      };
      currentDirty = true;
      return this.current;
    };

    const flushPendingToolWait = (turn) => {
      if (
        turn &&
        turn.pendingToolStartMs !== null &&
        turn.lastToolResultTsMs !== null &&
        turn.lastToolResultTsMs > turn.pendingToolStartMs
      ) {
        turn.toolIntervals.push([turn.pendingToolStartMs, turn.lastToolResultTsMs]);
      }
      if (turn) {
        turn.pendingToolStartMs = null;
        turn.lastToolResultTsMs = null;
      }
    };

    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;

      if (!this.resolvedSessionId && typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
        if (this.finalizedCount > 0) needsFullReparse = true;
        this.resolvedSessionId = obj.sessionId.trim();
      }
      if (!this.resolvedAgentId && typeof obj.agentId === 'string' && obj.agentId.trim()) {
        if (this.finalizedCount > 0) needsFullReparse = true;
        this.resolvedAgentId = obj.agentId.trim();
      }
      const lineCwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : null;
      if (lineCwd) {
        if (!this.resolvedWorkspacePath) this.resolvedWorkspacePath = lineCwd;
        if (this.current && !this.current.workspacePath) {
          this.current.workspacePath = lineCwd;
          currentDirty = true;
        }
      }

      const tsMs = parseTimestampMs(obj.timestamp);

      if (obj.type === 'user') {
        const kind = classifyUserEntry(obj);
        if (kind === 'user_prompt') {
          startTurn(tsMs, lineCwd);
        } else if (kind === 'tool_result' && this.current) {
          this.current.needsNextCallRound = true;
          if (tsMs !== null) {
            if (this.current.pendingToolStartMs === null && this.current.lastAssistantTsMs !== null) {
              this.current.pendingToolStartMs = this.current.lastAssistantTsMs;
            }
            if (this.current.lastToolResultTsMs === null || tsMs > this.current.lastToolResultTsMs) {
              this.current.lastToolResultTsMs = tsMs;
            }
          }
          currentDirty = true;
        }
        continue;
      }

      if (obj.type !== 'assistant') continue;
      if (obj.isApiErrorMessage === true) continue;

      const msg = obj.message;
      if (!msg || typeof msg !== 'object') continue;

      const rawMsgId = typeof msg.id === 'string' ? msg.id.trim() : '';
      const rawReqId = typeof obj.requestId === 'string' ? obj.requestId.trim() : '';
      const tsKey =
        typeof obj.timestamp === 'string' && obj.timestamp.trim()
          ? obj.timestamp.trim()
          : tsMs !== null
            ? String(tsMs)
            : '';

      if (rawMsgId) {
        const rawUuid = typeof obj.uuid === 'string' ? obj.uuid.trim() : '';
        const scopeSessionId =
          (typeof obj.sessionId === 'string' && obj.sessionId.trim()) || this._finalSessionId();
        const callKey = rawReqId
          ? `${rawMsgId}|${rawReqId}`
          : rawUuid
            ? `${rawMsgId}||${rawUuid}|${tsKey}`
            : tsKey
              ? `${rawMsgId}||${tsKey}`
              : `${rawMsgId}||${scopeSessionId}`;
        seenCallKeys?.add(callKey);
        if (callIsForeign(callKey)) {
          if (this.current) {
            this.current.hadForeignCall = true;
            currentDirty = true;
          }
          continue;
        }
      }

      const rawModel = typeof msg.model === 'string' ? msg.model.trim() : '';
      if (rawModel === '<synthetic>') continue;

      const usage = msg.usage;
      const hasUsage = Boolean(usage && typeof usage === 'object');
      const textParts = extractAssistantTextParts(msg.content);
      const hasToolUse = contentHasToolUse(msg.content);

      if (!hasUsage && textParts.length === 0 && !hasToolUse) continue;

      if (!this.current) {
        startTurn(tsMs, lineCwd);
      }
      if (this.current.needsNextCallRound) {
        this.current.callRound += 1;
        this.current.needsNextCallRound = false;
      }
      currentDirty = true;

      const nextMetrics = hasUsage ? extractClaudeUsageMetrics(usage) : null;
      let callMapKey;
      if (rawMsgId && rawReqId) {
        callMapKey = `${rawMsgId}|${rawReqId}`;
      } else if (rawMsgId) {
        const prevKey = this.current.latestRequestlessKeyByMsgId.get(rawMsgId);
        const prevEntry = prevKey ? this.current.calls.get(prevKey) : null;
        const canReuseStreaming =
          Boolean(prevEntry) &&
          prevEntry.callRound === this.current.callRound &&
          (prevEntry.lastTsKey === tsKey ||
            (prevEntry.stopReason === null &&
              (!nextMetrics ||
                !prevEntry.hasUsage ||
                (prevEntry.uncachedInput === nextMetrics.uncachedInput &&
                  prevEntry.cacheRead === nextMetrics.cacheRead &&
                  prevEntry.cacheWrite === nextMetrics.cacheWrite))));
        if (canReuseStreaming) {
          callMapKey = prevKey;
        } else {
          callMapKey = `${rawMsgId}||${tsKey || 'notime'}#${(this.current.anonSeq += 1)}`;
          this.current.latestRequestlessKeyByMsgId.set(rawMsgId, callMapKey);
        }
      } else {
        callMapKey =
          typeof obj.uuid === 'string' && obj.uuid.trim()
            ? obj.uuid.trim()
            : `anon-${(this.current.anonSeq += 1)}`;
      }

      const isNewCall = !this.current.calls.has(callMapKey);
      if (isNewCall && this.current.lastToolResultTsMs !== null) {
        flushPendingToolWait(this.current);
      }

      if (rawModel && rawModel.toLowerCase() !== 'unknown') {
        this.current.model = rawModel;
      }
      if (this.current.startedAtMs === null && tsMs !== null) {
        this.current.startedAtMs = tsMs;
      }
      if (tsMs !== null && (this.current.lastAssistantTsMs === null || tsMs > this.current.lastAssistantTsMs)) {
        this.current.lastAssistantTsMs = tsMs;
      }

      if (hasToolUse && tsMs !== null && this.current.lastToolResultTsMs === null) {
        this.current.pendingToolStartMs = tsMs;
      }

      let entry = this.current.calls.get(callMapKey);
      if (!entry) {
        entry = {
          id: rawMsgId || callMapKey,
          model: null,
          callRound: this.current.callRound,
          lastTsKey: tsKey,
          stopReason: null,
          hasUsage: false,
          uncachedInput: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          output: 0,
          thinking: null,
          serviceTier: null,
          inferenceGeo: null,
          advisorIterations: new Map(),
          textParts: [],
          seenTexts: new Set(),
        };
        this.current.calls.set(callMapKey, entry);
        this.current.callOrder.push(entry);
      }
      entry.lastTsKey = tsKey;
      if (typeof msg.stop_reason === 'string' && msg.stop_reason.trim()) {
        entry.stopReason = msg.stop_reason.trim();
      }
      if (rawModel && rawModel.toLowerCase() !== 'unknown') {
        entry.model = rawModel;
      }

      if (hasUsage && nextMetrics) {
        entry.hasUsage = true;
        entry.uncachedInput = Math.max(entry.uncachedInput, nextMetrics.uncachedInput);
        entry.cacheRead = Math.max(entry.cacheRead, nextMetrics.cacheRead);
        entry.cacheWrite1h = Math.max(entry.cacheWrite1h, nextMetrics.cacheWrite1h);
        entry.cacheWrite = Math.max(entry.cacheWrite, nextMetrics.cacheWrite);
        entry.cacheWrite5m = Math.max(0, entry.cacheWrite - entry.cacheWrite1h);
        entry.output = Math.max(entry.output, nextMetrics.output);
        if (nextMetrics.thinking !== null) {
          entry.thinking =
            entry.thinking === null ? nextMetrics.thinking : Math.max(entry.thinking, nextMetrics.thinking);
        }
        if (nextMetrics.serviceTier) entry.serviceTier = nextMetrics.serviceTier;
        if (nextMetrics.inferenceGeo) entry.inferenceGeo = nextMetrics.inferenceGeo;

        if (Array.isArray(usage.iterations)) {
          for (let idx = 0; idx < usage.iterations.length; idx += 1) {
            const iter = usage.iterations[idx];
            if (!iter || typeof iter !== 'object' || iter.type !== 'advisor_message') continue;
            const advModel =
              (typeof iter.model === 'string' && iter.model.trim()) ||
              (typeof obj.advisorModel === 'string' && obj.advisorModel.trim()) ||
              '';
            if (!advModel) continue;
            const advMetrics = extractClaudeUsageMetrics(iter);
            if (!advMetrics) continue;
            let advEntry = entry.advisorIterations.get(idx);
            if (!advEntry) {
              advEntry = {
                model: advModel,
                uncachedInput: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cacheWrite5m: 0,
                cacheWrite1h: 0,
                output: 0,
                thinking: null,
                serviceTier: null,
                inferenceGeo: null,
              };
              entry.advisorIterations.set(idx, advEntry);
            }
            advEntry.model = advModel;
            advEntry.uncachedInput = Math.max(advEntry.uncachedInput, advMetrics.uncachedInput);
            advEntry.cacheRead = Math.max(advEntry.cacheRead, advMetrics.cacheRead);
            advEntry.cacheWrite1h = Math.max(advEntry.cacheWrite1h, advMetrics.cacheWrite1h);
            advEntry.cacheWrite = Math.max(advEntry.cacheWrite, advMetrics.cacheWrite);
            advEntry.cacheWrite5m = Math.max(0, advEntry.cacheWrite - advEntry.cacheWrite1h);
            advEntry.output = Math.max(advEntry.output, advMetrics.output);
            if (advMetrics.thinking !== null) {
              advEntry.thinking =
                advEntry.thinking === null
                  ? advMetrics.thinking
                  : Math.max(advEntry.thinking, advMetrics.thinking);
            }
            if (advMetrics.serviceTier) advEntry.serviceTier = advMetrics.serviceTier;
            if (advMetrics.inferenceGeo) advEntry.inferenceGeo = advMetrics.inferenceGeo;
          }
        }
      }

      for (const part of textParts) {
        if (!entry.seenTexts.has(part)) {
          entry.seenTexts.add(part);
          entry.textParts.push(part);
        }
      }
    }

    if (this.current && currentDirty) {
      const record = this._finalizeRawTurn(this.current, droppedTurnUids);
      if (record) {
        dirtyTurns.push(record);
        if (this.currentTurnUid !== record.turnUid && !this.finalizedTurnUids.has(record.turnUid)) {
          addedNewTurnUid = true;
        }
        this.currentTurnUid = record.turnUid;
      } else {
        this.currentTurnUid = null;
      }
    }

    const allTurnUids = new Set(this.finalizedTurnUids);
    if (this.currentTurnUid) allTurnUids.add(this.currentTurnUid);

    return {
      needsFullReparse,
      turns: dirtyTurns,
      allTurnUids,
      addedNewTurnUid,
    };
  }
}

/**
 * Parse a Claude Code local session JSONL (`~/.claude/projects/<encoded-project>/*.jsonl`)
 * into normalized TurnRecord inputs.
 *
 * @param {string} content
 * @param {{ sessionId?: string | null, workspacePath?: string | null, filePath?: string }} [opts]
 */
export function parseClaudeCodeSessionContent(
  content,
  {
    sessionId = null,
    workspacePath = null,
    filePath = '',
    tool = 'claude',
    host = 'claude-code',
    // Cross-file dedupe: resumed/forked sessions copy earlier API calls (same message.id +
    // requestId) into a new file. Calls for which isForeignCall(key) is true belong to another
    // file and are skipped; every key seen is added to seenCallKeys; turns left empty only
    // because their calls were skipped get their turnUid pushed to droppedTurnUids.
    isForeignCall = null,
    seenCallKeys = null,
    droppedTurnUids = null,
  } = {}
) {
  if (typeof content !== 'string' || !content.trim()) return [];
  const parser = new ClaudeSessionStreamParser({ sessionId, workspacePath, filePath, tool, host });
  const { turns } = parser.feedLines(content.split(/\r?\n/), {
    isForeignCall,
    seenCallKeys,
    droppedTurnUids,
  });
  return turns;
}

// Claude Code names each main transcript after its session UUID. A forked session's file can still
// carry the source session's id on the lines it copied, so the file name is the session identity.
const SESSION_FILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fileOrderMs(st) {
  const born = Number(st.birthtimeMs);
  return born > 0 ? Math.min(born, st.mtimeMs) : st.mtimeMs;
}

export class ClaudeCodeAdapter {
  constructor({
    store,
    onTurns,
    claudeRoot = join(homedir(), '.claude'),
    additionalRoots = [],
    isEnabled = () => true,
  }) {
    this.store = store;
    this.onTurns = onTurns;
    this.claudeRoot = claudeRoot;
    this.projectsDir = join(claudeRoot, 'projects');
    this.roots = [
      { projectsDir: this.projectsDir, host: 'claude-code', tool: 'claude' },
      ...(Array.isArray(additionalRoots) ? additionalRoots : []).map((root) => ({
        projectsDir: typeof root?.projectsDir === 'string' ? root.projectsDir : join(root?.root || '', 'projects'),
        host: root?.host || 'claude',
        tool: root?.tool || 'claude',
      })),
    ].filter((root) => root.projectsDir);
    this.isEnabled = isEnabled;
    this.fileMtimes = new Map();
    this.fileParsers = new Map();
    this.stalledFiles = new Map();
    this._inPendingResetPass = false;
    this.watchers = [];
    this.timer = null;
    this.backfillTimer = null;
    this.pending = null;
    this.readFileCallsForTests = 0;
  }

  _listSessionFilesInRoot({ projectsDir, host, tool }) {
    const results = [];
    if (!existsSync(projectsDir)) return results;

    let projDirs;
    try {
      projDirs = readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return results;
    }

    for (const projEnt of projDirs) {
      if (!projEnt.isDirectory()) continue;
      const projPath = join(projectsDir, projEnt.name);
      let entries;
      try {
        entries = readdirSync(projPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (ent.isFile() && ent.name.endsWith('.jsonl')) {
          const fp = join(projPath, ent.name);
          const base = basename(ent.name, '.jsonl');
          try {
            const st = statSync(fp);
            results.push({
              fp,
              sessionId: base,
              // Session id the turns are filed under. Legacy top-level agent-*.jsonl files keep the
              // session id recorded in their lines.
              ownSessionId: SESSION_FILE_UUID_RE.test(base) ? base : null,
              projectDir: projEnt.name,
              host,
              tool,
              mtimeMs: st.mtimeMs,
              orderMs: fileOrderMs(st),
              sizeBytes: st.size,
              ino: st.ino,
            });
          } catch {
            // File may have been removed mid-scan
          }
        } else if (ent.isDirectory() && ent.name !== 'memory') {
          const subDir = join(projPath, ent.name, 'subagents');
          if (!existsSync(subDir)) continue;
          let subEntries;
          try {
            subEntries = readdirSync(subDir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const subEnt of subEntries) {
            if (!subEnt.isFile() || !subEnt.name.endsWith('.jsonl')) continue;
            const fp = join(subDir, subEnt.name);
            try {
              const st = statSync(fp);
              results.push({
                fp,
                sessionId: ent.name,
                ownSessionId: ent.name,
                projectDir: projEnt.name,
                host,
                tool,
                mtimeMs: st.mtimeMs,
                orderMs: fileOrderMs(st),
                sizeBytes: st.size,
                ino: st.ino,
              });
            } catch {
              // File may have been removed mid-scan
            }
          }
        }
      }
    }

    return results;
  }

  listSessionFiles() {
    const results = [];
    const seenPaths = new Set();
    for (const root of this.roots) {
      for (const file of this._listSessionFilesInRoot(root)) {
        if (seenPaths.has(file.fp)) continue;
        seenPaths.add(file.fp);
        results.push(file);
      }
    }
    return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  scan({ maxRecentFiles = 30 } = {}) {
    if (this.isEnabled && !this.isEnabled()) return [];

    const resetPending = Boolean(this.store.ingestResetPending);
    if (resetPending && !this._inPendingResetPass) {
      this._inPendingResetPass = true;
      this.fileParsers.clear();
      this.fileMtimes.clear();
    } else if (!resetPending) {
      this._inPendingResetPass = false;
    }

    const effectiveMaxFiles = resetPending ? Infinity : maxRecentFiles;
    const scanStats = {
      filesDiscovered: 0,
      filesConsidered: 0,
      filesSkipped: 0,
      filesParsed: 0,
      filesFailed: 0,
      turnsParsed: 0,
      errorFiles: [],
    };
    const discoveredFiles = this.listSessionFiles();
    scanStats.filesDiscovered = discoveredFiles.length;
    let files = discoveredFiles;
    if (Number.isFinite(effectiveMaxFiles)) {
      files = files.slice(0, effectiveMaxFiles);
    }
    scanStats.filesConsidered = files.length;

    // Oldest-created first: the original session file owns the API calls that resumed or forked
    // copies of it repeat, and each call is counted exactly once.
    files.sort((a, b) => a.orderMs - b.orderMs || a.mtimeMs - b.mtimeMs || (a.fp < b.fp ? -1 : a.fp > b.fp ? 1 : 0));

    const changed = [];
    let hadReadError = false;
    for (const { fp, ownSessionId, mtimeMs, sizeBytes, ino, host, tool } of files) {
      const mem = this.fileMtimes.get(fp);
      if (mem && mem.mtimeMs === mtimeMs && mem.sizeBytes === sizeBytes) {
        scanStats.filesSkipped += 1;
        continue;
      }

      const cachedIngest = this.store.getIngestedFile?.(fp);
      if (cachedIngest && cachedIngest.mtimeMs === mtimeMs && cachedIngest.sizeBytes === sizeBytes) {
        this.fileMtimes.set(fp, { mtimeMs, sizeBytes });
        scanStats.filesSkipped += 1;
        continue;
      }

      const cachedParser = !resetPending ? this.fileParsers.get(fp) : null;
      const canIncremental = Boolean(
        cachedParser &&
          cachedParser.ino === ino &&
          (sizeBytes > cachedParser.byteOffset ||
            (sizeBytes === cachedParser.byteOffset && mtimeMs === cachedParser.mtimeMs))
      );

      if (canIncremental && sizeBytes === cachedParser.byteOffset) {
        this.fileMtimes.set(fp, { mtimeMs, sizeBytes });
        this.store.setIngestedFile?.(fp, mtimeMs, sizeBytes);
        scanStats.filesSkipped += 1;
        continue;
      }

      const isForeignCall = this.store.isCallOwnedByOtherFile
        ? (key) => this.store.isCallOwnedByOtherFile(key, fp)
        : null;

      let feedResult = null;
      let nextOffset = 0;
      let parserEntry = null;
      const seenCallKeys = new Set();
      const droppedTurnUids = [];

      if (canIncremental) {
        let delta;
        try {
          this.readFileCallsForTests += 1;
          delta = readFileDelta(fp, cachedParser.byteOffset, sizeBytes);
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            hadReadError = true;
            scanStats.filesFailed += 1;
            if (scanStats.errorFiles.length < 3 && !scanStats.errorFiles.includes(fp)) scanStats.errorFiles.push(fp);
          } else {
            scanStats.filesSkipped += 1;
          }
          continue;
        }
        nextOffset = delta.nextOffset;
        const res = cachedParser.parser.feedLines(delta.lines, {
          isForeignCall,
          seenCallKeys,
          droppedTurnUids,
        });
        if (!res.needsFullReparse) {
          feedResult = res;
          parserEntry = cachedParser;
          parserEntry.byteOffset = nextOffset;
          parserEntry.mtimeMs = mtimeMs;
          setBoundedParserCache(this.fileParsers, fp, parserEntry);
        } else {
          this.fileParsers.delete(fp);
          seenCallKeys.clear();
          droppedTurnUids.length = 0;
        }
      }

      const usedIncremental = Boolean(feedResult);
      if (!feedResult) {
        let fullDelta;
        try {
          this.readFileCallsForTests += 1;
          fullDelta = readFileDelta(fp, 0, sizeBytes);
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            hadReadError = true;
            scanStats.filesFailed += 1;
            if (scanStats.errorFiles.length < 3 && !scanStats.errorFiles.includes(fp)) scanStats.errorFiles.push(fp);
          } else {
            scanStats.filesSkipped += 1;
          }
          continue;
        }
        nextOffset = fullDelta.nextOffset;
        const parser = new ClaudeSessionStreamParser({
          filePath: fp,
          sessionId: ownSessionId,
          tool: tool || 'claude',
          host: host || 'claude-code',
        });
        feedResult = parser.feedLines(fullDelta.lines, {
          isForeignCall,
          seenCallKeys,
          droppedTurnUids,
        });
        parserEntry = { ino, byteOffset: nextOffset, mtimeMs, parser };
        setBoundedParserCache(this.fileParsers, fp, parserEntry);
      }

      scanStats.filesParsed += 1;
      scanStats.turnsParsed += feedResult.turns.length;
      this.store.claimCallKeys?.(fp, seenCallKeys);
      if (typeof this.store.upsertTurnsBatch === 'function') {
        const batch = this.store.upsertTurnsBatch(feedResult.turns, {
          enrichChanged: Boolean(this.onTurns) || feedResult.turns.length <= 200,
        });
        if (batch.changedCount > 0) changed.push(...batch.changedRecords);
      } else {
        for (const t of feedResult.turns) {
          const res = this.store.upsertTurn(t);
          if (res.changed) changed.push(res.record);
        }
      }
      // Rows written before turn provenance existed: turns of this file that only repeated calls
      // owned by another file were double counted.
      this.store.deleteTurns?.(droppedTurnUids);
      if (!usedIncremental || feedResult.addedNewTurnUid || droppedTurnUids.length > 0) {
        this.store.syncFileTurns?.(fp, Array.from(feedResult.allTurnUids));
      }
      if (nextOffset === sizeBytes) {
        this.stalledFiles.delete(fp);
        this.fileMtimes.set(fp, { mtimeMs, sizeBytes });
        this.store.setIngestedFile?.(fp, mtimeMs, sizeBytes);
      } else {
        const now = Date.now();
        const prevStall = this.stalledFiles.get(fp);
        const firstSeenAtMs =
          prevStall && prevStall.mtimeMs === mtimeMs && prevStall.sizeBytes === sizeBytes
            ? prevStall.firstSeenAtMs
            : now;
        this.stalledFiles.set(fp, { mtimeMs, sizeBytes, firstSeenAtMs });
        if (now - firstSeenAtMs >= 30_000) {
          this.fileMtimes.set(fp, { mtimeMs, sizeBytes });
          this.store.setIngestedFile?.(fp, mtimeMs, sizeBytes);
        }
      }
    }

    if (resetPending && !Number.isFinite(effectiveMaxFiles) && !hadReadError) {
      this.store.completeIngestReset?.();
      this._inPendingResetPass = false;
    }

    this.lastScanStats = { ...scanStats, changedCount: changed.length };
    if (changed.length > 0 && this.onTurns) {
      this.onTurns(changed);
    }
    return changed;
  }

  start() {
    this.scan({ maxRecentFiles: this.store.ingestResetPending ? Infinity : 24 });
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      this.scan({ maxRecentFiles: Infinity });
    }, 200);
    this.backfillTimer.unref?.();

    for (const root of this.roots) {
      if (!existsSync(root.projectsDir)) continue;
      try {
        const w = watch(root.projectsDir, { recursive: true }, (_, fn) => {
          if (!fn || (typeof fn === 'string' && fn.endsWith('.jsonl'))) {
            this.scheduleScan();
          }
        });
        w.on('error', () => {});
        this.watchers.push(w);
      } catch {
        // Poll fallback covers missing/unwatchable directory
      }
    }

    const pollMs = this.watchers.length > 0 ? 10_000 : 2000;
    this.timer = setInterval(() => this.scan({ maxRecentFiles: 12 }), pollMs);
    this.timer.unref?.();
  }

  scheduleScan() {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      this.scan({ maxRecentFiles: 12 });
    }, 150);
    this.pending.unref?.();
  }

  stop() {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
    if (this.pending) {
      clearTimeout(this.pending);
      this.pending = null;
    }
  }
}
