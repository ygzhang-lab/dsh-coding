/**
 * Message sources and constructors this plugin contributes to the model-visible
 * surface. Declaring the source kinds here (rather than inventing a user prompt)
 * is what keeps an injected stage fragment and a control notice distinguishable
 * from a real human message in derived history.
 *
 * @module dsh-coding/core/messages
 */
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Per-step stage contract injected by the Coding runtime. */
    'dsh-coding-stage': { kind: 'dsh-coding-stage' } & ContextFormed
    /** A control notice produced by `/coding` and by the stage machine. */
    'dsh-coding-control': { kind: 'dsh-coding-control' } & ContextFormed
  }
}

/** The one-line summary bound of a context notice. */
const SUMMARY_MAX = 120

/** 注入正文里标记「交接文档快照」的 summary 前缀；写入与识别共用这一个常量。 */
export const ARCHIVED_HANDOFF_SUMMARY_PREFIX = 'archived handoff'

/**
 * 判断一条待发或已发消息是不是本插件注入的交接文档快照。
 *
 * 只认来源标签与 summary 前缀，不匹配正文——正文里可能带用户自己的文本。
 * 字段缺失或类型不对一律返回 false，判定本身不抛错。
 * @param message - 任意待判定值（宿主 inbox 里的 UserMessage，或任意未知输入）。
 * @returns 是本插件注入的快照时为 true。
 */
export function isArchivedHandoffNotice(message: unknown): boolean {
  const source = (message as { source?: unknown } | null | undefined)?.source as
    | { kind?: unknown; form?: unknown; summary?: unknown }
    | null
    | undefined
  if (source === null || source === undefined) return false
  if (source.kind !== 'dsh-coding-control' || source.form !== 'notice') return false
  return typeof source.summary === 'string'
    && source.summary.startsWith(ARCHIVED_HANDOFF_SUMMARY_PREFIX)
}

/**
 * Build the per-step stage context message.
 * @param text - complete stage fragment.
 * @param summary - one-line account shown without expanding the row.
 * @returns an immutable user-role context message.
 */
export function stageMessage(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-coding-stage',
      form: 'notice',
      summary: boundContextSummary(summary.slice(0, SUMMARY_MAX)),
    },
  })
}

/**
 * Build a control notice delivered by `agent.followup()` or `agent.steer()`.
 * @param text - what the runtime decided and what the model should do.
 * @param summary - one-line account for the conversation row.
 * @returns an immutable user-role context message.
 */
export function controlMessage(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsh-coding-control',
      form: 'notice',
      summary: boundContextSummary(summary.slice(0, SUMMARY_MAX)),
    },
  })
}
