import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { isCommandOperation } from '../../contract/review-operation-detail.ts'

const mcpKeys = new Set([
  'server',
  'serverName',
  'ServerName',
  'tool',
  'toolName',
  'ToolName',
  'mcp',
  'is_mcp_tool_call',
  'claudeCode',
])

export function isMcpIdentityKey(key: string): boolean {
  return mcpKeys.has(key) || key.startsWith('cognition.ai/') || key.startsWith('codebuddy.ai/')
}

/** Restore the native AGY execution kind without rewriting any argument or MCP envelope. */
export function nativeAntigravityPermission(call: ToolCallUpdate): ToolCallUpdate {
  const input = typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : undefined
  const bash = call.name === 'bash' && call.kind === 'other'
  const unnamed =
    call.name == null && call.kind == null && input && 'CommandLine' in input && typeof input.CommandLine === 'string'
  if (!bash && !unnamed) return call
  if (
    call.title?.startsWith('MCP Tool ') ||
    call.title?.startsWith('Run mcp_') ||
    call.title?.startsWith('dshteam_') ||
    (input && Object.hasOwn(input, 'Arguments')) ||
    [call, input, call._meta].some((record) => record && Object.keys(record).some(isMcpIdentityKey))
  )
    return call
  return { ...call, kind: 'execute' }
}

export interface PermissionOperation {
  readonly channel: 'shell' | 'terminal-input' | 'file' | 'patch' | 'team' | 'generic-mcp' | 'unknown'
  readonly displayKind: ToolCallUpdate['kind']
}

/** A transport execute envelope says nothing about a verified MCP tool's arguments. */
export function permissionOperation(
  call: ToolCallUpdate,
  verifiedToolName?: string,
  profile?: string,
): PermissionOperation {
  if (verifiedToolName === undefined) {
    // AGY native execution signatures were checked before policy evaluation.
    if (isCommandOperation(call.kind, profile === 'antigravity' ? undefined : call.name))
      return { channel: 'shell', displayKind: 'execute' }
    return {
      channel: call.kind === 'read' || call.kind === 'edit' ? 'file' : 'unknown',
      displayKind: call.kind,
    }
  }
  switch (verifiedToolName) {
    case 'bash':
    case 'pwsh':
      return { channel: 'shell', displayKind: 'execute' }
    case 'terminal_send':
      return { channel: 'terminal-input', displayKind: 'other' }
    case 'read':
    case 'read_image':
      return { channel: 'file', displayKind: 'read' }
    case 'edit':
    case 'write':
    case 'str_replace_editor':
      return { channel: 'file', displayKind: 'edit' }
    case 'apply_patch':
      return { channel: 'patch', displayKind: 'edit' }
    case 'subagent':
    case 'subagent_fork':
    case 'subagent_oar':
    case 'send_message':
      return { channel: 'team', displayKind: 'other' }
    case 'glob':
    case 'grep':
      return { channel: 'generic-mcp', displayKind: 'search' }
    case 'web_search':
    case 'web_fetch':
      return { channel: 'generic-mcp', displayKind: 'fetch' }
    default:
      return { channel: 'generic-mcp', displayKind: 'other' }
  }
}
