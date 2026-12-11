export interface StepMetrics {
  /** Turn id the step belongs to. */
  turnId: string
  /** Step index within the turn. */
  index: number
  /** Visible text blocks of this response, in order. */
  texts: string[]
  /** Output tokens reported by the API (includes thinking). */
  outputTokens: number
  /** Total input tokens (cache reads included). */
  inputTokens: number
  /** Cache-read tokens within the input. */
  cacheReadTokens: number
  /** Decode window in ms: first output chunk to stream end. */
  decodeMs: number | null
  /** Time to first output chunk in ms. */
  ttftMs: number | null
  /** outputTokens / decodeMs * 1000, null when not measurable. */
  tps: number | null
  /** `live`: measured streaming this session; `backfill`: parsed from the transcript. */
  source: 'live' | 'backfill'
}

export interface TurnRollup {
  /** Visible text of the turn's final reply; the badge anchors on this row. */
  finalText: string
  outputTokens: number
  inputTokens: number
  cacheReadTokens: number
  /** cacheReadTokens / inputTokens as a percentage, null when input is zero. */
  cacheHitPct: number | null
  /** Summed decode windows of the turn's measurable steps. */
  decodeMs: number | null
  /** TTFT of the turn's first step. */
  ttftMs: number | null
  /** outputTokens / decodeMs, weighted across steps. */
  tps: number | null
  steps: number
  source: 'live' | 'backfill'
}

declare module 'claude-code' {
  interface PluginState {
    'turn-meter': {
      /** Monotonic bump so ui.render hooks redraw when steps settle. */
      version: number
      /** Per-turn rollups, keyed `live:<turnId>` or `backfill:<n>`. */
      rollups: Shaped<Record<string, TurnRollup>>
    }
  }
}
