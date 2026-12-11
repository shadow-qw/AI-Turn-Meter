import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepChunk, TurnUsage } from 'claude-code'

import type { StepMetrics, TurnRollup } from '../types'
import { parseTranscriptEvents, rollupsFromBackfill, totalInput, tpsOf } from './backfill'

const version = atom({ plugin: 'turn-meter', key: 'version' } as const, 0)
const rollups = atom({ plugin: 'turn-meter', key: 'rollups' } as const, {}, {
  shape: 'rollups-2',
})

const MAX_KEPT_STEPS = 200
/** $.fs.read answers at most 4 MiB per call. */
const READ_CHUNK = 4 * 1024 * 1024

type LiveStep = {
  turnId: string
  index: number
  sentAt: number
  firstOutAt: number | null
  endAt: number | null
  texts: string[]
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?'
  if (n < 1000) return String(Math.round(n))
  if (n < 999950) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  return (n / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M'
}

function fmtTps(tps: number): string {
  return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1).replace(/\.0$/, '')
}

function finalize(live: LiveStep, usage: TurnUsage | null): StepMetrics | null {
  if (!usage) return null
  const outputTokens = usage.output_tokens || 0
  const decodeMs =
    live.firstOutAt !== null && live.endAt !== null && live.endAt > live.firstOutAt
      ? Math.round(live.endAt - live.firstOutAt)
      : null
  const ttftMs =
    live.firstOutAt !== null && live.firstOutAt > live.sentAt
      ? Math.round(live.firstOutAt - live.sentAt)
      : null
  return {
    turnId: live.turnId,
    index: live.index,
    texts: live.texts.filter(t => t.length > 0),
    outputTokens,
    inputTokens: totalInput(usage),
    cacheReadTokens: usage.cache_read_input_tokens || 0,
    decodeMs,
    ttftMs,
    tps: tpsOf(outputTokens, decodeMs),
    source: 'live',
  }
}

/** The badge as one quiet instrument readout: the turn's total tokens
 *  (input + output summed across its steps) and how fast they were produced. */
function badgeParts(m: TurnRollup): {
  total: string
  speed: string | null
  cache: string | null
  ttft: string | null
} {
  return {
    total: `${fmtTokens(m.inputTokens + m.outputTokens)} tok`,
    speed: m.tps !== null ? `${fmtTps(m.tps)} tok/s` : null,
    cache:
      m.cacheHitPct !== null && m.cacheHitPct >= 1
        ? `${m.cacheHitPct % 1 === 0 ? m.cacheHitPct.toFixed(0) : m.cacheHitPct.toFixed(1)}% cached`
        : null,
    ttft: m.ttftMs !== null && m.ttftMs >= 1000 ? `${(m.ttftMs / 1000).toFixed(1)}s ttft` : null,
  }
}

/** Roll up the finished steps of one turn into its single badge metrics. */
function rollUpTurn(turnSteps: StepMetrics[], finalText: string, source: 'live' | 'backfill'): TurnRollup {
  let outputTokens = 0
  let timedOutputTokens = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let decodeMs = 0
  let hasDecode = false
  let ttftMs: number | null = null
  for (const s of turnSteps) {
    outputTokens += s.outputTokens
    inputTokens += s.inputTokens
    cacheReadTokens += s.cacheReadTokens
    if (s.decodeMs !== null && s.outputTokens > 0) {
      decodeMs += s.decodeMs
      timedOutputTokens += s.outputTokens
      hasDecode = true
    }
    if (ttftMs === null && s.ttftMs !== null) ttftMs = s.ttftMs
  }
  const decode = hasDecode ? decodeMs : null
  return {
    finalText,
    outputTokens,
    inputTokens,
    cacheReadTokens,
    cacheHitPct:
      inputTokens > 0 ? Math.round((cacheReadTokens / inputTokens) * 1000) / 10 : null,
    decodeMs: decode,
    ttftMs,
    tps: tpsOf(timedOutputTokens, decode),
    steps: turnSteps.length,
    source,
  }
}

async function storeRollups(
  $: EngineInterface,
  entries: ReadonlyArray<readonly [string, TurnRollup]>
): Promise<void> {
  if (entries.length === 0) return
  await update($, rollups, current => {
    const next = { ...current }
    for (const [key, rollup] of entries) next[key] = rollup
    const keys = Object.keys(next)
    if (keys.length > MAX_KEPT_STEPS) {
      // Keys insert in order; the oldest are evicted first.
      for (const key of keys.slice(0, keys.length - MAX_KEPT_STEPS)) {
        delete next[key]
      }
    }
    return next
  })
  await update($, version, v => v + 1)
}

function bytesFromBase64(base64: string): Uint8Array {
  const bin = atob(base64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

/** How many bytes at the tail of `bytes` start a UTF-8 sequence they don't finish. */
function incompleteUtf8Tail(bytes: Uint8Array): number {
  for (let back = 1; back <= 3 && back <= bytes.length; back += 1) {
    const b = bytes[bytes.length - back]!
    if ((b & 0x80) === 0) return 0 // ascii: boundary is clean
    if ((b & 0xc0) === 0xc0) {
      // Lead byte of a sequence `need` long; the tail is incomplete if fewer
      // than `need` bytes remain from it.
      const need = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : 4
      return back < need ? back : 0
    }
    // continuation byte: keep scanning backwards
  }
  return 0
}

async function readWholeTextFile($: EngineInterface, path: string): Promise<string> {
  // Read as bytes: `offset`/`length` count bytes while a JS string's length
  // counts UTF-16 units, so slicing text would misalign multi-byte content.
  const parts: string[] = []
  const decoder = new TextDecoder()
  let offset = 0
  let pending: Uint8Array = new Uint8Array(0)
  while (true) {
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length: READ_CHUNK })
    const chunk = bytesFromBase64(base64 || '')
    if (chunk.length === 0) break
    offset += chunk.length
    const bytes = new Uint8Array(pending.length + chunk.length)
    bytes.set(pending, 0)
    bytes.set(chunk, pending.length)
    const done = chunk.length < READ_CHUNK
    const tail = done ? 0 : incompleteUtf8Tail(bytes)
    parts.push(decoder.decode(bytes.subarray(0, bytes.length - tail)))
    pending = tail > 0 ? bytes.slice(bytes.length - tail) : new Uint8Array(0)
    if (done) break
  }
  if (pending.length > 0) parts.push(decoder.decode(pending))
  return parts.join('')
}

export const register: Register = on => {
  // Step metrics of the current turn, in memory only: they roll up into one
  // per-turn record at turn.complete, so nothing partial reaches the state.
  let liveSteps: StepMetrics[] = []

  // Backfill historical messages from the session's own transcript, rolled
  // up per turn. Runs at session start and on every reload of this module;
  // entries keyed by the transcript's turn positions, so a re-run only
  // rewrites identical values.
  on('session.start', async ($, e, next) => {
    try {
      const { transcriptPath } = await $.session.info()
      if (typeof transcriptPath === 'string' && transcriptPath.endsWith('.jsonl')) {
        const text = await readWholeTextFile($, transcriptPath)
        const entries = rollupsFromBackfill(parseTranscriptEvents(text)).map(
          (rollup, i) => [`backfill:${i}`, rollup] as const
        )
        await storeRollups($, entries)
      }
    } catch {
      // A missing or unreadable transcript only means no backfill.
    }
    return next(e)
  })

  // Turn end: roll the turn's steps into its one badge, anchored on the
  // turn's final reply. An aborted turn still gets what it produced; an API
  // error or zero-usage turn carries no badge.
  on('turn.complete', async ($, e, next) => {
    const turnSteps = liveSteps.filter(s => s.turnId === e.turnId)
    liveSteps = liveSteps.filter(s => s.turnId !== e.turnId)
    const finalText = typeof e.answer === 'string' ? e.answer.trim() : ''
    if (
      turnSteps.length > 0 &&
      finalText.length > 0 &&
      e.agentId === undefined &&
      e.reason !== 'error'
    ) {
      const rollup = rollUpTurn(turnSteps, finalText, 'live')
      if (rollup.inputTokens + rollup.outputTokens > 0) {
        await storeRollups($, [[`live:${e.turnId}`, rollup]])
      }
    }
    return next(e)
  })

  // One model request ("step") of the turn as a stream: walk the chunks so
  // first-output and end timings are exact, keep the visible text blocks so
  // the render hook can match rows back to this step. Subagent steps pass
  // straight through untouched.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      return yield* next(e)
    }
    const live: LiveStep = {
      turnId: e.turnId,
      index: e.index,
      sentAt: performance.now(),
      firstOutAt: null,
      endAt: null,
      texts: [],
    }
    const gen = next(e)
    let result
    while (true) {
      const r = await gen.next()
      if (r.done) {
        result = r.value
        break
      }
      const chunk = r.value as TurnStepChunk
      // Text, thinking and tool-call input are all model output tokens; the
      // decode window spans the first output chunk to the stream stop.
      if (
        chunk &&
        (chunk.kind === 'text' ||
          chunk.kind === 'thinking' ||
          chunk.kind === 'tool' ||
          chunk.kind === 'input')
      ) {
        const now = performance.now()
        if (live.firstOutAt === null) live.firstOutAt = now
        live.endAt = now
        if (chunk.kind === 'text') {
          live.texts[chunk.index] = (live.texts[chunk.index] || '') + chunk.text
        }
      } else if (chunk && chunk.kind === 'stop' && live.firstOutAt !== null) {
        live.endAt = performance.now()
      }
      yield chunk
    }

    const metrics = finalize(live, result?.usage ?? null)
    if (metrics) {
      liveSteps.push(metrics)
      if (liveSteps.length > MAX_KEPT_STEPS * 2) {
        liveSteps = liveSteps.slice(-MAX_KEPT_STEPS * 2)
      }
    }
    return result
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const tree = await next(e)
    await read($, version) // subscribe so rows repaint when a turn settles
    if (e.props.isSummary) return tree
    const text = e.props.text
    if (!text) return tree
    const trimmed = text.trim()
    const all = await read($, rollups)
    const keys = Object.keys(all)
    let liveMatch: TurnRollup | null = null
    let backfillMatch: TurnRollup | null = null
    // Walk newest-first and prefer live measurements over backfill so an
    // earlier backfill row with the same text never shadows a live turn.
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const r: TurnRollup | undefined = all[keys[i]!]
      if (!r || (r.finalText !== text && r.finalText.trim() !== trimmed)) continue
      if (r.source === 'live') {
        liveMatch = r
        break
      }
      if (!backfillMatch) backfillMatch = r
    }
    const found = liveMatch ?? backfillMatch
    if (!found) return tree

    const { Box, Text } = $.ui.resolve(e)
    const parts = badgeParts(found)
    const dim = { dimColor: true, size: 'footnote' as const, tabular: true }
    return (
      <Box flexDirection="column">
        {tree}
        <Box flexDirection="row" columnGap={2} marginLeft={1}>
          <Text {...dim}>{parts.total}</Text>
          {parts.speed !== null && (
            <Text dimColor size="footnote" weight="medium" tabular>
              {parts.speed}
            </Text>
          )}
          {parts.cache !== null && <Text {...dim}>{parts.cache}</Text>}
          {parts.ttft !== null && <Text {...dim}>{parts.ttft}</Text>}
        </Box>
      </Box>
    )
  })
}
