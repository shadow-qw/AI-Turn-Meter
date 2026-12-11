import { expect, test } from 'claude-code/testing'

const usage = {
  input_tokens: 100,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 1000,
  output_tokens: 300,
  model: 'test-model',
}

// What the engine streams for one request whose visible text is "hello".
async function* fakeResponse() {
  yield { kind: 'text', index: 0, text: 'hel' }
  yield { kind: 'text', index: 0, text: 'lo' }
  yield { kind: 'stop', stopReason: 'end_turn', usage }
  return {
    turnId: 'turn-1',
    index: 0,
    answer: 'hello',
    toolUses: [],
    stopReason: 'end_turn',
    usage,
  }
}

test('a finished turn rolls its steps into one badge on the final reply', async ($, on) => {
  on('turn.step', fakeResponse)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })

  // Drive one step of turn-1 to completion, as the engine does.
  const stream = $.turn.step({ turnId: 'turn-1', index: 0, model: 'test-model', messageCount: 2 })
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(chunks.filter(c => c.kind === 'text').map(c => c.text).join('')).toBe('hello')

  // Before the turn completes, no rollup exists.
  const early = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'hello', isFirstOfReply: true },
  })
  expect(await early.find({ type: 'Text', text: /1.4k tok/ })).toBeUndefined()
  await early.unmount()

  await $.turn.complete({
    turnId: 'turn-1',
    answer: 'hello',
    durationMs: 5000,
    isAborted: false,
    reason: 'answer',
    usage,
  })

  const ui = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'hello', isFirstOfReply: true },
  })
  const badge = await ui.find({ type: 'Text', text: /1.4k tok/ })
  expect(badge?.text).toContain('tok')
  expect(await ui.find({ type: 'Text', text: /cached/ })).toBeDefined()
  await ui.unmount()
})

test('a mid-turn note carries no badge', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })

  const ui = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'nothing recorded for this', isFirstOfReply: false },
  })
  expect(await ui.find({ type: 'Text', text: /\d tok/ })).toBeUndefined()
  await ui.unmount()
})

test('live rollup wins over earlier backfill with identical text, and error/summary rows carry no badge', async ($, on) => {
  const transcript = [
    JSON.stringify({ type: 'user', timestamp: '2026-12-10T08:00:00.000Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-10T08:00:10.000Z',
      message: {
        id: 'msg_old',
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 50 },
      },
    }),
  ].join('\n')

  const bytes = new TextEncoder().encode(transcript)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  on('fs.read', () => ({ value: { base64: btoa(bin) } }))
  on('session.info', () => ({ value: { transcriptPath: '/tmp/fake-session.jsonl' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.step', async function* (_, e) {
    yield { kind: 'text', index: 0, text: 'Done.' }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.text}</Text>
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  // Subagent step must pass through without affecting main turn steps.
  for await (const _ of $.turn.step({ turnId: 'sub-1', index: 0, model: 'test-model', messageCount: 1, agentId: 'agent-1' })) {}

  // Main live turn produces the same text "Done." with 1.4k tok (vs backfill's 150 tok).
  for await (const _ of $.turn.step({ turnId: 'turn-live', index: 0, model: 'test-model', messageCount: 2 })) {}
  await $.turn.complete({
    turnId: 'turn-live',
    answer: 'Done.',
    durationMs: 1000,
    isAborted: false,
    reason: 'answer',
    usage,
  })

  // Error turn produces no badge.
  for await (const _ of $.turn.step({ turnId: 'turn-err', index: 0, model: 'test-model', messageCount: 2 })) {}
  await $.turn.complete({
    turnId: 'turn-err',
    answer: 'API Error',
    durationMs: 500,
    isAborted: false,
    reason: 'error',
    usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, model: 'test-model' },
  })

  const ui = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'Done.', isFirstOfReply: true },
  })
  expect(await ui.find({ type: 'Text', text: /1\.4k tok/ })).toBeDefined()
  await ui.unmount()

  const summaryUi = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'Done.', isFirstOfReply: true, isSummary: true },
  })
  expect(await summaryUi.find({ type: 'Text', text: /tok/ })).toBeUndefined()
  await summaryUi.unmount()

  const errUi = await $.ui.mount({
    plugin: 'turn-meter',
    surface: 'desktop',
    component: 'AssistantMessage',
    props: { text: 'API Error', isFirstOfReply: true },
  })
  expect(await errUi.find({ type: 'Text', text: /tok/ })).toBeUndefined()
  await errUi.unmount()
})
