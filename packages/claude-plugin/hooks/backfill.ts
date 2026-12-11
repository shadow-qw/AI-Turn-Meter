import type { StepMetrics, TurnRollup } from '../types'

export function totalInput(usage: {
  input_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
}): number {
  return (
    (usage.input_tokens || 0) +
    (usage.cache_creation_input_tokens || 0) +
    (usage.cache_read_input_tokens || 0)
  )
}

function mergeTranscriptUsage(
  previous: TranscriptUsage | null,
  next: TranscriptUsage
): TranscriptUsage {
  if (!previous) return next
  if (totalInput(next) + (next.output_tokens || 0) <= 0) return previous
  if (totalInput(previous) + (previous.output_tokens || 0) <= 0) return next
  return {
    input_tokens: Math.max(previous.input_tokens || 0, next.input_tokens || 0),
    cache_creation_input_tokens: Math.max(
      previous.cache_creation_input_tokens || 0,
      next.cache_creation_input_tokens || 0
    ),
    cache_read_input_tokens: Math.max(
      previous.cache_read_input_tokens || 0,
      next.cache_read_input_tokens || 0
    ),
    output_tokens: Math.max(previous.output_tokens || 0, next.output_tokens || 0),
  }
}

export function tpsOf(outputTokens: number, decodeMs: number | null): number | null {
  return decodeMs !== null && decodeMs >= 150 && outputTokens > 0
    ? Math.round((outputTokens / (decodeMs / 1000)) * 10) / 10
    : null
}

// --- Transcript backfill -------------------------------------------------
// The transcript stores one line per content block of every API response,
// each line repeating the response's usage. Blocks carry completion
// timestamps only, so the decode window is approximated end-to-end: from the
// user message that anchored the response to the response's last block,
// chained within a turn so tool gaps count once.

export type TranscriptUsage = {
  input_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  output_tokens?: number
}

export type TranscriptLine = {
  type?: string
  isSidechain?: boolean
  isApiErrorMessage?: boolean
  isCompactSummary?: boolean
  timestamp?: string
  requestRef?: string
  message?: {
    id?: string
    role?: string
    content?: unknown
    usage?: TranscriptUsage
  }
}

export type ResponseGroup = {
  id: string
  firstBlockMs: number | null
  lastBlockMs: number | null
  texts: string[]
  usage: TranscriptUsage | null
  order: number
}

export type TranscriptEvent =
  | { kind: 'user-input'; ms: number | null; order: number }
  | { kind: 'tool-result'; ms: number | null; order: number }
  | { kind: 'response'; group: ResponseGroup; order: number }

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (const c of content) {
    if (c && typeof c === 'object' && (c as { type?: string }).type === 'text') {
      const t = (c as { text?: string }).text
      if (typeof t === 'string') return t
    }
  }
  return ''
}

/**
 * Lines that look like user input but never start a model turn: slash-command
 * transcripts and skill-injection notices. They are not turn boundaries.
 * Task notifications and interrupts DO start turns and stay boundaries.
 */
function isNonTurnUserLine(text: string): boolean {
  const t = text.trimStart()
  return (
    t.startsWith('<local-command') ||
    t.startsWith('<command-name>') ||
    t.startsWith('Base directory for this skill:') ||
    t.startsWith('[Image: source:') ||
    t.startsWith('[Request interrupted')
  )
}

export function isToolResultLine(line: TranscriptLine): boolean {
  if (line.type !== 'user' || line.isSidechain) return false
  const content = line.message?.content
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      c => c && typeof c === 'object' && (c as { type?: string }).type === 'tool_result'
    )
  )
}

export function isUserInputLine(line: TranscriptLine): boolean {
  if (line.type !== 'user' || line.isSidechain || line.isCompactSummary) return false
  const content = line.message?.content
  if (typeof content === 'string') return content.trim().length > 0
  if (Array.isArray(content) && content.length > 0) {
    return !content.every(
      c => c && typeof c === 'object' && (c as { type?: string }).type === 'tool_result'
    )
  }
  return false
}

/**
 * Parse the transcript into an ordered event stream: user inputs that truly
 * open a turn, tool-result boundaries, and API responses grouped by message id.
 * Ordering is by file position, never by timestamp equality — several system
 * lines can share one millisecond, which makes timestamps useless as turn
 * boundaries.
 */
export function parseTranscriptEvents(text: string): TranscriptEvent[] {
  const events: TranscriptEvent[] = []
  const groups = new Map<string, ResponseGroup>()
  const orderOf = new Map<string, number>()
  let order = 0
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue
    let line: TranscriptLine
    try {
      line = JSON.parse(raw) as TranscriptLine
    } catch {
      continue
    }
    order += 1
    if (isToolResultLine(line)) {
      const ms = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
      events.push({ kind: 'tool-result', ms: Number.isFinite(ms) ? ms : null, order })
      continue
    }
    if (isUserInputLine(line)) {
      const text = textOfContent(line.message?.content)
      if (isNonTurnUserLine(text)) continue
      const ms = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
      events.push({ kind: 'user-input', ms: Number.isFinite(ms) ? ms : null, order })
      continue
    }
    if (line.type !== 'assistant' || line.isSidechain || line.isApiErrorMessage) continue
    const id =
      (typeof line.requestRef === 'string' && line.requestRef) ||
      (typeof line.message?.id === 'string' ? line.message.id : null)
    if (!id) continue
    let group = groups.get(id)
    if (!group) {
      group = {
        id,
        firstBlockMs: null,
        lastBlockMs: null,
        texts: [],
        usage: null,
        order,
      }
      groups.set(id, group)
      orderOf.set(id, order)
    }
    const ms = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
    if (Number.isFinite(ms)) {
      if (group.firstBlockMs === null || ms < group.firstBlockMs) group.firstBlockMs = ms
      if (group.lastBlockMs === null || ms > group.lastBlockMs) group.lastBlockMs = ms
    }
    const usage = line.message?.usage
    if (usage && typeof usage.output_tokens === 'number') {
      group.usage = mergeTranscriptUsage(group.usage, usage)
    }
    const content = line.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const b = block as { type?: string; text?: string }
      if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
        group.texts.push(b.text)
      }
    }
  }
  for (const [id, group] of groups) {
    events.push({ kind: 'response', group, order: orderOf.get(id) ?? group.order })
  }
  return events.sort((a, b) => a.order - b.order)
}

function stepFromGroup(group: ResponseGroup, windowStartMs: number | null): StepMetrics | null {
  const usage = group.usage
  if (!usage || typeof usage.output_tokens !== 'number') return null
  const inputTokens = totalInput(usage)
  const outputTokens = usage.output_tokens
  if (inputTokens + outputTokens <= 0) return null
  const anchorMs =
    windowStartMs !== null && group.lastBlockMs !== null && group.lastBlockMs > windowStartMs
      ? windowStartMs
      : group.firstBlockMs
  const decodeMs =
    anchorMs !== null && group.lastBlockMs !== null && group.lastBlockMs > anchorMs
      ? Math.round(group.lastBlockMs - anchorMs)
      : null
  return {
    turnId: `backfill:${group.id}`,
    index: group.order,
    texts: group.texts.filter(t => t.length > 0),
    outputTokens,
    inputTokens,
    cacheReadTokens: usage.cache_read_input_tokens || 0,
    decodeMs,
    ttftMs: null,
    tps: tpsOf(outputTokens, decodeMs),
    source: 'backfill',
  }
}

/**
 * Group the transcript's responses into turns, bounded by user-input events
 * in file order, and roll each into its badge metrics. Each step after a tool
 * call anchors on the latest preceding tool_result timestamp so tool execution
 * and approval wait gaps are excluded from the step window.
 */
export function rollupsFromBackfill(events: TranscriptEvent[]): TurnRollup[] {
  const rollups: TurnRollup[] = []
  let turnResponses: Array<{ group: ResponseGroup; anchorMs: number | null }> = []
  let turnAnchorMs: number | null = null
  let latestToolResultMs: number | null = null
  let lastResponseEndMs: number | null = null

  const flush = () => {
    if (turnResponses.length === 0) return
    const stepMetrics: StepMetrics[] = []
    for (const { group, anchorMs } of turnResponses) {
      const m = stepFromGroup(group, anchorMs)
      if (m) stepMetrics.push(m)
    }
    // The final reply of the turn is its last text block, in file order.
    const lastTextEntry = turnResponses.filter(e => e.group.texts.length > 0).pop()
    const finalText = lastTextEntry?.group.texts[lastTextEntry.group.texts.length - 1]?.trim()
    turnResponses = []
    if (!finalText || stepMetrics.length === 0) return

    let outputTokens = 0
    let timedOutputTokens = 0
    let inputTokens = 0
    let cacheReadTokens = 0
    let decodeMs = 0
    let hasDecode = false
    for (const s of stepMetrics) {
      outputTokens += s.outputTokens
      inputTokens += s.inputTokens
      cacheReadTokens += s.cacheReadTokens
      if (s.decodeMs !== null && s.outputTokens > 0) {
        decodeMs += s.decodeMs
        timedOutputTokens += s.outputTokens
        hasDecode = true
      }
    }
    if (inputTokens + outputTokens <= 0) return
    const decode = hasDecode ? decodeMs : null
    rollups.push({
      finalText,
      outputTokens,
      inputTokens,
      cacheReadTokens,
      cacheHitPct:
        inputTokens > 0 ? Math.round((cacheReadTokens / inputTokens) * 1000) / 10 : null,
      decodeMs: decode,
      ttftMs: null,
      tps: tpsOf(timedOutputTokens, decode),
      steps: stepMetrics.length,
      source: 'backfill',
    })
  }

  for (const event of events) {
    if (event.kind === 'user-input') {
      flush()
      turnAnchorMs = event.ms
      latestToolResultMs = null
      lastResponseEndMs = null
    } else if (event.kind === 'tool-result') {
      if (event.ms !== null) {
        latestToolResultMs =
          latestToolResultMs === null ? event.ms : Math.max(latestToolResultMs, event.ms)
      }
    } else {
      const anchorMs =
        latestToolResultMs ?? lastResponseEndMs ?? turnAnchorMs ?? event.group.firstBlockMs
      latestToolResultMs = null
      turnResponses.push({ group: event.group, anchorMs })
      if (event.group.lastBlockMs !== null) lastResponseEndMs = event.group.lastBlockMs
    }
  }
  flush()
  return rollups
}
