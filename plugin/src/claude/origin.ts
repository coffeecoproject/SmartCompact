// 一条消息或斜杠命令是不是用户本人来的：只有用户来的才撤销等着的压缩，自动来的一轮跑完后再重新判断。

import type { PromptOrigin } from 'claude-code'

/**
 * 自动来的：后台通知、定时任务、别的会话和子 agent、协调和观察者。
 * 引擎认不出来源的（unclassified）不算：语音通话、没盖来源的打字和排队输入、转发来的用户本人意图都标成它。
 */
const AUTOMATIC: ReadonlySet<PromptOrigin['kind']> = new Set<PromptOrigin['kind']>([
  'task-notification',
  'scheduled-trigger',
  'peer',
  'peer-send-message',
  'projects-relay',
  'coordinator',
  'observer',
  'observer-activity',
])

/** 插件发的只有以用户名义发的算用户本人；其余不在上面的都算，以后新增的来源也算：认错了只是照旧撤销，不会在用户还在时压缩。 */
export const fromUser = (origin: PromptOrigin): boolean => (origin.kind === 'plugin' ? origin.asUser === true : !AUTOMATIC.has(origin.kind))
