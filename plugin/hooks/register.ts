// SmartCompact mod 入口：把 Claude Code 的事件接到 core 的决策上。
// 碰 $ 的逻辑都在这个文件里；识别、决策和排版在 src/ 下，不碰 $。
// 每个会拦截的 hook 都带 .catch：插件出错时退回原生行为。

import type { EngineInterface, Register } from 'claude-code'
import { decideAtTurnEnd } from '../src/core/decide.ts'
import {
  applyCheckpoint,
  CHECKPOINT_DESCRIPTION,
  CHECKPOINT_INPUT_SCHEMA,
  COMPACT_INSTRUCTIONS,
  parseCheckpoint,
  recordLastReply,
  renderLedger,
} from '../src/core/ledger.ts'
import type { Lines } from '../src/core/lines.ts'
import { type Params, resolveParams } from '../src/core/params.ts'
import { promptReminder } from '../src/core/reminder.ts'
import { type PendingCompaction, planCompaction, staleCompaction } from '../src/core/pending.ts'
import { countDecisions, renderReport } from '../src/core/report.ts'
import { pricesFor } from '../src/core/usage.ts'
import {
  checkpointLog,
  cycleReads,
  type DecisionLogEntry,
  expectedAfterTokens,
  growthSinceMilestone,
  parseState,
  type SessionState,
  withCompaction,
  withRead,
  withSample,
  withSignals,
} from '../src/core/state.ts'
import type { NativeSetup } from '../src/claude/native.ts'
import { fromUser } from '../src/claude/origin.ts'
import { QUEUED_COMPACT_ARGS, queuedCompaction, withFullInstructions } from '../src/claude/queued.ts'
import { recognize, taskCompleted, taskCreated } from '../src/claude/recognize.ts'
import { parseRecord, RECORD_PREFIX, type SessionRecord, staleRecordKeys } from '../src/claude/record.ts'

const CHECKPOINT_TOOL = 'mcp__smartcompact__checkpoint'
const LOG_KEY = 'log'
const LOG_LIMIT = 1_000
/** 本轮还在收尾时调用会被拒，至少等这么久 */
const COMPACT_DELAY_MS = 500
const CLAUDE_PRICES = pricesFor('anthropic')

let params: Params = resolveParams()
/**
 * 一轮结束时决定的压缩，从决定到执行完只有这一张单：等用户空闲（waiting）、到点在尝试（attempting）、
 * 无界面会话里已排队 /compact 等空闲才运行（queued）。用户本人来了消息或命令、一轮结束时重新判断不该压了，
 * 不管在哪个阶段都撤销；自动来的一轮（后台通知、子 agent 回报）不撤销，结束时仍该压就沿用原来的时间。
 */
type Pending = { ticket: PendingCompaction; phase: 'waiting' | 'attempting' | 'queued' }
let pending: Pending | null = null

async function loadRecord($: EngineInterface): Promise<SessionRecord> {
  return parseRecord(await $.store.get(`${RECORD_PREFIX}${await $.session.id()}`))
}

async function saveRecord($: EngineInterface, record: Omit<SessionRecord, 'updatedAt'>): Promise<void> {
  await $.store.set(`${RECORD_PREFIX}${await $.session.id()}`, { ...record, updatedAt: await $.clock.now() })
}

async function loadSession($: EngineInterface): Promise<SessionState> {
  return parseState((await loadRecord($)).state)
}

async function saveSession($: EngineInterface, state: SessionState): Promise<void> {
  await saveRecord($, { ...(await loadRecord($)), state })
}

async function loadLines($: EngineInterface): Promise<Lines | null> {
  const { native } = await loadRecord($)
  return native ? { allow: params.allowLineTokens, ceiling: native.originalSetting - params.nativeBufferTokens } : null
}

/** 只保留最近 RECORD_LIMIT 个会话的记录。 */
async function pruneRecords($: EngineInterface): Promise<void> {
  const keys = (await $.store.keys()).filter(key => key.startsWith(RECORD_PREFIX))
  const records = await Promise.all(keys.map(async key => ({ key, updatedAt: parseRecord(await $.store.get(key)).updatedAt })))
  for (const key of staleRecordKeys(records)) await $.store.delete(key)
}

async function log($: EngineInterface, entry: Omit<DecisionLogEntry, 'at' | 'session'>): Promise<void> {
  const at = new Date(await $.clock.now()).toISOString()
  const previous = await $.store.get(LOG_KEY)
  const entries = Array.isArray(previous) ? previous : []
  await $.store.set(LOG_KEY, [...entries, { at, session: await $.session.id(), ...entry }].slice(-LOG_LIMIT))
}

/** 读当前用量并计入成本估算；压缩后到下一次调用前读不到。 */
async function sample($: EngineInterface, state: SessionState, lines: Lines | null): Promise<{ tokens?: number; state: SessionState }> {
  const tokens = (await $.session.usage()).context.tokens
  if (tokens === undefined || !lines) return { tokens, state }
  return { tokens, state: withSample(state, tokens, lines.ceiling, CLAUDE_PRICES) }
}

/** 撤销这张单，下一次一轮结束时重新判断；已排队的 /compact 运行时认出作废跳过。 */
async function cancelCompaction($: EngineInterface, reason: string): Promise<void> {
  if (!pending) return
  pending = null
  await log($, { event: 'compacted', action: 'cancelled', reason, trigger: 'plugin' })
}

async function compactNow($: EngineInterface, entry: Pending): Promise<void> {
  if (pending !== entry || entry.phase !== 'waiting') return
  entry.phase = 'attempting'
  try {
    // 等待期间可能换了会话、原生压缩过或暂停了插件，这些不一定是用户本人来的消息或命令。
    const stale = staleCompaction(entry.ticket, await loadSession($), await $.session.id())
    // 核对期间用户来过，这张单已撤销。之后压缩一旦开始就撤不回，这张单到此为止；被拒时再留回来。
    if (pending !== entry) return
    pending = null
    if (stale) {
      await log($, { event: 'compacted', action: 'skipped', reason: stale, trigger: 'plugin' })
      return
    }
    const done = await $.session.compact({ instructions: COMPACT_INSTRUCTIONS })
    if (done.skip !== undefined) {
      await log($, { event: 'compacted', action: 'skipped', trigger: 'plugin', detail: done.skip })
      return
    }
    const before = await loadSession($)
    await saveSession($, withCompaction(before, done.tokensBefore ?? 0, done.tokensAfter ?? 0))
    await log($, { event: 'compacted', trigger: 'plugin', tokensBefore: done.tokensBefore, tokensAfter: done.tokensAfter, ...cycleReads(before) })
  } catch (error) {
    await afterFailure($, entry, error)
  }
}

/**
 * 压缩没成：无界面会话（桌面 App、SDK、-p）不支持直接压缩，改为排队执行 /compact，等会话空闲时运行；
 * 一轮进行中调用会被拒（到点时自动来的一轮还在跑），或核对时出错，就留着这张单，这一轮结束时仍该压就马上压。
 * 期间有了新的单就以新的为准。
 */
async function afterFailure($: EngineInterface, entry: Pending, error: unknown): Promise<void> {
  const keep = pending === null || pending === entry
  if (keep) pending = entry
  if (keep && String(error).includes('headless')) {
    entry.phase = 'queued'
    try {
      await $.command.run({ command: 'compact', args: QUEUED_COMPACT_ARGS })
      await log($, { event: 'compacted', action: 'queued', trigger: 'plugin' })
      return
    } catch (queueError) {
      error = queueError
    }
  }
  // 排队期间用户来过的，这张单已撤销，不再留着。
  if (pending === entry) entry.phase = 'waiting'
  await log($, { event: 'compacted', action: 'failed', trigger: 'plugin', detail: String(error) })
}

async function runCommand($: EngineInterface, args: string): Promise<string> {
  const action = args.trim() || 'report'
  const state = await loadSession($)
  if (action === 'pause' || action === 'resume') {
    const paused = action === 'pause'
    await saveSession($, { ...state, paused })
    return paused ? 'SmartCompact 已暂停：本会话不再主动压缩。' : 'SmartCompact 已恢复。'
  }
  if (action !== 'report') return '用法：/smartcompact [report|pause|resume]'
  const lines = await loadLines($)
  if (!lines) return 'SmartCompact 尚未完成初始化。'
  const entries = await $.store.get(LOG_KEY)
  const session = await $.session.id()
  return renderReport({
    state,
    lines,
    tokens: (await $.session.usage()).context.tokens,
    counts: countDecisions((Array.isArray(entries) ? entries : []).filter(entry => entry?.session === session)),
  })
}

export const register: Register = (on, options) => {
  params = resolveParams(options as Readonly<Record<string, unknown>>)

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    try {
      // 记下原生压缩线，用于成本估算的对比；插件不调整它。
      const record = await loadRecord($)
      if (!record.native) {
        const { context } = await $.session.usage({ breakdown: 'summary' })
        const native: NativeSetup = { originalSetting: context.breakdown?.rawMaxTokens ?? context.window }
        await saveRecord($, { ...record, native })
        await pruneRecords($)
      }
      await $.tool.register({ name: 'checkpoint', description: CHECKPOINT_DESCRIPTION, inputSchema: CHECKPOINT_INPUT_SCHEMA, isDeferred: false })
      await $.command.register({ name: 'smartcompact', description: 'SmartCompact：report 查看效果，pause / resume 暂停或恢复', argumentHint: '[report|pause|resume]' })
      await log($, { event: 'setup', detail: JSON.stringify({ lines: await loadLines($) }) })
    } catch (error) {
      await log($, { event: 'error', reason: 'session.start', detail: String(error) })
    }
    return result
  })

  // 用户本人敲的斜杠命令不经过 prompt.submit，在这里认；插件排队的 /compact 来源是插件，不算。
  on('command.run', async ($, e, next) => {
    if (fromUser(e.origin)) await cancelCompaction($, 'user-input')
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'smartcompact' }, async ($, e) => ({ text: await runCommand($, e.args) })).catch(() => ({
    text: 'SmartCompact 命令执行失败。',
  }))

  on('tool.call', { tool: CHECKPOINT_TOOL }, async ($, e) => {
    const parsed = parseCheckpoint(e)
    if (!parsed.ok) return { result: `Not recorded: ${parsed.error}` }
    const state = await loadSession($)
    const ledger = applyCheckpoint(state.ledger, parsed.value)
    const updated = withSignals({ ...state, ledger, notesUpdated: true }, [{ kind: 'checkpoint', milestone: parsed.value.milestone === true }])
    await saveSession($, updated)
    await log($, checkpointLog(parsed.value, ledger))
    return { result: 'Recorded. Continue with the work.' }
  }).catch(() => ({ result: 'Not recorded: SmartCompact failed to save the note.' }))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    try {
      // 子 agent 的工具调用不影响主会话的上下文；checkpoint 由上面的 hook 处理。
      if (e.agentId || ran.deny !== undefined || e.tool === CHECKPOINT_TOOL) return ran
      const lines = await loadLines($)
      const { state } = await sample($, await loadSession($), lines)
      const outcome = { tool: e.tool, input: e as unknown as Record<string, unknown>, isError: ran.isError === true, text: ran.text ?? '' }
      const { signals, ledger, read } = recognize(outcome, state.ledger)
      const updated = withSignals({ ...state, ledger }, signals)
      await saveSession($, read ? withRead(updated, read) : updated)
    } catch {
      // 识别失败只影响判断，不影响工具调用本身
    }
    return ran
  }).catch(($, e, next) => next(e))

  // 压缩结果里加不了隐藏内容，压缩生效时的 SessionStart 可以：用户看不到，模型在这一轮就读得到；提前算好的摘要也是生效时才触发。
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.source !== 'compact' || e.agent_id) return result
    const ledger = renderLedger((await loadSession($)).ledger, params.ledgerMaxChars)
    return { ...result, additionalContext: [...(result.additionalContext ?? []), ledger] }
  }).catch(($, e, next) => next(e))

  on('classic.TaskCreated', async ($, e, next) => {
    const state = await loadSession($)
    await saveSession($, { ...state, ledger: taskCreated(state.ledger, e.task_subject) })
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.TaskCompleted', async ($, e, next) => {
    const state = await loadSession($)
    await saveSession($, withSignals({ ...state, ledger: taskCompleted(state.ledger, e.task_subject) }, [{ kind: 'task-completed' }]))
    return next(e)
  }).catch(($, e, next) => next(e))

  // 不接 turn.start：子 agent 开工也触发它，又分不出来；按来源判断要在收到消息时做。
  on('prompt.submit', async ($, e, next) => {
    if (fromUser(e.origin)) await cancelCompaction($, 'user-input')
    const context = [...(e.context ?? [])]
    const lines = await loadLines($)
    const reminder = lines ? promptReminder(await loadSession($), (await $.session.usage()).context.tokens, lines, params, CHECKPOINT_TOOL) : undefined
    if (reminder) {
      context.push(reminder.text)
      await saveSession($, reminder.state)
      await log($, reminder.log)
    }
    return next(context.length ? { ...e, context } : e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    try {
      // 子 agent 的一轮结束时主会话还在进行，不算；被打断或出错结束的一轮不压缩，等着的也撤销。
      if (e.agentId) return result
      if (e.reason !== 'answer') {
        await cancelCompaction($, `turn-${e.reason}`)
        return result
      }
      const loaded = await loadSession($)
      const replied = { ...loaded, ledger: recordLastReply(loaded.ledger, e.answer) }
      const lines = await loadLines($)
      if (!lines) {
        await saveSession($, replied)
        return result
      }
      const { tokens, state } = await sample($, replied, lines)
      await saveSession($, state)
      const decision = decideAtTurnEnd(
        { tokens, lines, work: state.work, expectedAfterTokens: expectedAfterTokens(state, params.defaultAfterTokens), paused: state.paused },
        params,
      )
      const sinceMilestoneTokens = decision.action === 'compact' ? growthSinceMilestone(state.work, tokens) : undefined
      if (decision.action !== 'none') await log($, { event: 'turn-end', action: decision.action, reason: decision.reason, tokens, sinceMilestoneTokens })
      if (decision.action !== 'compact') {
        // 重新判断不该压了（比如自动来的这一轮又改了文件、测试没过）：撤销等着的，等下一次停顿。
        await cancelCompaction($, decision.reason)
      } else if (!pending || pending.phase === 'waiting') {
        // 等用户空闲一会儿再压：还在讨论时不打断，用户也不用等压缩完才得到回复。
        // 已经在等的沿用原来的时间，自动来的一轮不往后推；到点时有一轮在跑被拒了的，这时马上压。已排队的等它运行。
        const now = await $.clock.now()
        const entry: Pending = pending ?? { ticket: planCompaction(await $.session.id(), state, now, params), phase: 'waiting' }
        if (!pending || entry.ticket.notBefore <= now) $.clock.after(Math.max(COMPACT_DELAY_MS, entry.ticket.notBefore - now), () => compactNow($, entry))
        pending = entry
      }
    } catch (error) {
      await log($, { event: 'error', reason: 'turn.complete', detail: String(error) })
    }
    return result
  })

  on('session.compact', async ($, e, next) => {
    // 子 agent 自己的压缩和提前计算的摘要不干预；原生自动压缩一律放行；笔记由 SessionStart 补回。
    if (e.agentId || e.trigger === 'precompute') return next(e)
    const queued = queuedCompaction(e, pending?.phase === 'queued')
    const ours = queued === 'ours'
    if (queued === 'stale') {
      await log($, { event: 'compacted', action: 'skipped', trigger: 'plugin', detail: 'stale' })
      return { skip: 'SmartCompact: skipped a queued compaction that is no longer needed.' }
    }
    // 排着的那次已经用不上了：就是这次，或者原生压缩、用户的 /compact 先压了。
    if (pending?.phase === 'queued') pending = null
    const state = await loadSession($)
    const result = await next(withFullInstructions(e))
    if (result.skip !== undefined) return result
    const reads = cycleReads(state)
    await saveSession($, withCompaction(state, result.tokensBefore ?? 0, result.tokensAfter ?? 0, e.trigger !== 'manual' || ours))
    const trigger = ours ? 'plugin-queued' : e.trigger
    await log($, { event: 'compacted', trigger, tokensBefore: result.tokensBefore, tokensAfter: result.tokensAfter, ...reads })
    return result
  }).catch(($, e, next) => next(withFullInstructions(e)))
}
