import { z } from 'zod'

const identifier = z.string().min(1).max(4096)

/** An Agent-owned position captured at a completed ACP prompt boundary. */
export const acpHistoryForkPointSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cursor'), cursorId: identifier }),
  z.object({ kind: z.literal('codex-message'), messageId: identifier }),
])

export type AcpHistoryForkPoint = z.infer<typeof acpHistoryForkPointSchema>

export interface AcpCursorUpdate {
  readonly sessionUpdate: 'cursor_update'
  readonly _meta?: Record<string, unknown> | null
  readonly cursorId: string
  readonly capabilities?: { readonly fork?: Record<string, unknown> | null } | null
  readonly anchor?: {
    readonly type: string
    readonly position: string
    readonly messageId?: string
    readonly toolCallId?: string
    readonly compactionId?: string
  } | null
}
