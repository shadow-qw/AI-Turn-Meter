import { expect, test } from 'claude-code/testing'

import { parseTranscriptEvents, rollupsFromBackfill } from './hooks/backfill'

function line(obj: unknown): string {
  return JSON.stringify(obj)
}

const usage = {
  input_tokens: 100,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 33900,
  output_tokens: 1200,
}

function assistantLine(id: string, abi: number, ts: string, blocks: unknown[], extra: Record<string, unknown> = {}) {
  return line({
    type: 'assistant',
    apiBlockIndex: abi,
    timestamp: ts,
    ...extra,
    message: { id, role: 'assistant', content: blocks, usage },
  })
}

function userLine(ts: string, content: unknown) {
  return line({ type: 'user', timestamp: ts, message: { role: 'user', content } })
}

test('rollups group responses into turns bounded by user input', async () => {
  const transcript = [
    userLine('2026-12-10T08:00:00.000Z', 'hi'),
    // step 1 of the turn: a working note + tool calls
    assistantLine('msg_1', 0, '2026-12-10T08:00:10.000Z', [{ type: 'text', text: 'working on it' }]),
    assistantLine('msg_1', 1, '2026-12-10T08:00:12.000Z', [{ type: 'tool_use', name: 'Bash' }]),
    userLine('2026-12-10T08:00:20.000Z', [{ type: 'tool_result', content: 'x' }]),
    // step 2 of the same turn: the final reply
    assistantLine('msg_2', 0, '2026-12-10T08:00:30.000Z', [{ type: 'text', text: 'all done' }]),
    // a second turn
    userLine('2026-12-10T08:05:00.000Z', 'next question'),
    assistantLine('msg_3', 0, '2026-12-10T08:05:30.000Z', [{ type: 'text', text: 'second answer' }]),
  ].join('\n')

  const rollups = rollupsFromBackfill(parseTranscriptEvents(transcript))
  expect(rollups.length).toBe(2)

  const first = rollups[0]!
  // badge anchors on the final reply, not the working note
  expect(first.finalText).toBe('all done')
  expect(first.steps).toBe(2)
  expect(first.outputTokens).toBe(2400)
  expect(first.inputTokens).toBe(68000)
  // msg_1 measured from the user line (0s->12s), msg_2 anchored on the
  // preceding tool_result (20s->30s), excluding the 8s tool execution gap.
  expect(first.decodeMs).toBe(12000 + 10000)

  const second = rollups[1]!
  expect(second.finalText).toBe('second answer')
  expect(second.decodeMs).toBe(30000)
  expect(second.tps).toBe(40)
  expect(second.source).toBe('backfill')
})

test('API error lines and zero-usage replies produce no rollup, and compaction does not split a turn', async () => {
  const transcript = [
    userLine('2026-12-10T08:00:00.000Z', 'hello'),
    line({
      type: 'assistant',
      isApiErrorMessage: true,
      timestamp: '2026-12-10T08:00:10.000Z',
      message: {
        id: 'msg_err',
        role: 'assistant',
        content: [{ type: 'text', text: 'Request timed out' }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }),
    userLine('2026-12-10T08:01:00.000Z', 'try again'),
    assistantLine('msg_1', 0, '2026-12-10T08:01:10.000Z', [{ type: 'tool_use', name: 'Bash' }]),
    line({
      type: 'user',
      isCompactSummary: true,
      timestamp: '2026-12-10T08:01:15.000Z',
      message: { role: 'user', content: 'This session is being continued from a previous conversation' },
    }),
    userLine('2026-12-10T08:01:20.000Z', [{ type: 'tool_result', content: 'ok' }]),
    assistantLine('msg_2', 0, '2026-12-10T08:01:30.000Z', [{ type: 'text', text: 'finished' }]),
  ].join('\n')

  const rollups = rollupsFromBackfill(parseTranscriptEvents(transcript))
  expect(rollups.length).toBe(1)
  expect(rollups[0]!.finalText).toBe('finished')
  expect(rollups[0]!.steps).toBe(2)
  expect(rollups[0]!.decodeMs).toBe(10000 + 10000)
})

test('turns without a final text produce no rollup', async () => {
  const transcript = [
    userLine('2026-12-10T08:00:00.000Z', 'hi'),
    assistantLine('msg_t', 0, '2026-12-10T08:00:10.000Z', [{ type: 'thinking', thinking: 'only' }]),
  ].join('\n')

  expect(rollupsFromBackfill(parseTranscriptEvents(transcript)).length).toBe(0)
})

test('zero-usage fragments neither replace real usage nor dilute measured decode time', async () => {
  const zeroUsage = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
  const finalUsage = { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 100 }
  const transcript = [
    userLine('2026-12-10T08:00:00.000Z', 'hi'),
    line({
      type: 'assistant',
      requestRef: 'req-zero',
      apiBlockIndex: 0,
      timestamp: '2026-12-10T08:00:10.000Z',
      message: {
        id: 'msg_zero',
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Read' }],
        usage: zeroUsage,
      },
    }),
    userLine('2026-12-10T08:00:20.000Z', [{ type: 'tool_result', content: 'ok' }]),
    line({
      type: 'assistant',
      requestRef: 'req-final',
      apiBlockIndex: 0,
      timestamp: '2026-12-10T08:00:29.000Z',
      message: {
        id: 'msg_final',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'done' }],
        usage: finalUsage,
      },
    }),
    line({
      type: 'assistant',
      requestRef: 'req-final',
      apiBlockIndex: 1,
      timestamp: '2026-12-10T08:00:30.000Z',
      message: {
        id: 'msg_final',
        role: 'assistant',
        content: [{ type: 'text', text: 'finished' }],
        usage: zeroUsage,
      },
    }),
  ].join('\n')

  const rollups = rollupsFromBackfill(parseTranscriptEvents(transcript))
  expect(rollups.length).toBe(1)
  expect(rollups[0]!.steps).toBe(1)
  expect(rollups[0]!.inputTokens).toBe(1000)
  expect(rollups[0]!.outputTokens).toBe(100)
  expect(rollups[0]!.decodeMs).toBe(10000)
  expect(rollups[0]!.tps).toBe(10)
})

test('session start backfills the transcript and the final reply draws one badge', async ($, on) => {
  const transcript = [
    userLine('2026-12-10T08:00:00.000Z', 'hi'),
    assistantLine('msg_1', 0, '2026-12-10T08:00:20.000Z', [{ type: 'thinking', thinking: 'hmm' }]),
    assistantLine('msg_1', 1, '2026-12-10T08:00:30.000Z', [{ type: 'text', text: 'hello there' }]),
  ].join('\n')

  const bytes = new TextEncoder().encode(transcript)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  on('fs.read', () => ({ value: { base64: btoa(bin) } }))
  on('session.info', () => ({ value: { transcriptPath: '/tmp/fake-session.jsonl' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'hello there', isFirstOfReply: true },
  })
  const badge = await ui.find({ type: 'Text', text: /35.2k tok/ })
  expect(badge?.text).toContain('35.2k tok')
  expect(await ui.find({ type: 'Text', text: /99\.7% cached/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /tok\/s/ })).toBeDefined()
  await ui.unmount()
})
