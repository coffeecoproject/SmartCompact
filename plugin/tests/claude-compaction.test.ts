import { describe, expect, mock, test } from 'claude-code/testing'
import { COMPACT_INSTRUCTIONS, LEDGER_MARKER } from '../src/core/ledger.ts'
import { QUEUED_COMPACT_ARGS, queuedCompaction } from '../src/claude/queued.ts'
import { type HostHooks, stubHost } from './host.ts'

// 测试里由 $ 发起的压缩不带对话内容；外层放一个插件补上，模拟真实会话里引擎给的输入。
const withMessages = {
  name: 'engine-input',
  tier: 'prepend' as const,
  register(on: Parameters<import('claude-code').Register>[0]) {
    on('session.compact', ($, e, next) => next({ ...e, messages: [{ role: 'user', text: 'hello', toolUses: [] }] }))
  },
}

const row = (text: string) => ({ role: 'user' as const, text, toolUses: [] })

test('压缩结果不加笔记，后面的消息也不重复带', { plugins: [withMessages] }, async ($, on) => {
  const store = stubHost(on)
  on('session.compact', () => ({ messages: [row('summary of the conversation')], tokensBefore: 300_000, tokensAfter: 20_000 }))
  on('prompt.submit', ($, e) => ({ text: e.text, context: e.context }))
  const result = await $.session.compact({ instructions: 'x' })
  if (result.skip !== undefined) throw new Error(`skipped: ${result.skip}`)
  expect(result.messages.map(message => message.text)).toEqual(['summary of the conversation'])
  expect(store.get('log')).toEqual([expect.objectContaining({ event: 'compacted', session: 'test-session', tokensBefore: 300_000, tokensAfter: 20_000 })])
  const next = await $.prompt.submit({ text: 'next', origin: { kind: 'composer' } })
  expect(next.context?.some(block => block.startsWith(LEDGER_MARKER)) ?? false).toBe(false)
})

test('压缩生效时用 SessionStart 带上笔记，留着别的插件的内容；其他来源和子 agent 不带', async ($, on) => {
  stubHost(on)
  on('classic.SessionStart', () => ({ additionalContext: ['other plugin'] }))
  const compacted = await $.classic.SessionStart({ source: 'compact' })
  expect(compacted.additionalContext?.[0]).toBe('other plugin')
  expect(compacted.additionalContext?.[1]).toStartWith(LEDGER_MARKER)
  for (const fields of [{ source: 'startup' }, { source: 'resume' }, { source: 'clear' }, { source: 'compact', agent_id: 'a1' }] as const) {
    expect((await $.classic.SessionStart(fields)).additionalContext).toEqual(['other plugin'])
  }
})

test('压缩时把排队的标记换成完整说明，用户自己的说明不动', { plugins: [withMessages] }, async ($, on) => {
  stubHost(on)
  const seen: (string | undefined)[] = []
  on('session.compact', ($, e) => {
    seen.push(e.instructions)
    return { messages: [row('summary')], tokensBefore: 300_000, tokensAfter: 20_000 }
  })
  await $.session.compact({ instructions: QUEUED_COMPACT_ARGS })
  await $.session.compact({ instructions: 'keep the plan' })
  await $.session.compact({})
  expect(seen).toEqual([COMPACT_INSTRUCTIONS, 'keep the plan', undefined])
  // 排队标记已清掉（期间用户发了消息）时，这次排队的 /compact 跳过，不交给引擎。
  const stale = await $.session.compact({ trigger: 'manual', instructions: QUEUED_COMPACT_ARGS })
  expect(stale.skip).toBeDefined()
  expect(seen).toHaveLength(3)
})

test('插件排队的 /compact 在压缩时以标记认出；作废时跳过；用户自己的 /compact 不算', () => {
  expect(queuedCompaction({ trigger: 'manual', instructions: QUEUED_COMPACT_ARGS }, true)).toBe('ours')
  expect(queuedCompaction({ trigger: 'manual', instructions: QUEUED_COMPACT_ARGS }, false)).toBe('stale')
  expect(queuedCompaction({ trigger: 'manual', instructions: COMPACT_INSTRUCTIONS }, true)).toBeNull()
  expect(queuedCompaction({ trigger: 'manual', instructions: 'keep the plan' }, true)).toBeNull()
  expect(queuedCompaction({ trigger: 'manual' }, true)).toBeNull()
  expect(queuedCompaction({ trigger: 'auto', instructions: QUEUED_COMPACT_ARGS }, true)).toBeNull()
})

test('一轮结束时记下最后一条回复，压缩后和笔记一起带回；子 agent 的一轮不算', { plugins: [withMessages] }, async ($, on) => {
  stubHost(on)
  on('turn.complete', () => ({ text: '' }))
  on('session.compact', () => ({ messages: [row('summary of the conversation')], tokensBefore: 300_000, tokensAfter: 20_000 }))
  on('classic.SessionStart', () => ({}))
  await $.turn.complete({ reason: 'answer', answer: '要我按建议改吗？先回放验证。', durationMs: 1, isAborted: false, turnId: 't1' })
  await $.turn.complete({ reason: 'answer', answer: 'subagent report', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'a1' })
  await $.session.compact({ instructions: 'x' })
  const ledger = (await $.classic.SessionStart({ source: 'compact' })).additionalContext?.[0] ?? ''
  expect(ledger).toStartWith(LEDGER_MARKER)
  expect(ledger).toEndWith('要我按建议改吗？先回放验证。')
  expect(ledger).not.toContain('subagent report')
})

describe('等用户空闲再压缩', () => {
  /** 一轮结束时会决定压缩的会话：已过允许线、刚做完一件事。返回压缩次数和日志。 */
  async function readyToCompact($: Parameters<Parameters<typeof test>[2]>[0], on: Parameters<import('claude-code').Register>[0], options = { busy: false }) {
    const clock = mock.clock(on)
    const host: HostHooks = {}
    const store = stubHost(on, false, host)
    store.set('session:test-session', { native: { originalSetting: 1_000_000 }, updatedAt: 0 })
    // busy：有一轮在跑，直接压缩会被拒（测试里由这个 hook 出错来模拟）。
    const calls = { compact: 0, busy: options.busy }
    on('session.usage', () => ({ value: { context: { tokens: 300_000, window: 1_000_000 } } }))
    on('turn.complete', () => ({ text: '' }))
    on('turn.start', ($, e) => ({ turnId: e.turnId }))
    on('prompt.submit', ($, e) => ({ text: e.text, context: e.context }))
    on('tool.call', () => ({ result: { filePath: 'src/a.ts' } as never }))
    on('session.compact', () => {
      if (calls.busy) throw new Error('a turn is running')
      calls.compact += 1
      return { messages: [row('summary')], tokensBefore: 300_000, tokensAfter: 20_000 }
    })
    await $.tool.call({ tool: 'mcp__smartcompact__checkpoint', goal: 'g', milestone: true })
    await $.turn.complete({ reason: 'answer', answer: '要我按建议改吗？', durationMs: 1, isAborted: false, turnId: 't1' })
    const log = () => (store.get('log') as { event: string; action?: string; reason?: string }[]).filter(entry => entry.event === 'compacted')
    return { clock, calls, log, host }
  }

  test('空闲够了才压，只压一次', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await clock.advance(179_000)
    expect(calls.compact).toBe(0)
    await clock.advance(1_000)
    expect(calls.compact).toBe(1)
    expect(log()).toEqual([expect.objectContaining({ trigger: 'plugin', tokensBefore: 300_000 })])
  })

  test('等待期间用户本人回话就撤销', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await $.prompt.submit({ text: 'yes', origin: { kind: 'composer' } })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    expect(log()).toEqual([expect.objectContaining({ action: 'cancelled', reason: 'user-input' })])
  })

  // 斜杠命令不经过 prompt.submit，在 command.run 认；插件自己的命令也要先经过这一步。
  test('等待期间用户本人敲斜杠命令就撤销', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await $.command.run({ command: 'smartcompact', args: 'report', origin: { kind: 'composer' } })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    expect(log()).toEqual([expect.objectContaining({ action: 'cancelled', reason: 'user-input' })])
  })

  // 后台通知开始的一轮、子 agent 开工（只有 turn.start）都不撤销；那一轮结束时仍该压，按原来的时间压，不往后推。
  test('自动来的一轮不撤销，也不推迟', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await clock.advance(100_000)
    await $.prompt.submit({ text: 'task done', origin: { kind: 'task-notification' } })
    await $.turn.start({ text: 'subagent prompt', turnId: 't2' })
    await clock.advance(50_000)
    await $.turn.complete({ reason: 'answer', answer: '后台任务跑完了。', durationMs: 1, isAborted: false, turnId: 't2' })
    await clock.advance(29_000)
    expect(calls.compact).toBe(0)
    await clock.advance(1_000)
    expect(calls.compact).toBe(1)
    expect(log()).toEqual([expect.objectContaining({ trigger: 'plugin', tokensBefore: 300_000 })])
  })

  test('自动来的一轮又改了文件，结束时撤销', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await $.prompt.submit({ text: 'review done', origin: { kind: 'peer' } })
    await $.tool.call({ tool: 'Edit', file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } as never)
    await $.turn.complete({ reason: 'answer', answer: '按回报改了一处。', durationMs: 1, isAborted: false, turnId: 't2' })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    expect(log()).toEqual([expect.objectContaining({ action: 'cancelled', reason: 'changed-since-milestone' })])
  })

  test('被打断结束的一轮撤销等着的压缩', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await $.prompt.submit({ text: 'task done', origin: { kind: 'task-notification' } })
    await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 1, isAborted: true, turnId: 't2' })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    expect(log()).toEqual([expect.objectContaining({ action: 'cancelled', reason: 'turn-aborted' })])
  })

  test('到点时自动来的一轮还在跑被拒，这一轮结束仍该压就马上压', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on, { busy: true })
    await $.prompt.submit({ text: 'task done', origin: { kind: 'task-notification' } })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    calls.busy = false
    await $.turn.complete({ reason: 'answer', answer: '后台任务跑完了。', durationMs: 1, isAborted: false, turnId: 't2' })
    await clock.advance(500)
    expect(calls.compact).toBe(1)
    expect(log().map(entry => entry.action)).toEqual(['failed', undefined])
  })

  // 到点后先核对会话现状，再开始压缩；核对期间用户回了话（这里在读会话 ID 时插进一条），就不压了。
  test('到点核对期间用户回话，不再压', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log, host } = await readyToCompact($, on)
    host.beforeSessionId = () => $.prompt.submit({ text: 'yes', origin: { kind: 'composer' } })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    expect(log()).toEqual([expect.objectContaining({ action: 'cancelled', reason: 'user-input' })])
  })

  // 认不出来源的里有语音通话、没盖来源的打字；插件以用户名义发的是用户的话：都算用户本人。插件自己发的不算。
  for (const [name, origin, cancelled] of [
    ['插件自己发的', { kind: 'plugin', name: 'other' }, false],
    ['插件以用户名义发的', { kind: 'plugin', name: 'voice', asUser: true }, true],
    ['认不出来源的', { kind: 'unclassified' }, true],
  ] as const) {
    test(`等待期间来了${name}消息`, { plugins: [withMessages] }, async ($, on) => {
      const { clock, calls, log } = await readyToCompact($, on)
      await $.prompt.submit({ text: 'x', origin })
      await clock.advance(180_000)
      expect(calls.compact).toBe(cancelled ? 0 : 1)
      expect(log()).toEqual([expect.objectContaining(cancelled ? { action: 'cancelled', reason: 'user-input' } : { trigger: 'plugin' })])
    })
  }

  test('等待期间用户自己压缩过，到点不再压', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await $.session.compact({ instructions: 'keep the plan' })
    await clock.advance(180_000)
    expect(calls.compact).toBe(1)
    expect(log().at(-1)).toEqual(expect.objectContaining({ action: 'skipped', reason: 'compacted-meanwhile' }))
  })

  // 暂停通常是用户自己敲的，已经撤销；不是用户敲的（比如插件代发）时，到点核对时也不压。
  test('等待期间暂停了插件，到点不压', { plugins: [withMessages] }, async ($, on) => {
    const { clock, calls, log } = await readyToCompact($, on)
    await $.command.run({ command: 'smartcompact', args: 'pause', origin: { kind: 'plugin', name: 'other' } })
    await clock.advance(180_000)
    expect(calls.compact).toBe(0)
    expect(log()).toEqual([expect.objectContaining({ action: 'skipped', reason: 'paused' })])
  })
})
