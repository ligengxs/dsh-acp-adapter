import type { AuthMethod, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { plainToolRecord, qualifiedMcpTool } from './mcp-tool.ts'

export interface AntigravityIdentity {
  descriptorId: unknown
  runtime: unknown
  agent?: { readonly name?: string; readonly version?: string } | undefined
  protocolVersion?: number | undefined
}

export function antigravityCandidate(identity: AntigravityIdentity): boolean {
  const v = identity.agent?.version
  if (
    identity.descriptorId !== 'antigravity' ||
    identity.runtime !== 'antigravity' ||
    identity.protocolVersion !== 1 ||
    identity.agent?.name !== 'Antigravity ACP Server' ||
    !v ||
    v.length > 256
  )
    return false
  const parsed = /^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(v)
  return !!parsed && (Number(parsed[1]) > 5 || (parsed[1] === '5' && Number(parsed[2]) >= 28))
}

export function antigravityPeer(
  identity: AntigravityIdentity | undefined,
  live: {
    readonly agentInfo?: { readonly name?: string; readonly version?: string } | null | undefined
    readonly protocolVersion?: number | undefined
    readonly agentCapabilities?: import('@agentclientprotocol/sdk/unstable').AgentCapabilities | undefined
  },
): boolean {
  return (
    !!identity &&
    antigravityCandidate(identity) &&
    live.protocolVersion === 1 &&
    live.agentInfo?.name === identity.agent?.name &&
    live.agentInfo?.version === identity.agent?.version &&
    live.agentCapabilities?.sessionCapabilities?.fork != null &&
    live.agentCapabilities.loadSession === true
  )
}

/** Refined Antigravity wrapper's documented executable override. */
export const antigravityCompatibility = {
  authMethod: 'oauth-personal',
  executableOverrideEnv: 'REFINED_AGY_ACP_BIN',
  probeModelConfigOptions: true,
  // Adapter budget for serialized schemas, not an Agent limit or token estimate.
  eagerCatalogBytes: 32 * 1024,
} as const

export function supportsPersonalOAuth(methods: readonly AuthMethod[]): boolean {
  return methods.some(
    (method) => method.id === antigravityCompatibility.authMethod && !('type' in method && method.type === 'terminal'),
  )
}

/** Match only the observed Antigravity interaction transport signature; this is not permission authority. */
export function isAntigravityInteractionCall(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const call = value as Record<string, unknown>
  if (
    typeof call.toolCallId !== 'string' ||
    !/^interaction_[0-9a-f]{8}$/.test(call.toolCallId) ||
    typeof call.title !== 'string' ||
    call.title.trim() === '' ||
    call.name != null ||
    call.kind != null
  )
    return false

  const rawInput = call.rawInput
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return false
  const prototype = Object.getPrototypeOf(rawInput)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(rawInput).length !== 0) return false

  const meta = call._meta
  if (meta != null) {
    if (typeof meta !== 'object' || Array.isArray(meta)) return false
    const metadata = meta as Record<string, unknown>
    if (
      [
        'mcp',
        'is_mcp_tool_call',
        'server',
        'serverName',
        'tool',
        'toolName',
        'claudeCode',
        'cognition.ai/toolName',
      ].some((key) => key in metadata)
    )
      return false
  }
  return !['server', 'serverName', 'tool', 'toolName', 'mcp', 'is_mcp_tool_call'].some((key) => key in call)
}

// The nonce and tool names may both contain underscores. Never split or
// shorten the suffix before checking it against the live directory.
export function antigravityDirectTool(name: unknown, serverName: string): string | undefined {
  const prefix = `mcp_${serverName}_`
  return typeof name === 'string' && name.startsWith(prefix) ? name.slice(prefix.length) : undefined
}

function matchesIdentity(record: Record<string, unknown>, server: string, tool: string): boolean {
  return (
    ['server', 'serverName', 'ServerName'].every((key) => !Object.hasOwn(record, key) || record[key] === server) &&
    ['tool', 'toolName', 'ToolName'].every((key) => !Object.hasOwn(record, key) || record[key] === tool)
  )
}

/** Validate the wire envelope before the bridge looks up the advertised owner. */
export function antigravityToolIdentity(
  call: ToolCallUpdate,
  serverName: string,
): {
  tool?: string
  source?: 'antigravity-meta' | 'antigravity-input' | 'antigravity-title' | 'name'
  args?: Record<string, unknown>
} {
  if (isAntigravityInteractionCall(call)) return {}
  const input = plainToolRecord(call.rawInput)
  const metadata = call._meta === undefined ? {} : plainToolRecord(call._meta)
  const mcp = plainToolRecord(metadata?.mcp)
  if (call.name == null && !input && !mcp && call.title?.startsWith('MCP Tool ')) return { source: 'antigravity-title' }
  const lazy =
    call.name === 'call_mcp_tool' ||
    call.title?.startsWith('MCP Tool ') ||
    (input && (Object.hasOwn(input, 'ServerName') || Object.hasOwn(input, 'ToolName')))
  const direct = antigravityDirectTool(call.name, serverName)
  const tool = lazy ? input?.ToolName : mcp?.tool
  const source = lazy ? 'antigravity-input' : 'antigravity-meta'
  if (!lazy && !mcp) {
    if (
      direct &&
      call.title === `Run ${call.name}` &&
      metadata &&
      Object.keys(metadata).every((key) => key === 'is_mcp_tool_call' && metadata[key] === true) &&
      (!input || matchesIdentity(input, serverName, direct))
    )
      return { tool: direct, source: 'name' }
    if (
      metadata &&
      ['mcp', 'is_mcp_tool_call', 'server', 'serverName', 'tool', 'toolName'].some((key) =>
        Object.hasOwn(metadata, key),
      )
    )
      return { source: 'antigravity-meta' }
    return call.name == null ? {} : { source: 'name' }
  }
  if (!metadata || typeof tool !== 'string' || !tool || tool.trim() !== tool || !serverName) return { source }
  const args = lazy ? plainToolRecord(input?.Arguments) : undefined
  if (lazy) {
    // AGY uses kind=execute for this wrapper too. Only the exact transport
    // fields identify it. Never reinterpret a command or a display label.
    if (
      !input ||
      !['ServerName', 'ToolName', 'Arguments'].every((key) => Object.hasOwn(input, key)) ||
      input.ServerName !== serverName ||
      !args ||
      Object.keys(input).length !== 3 ||
      (call.name != null && call.name !== 'call_mcp_tool') ||
      call.title !== `MCP Tool ${tool}` ||
      (call.kind != null && call.kind !== 'execute' && call.kind !== 'other')
    )
      return { source }
  } else {
    if (
      call.name != null &&
      call.name !== tool &&
      direct !== tool &&
      qualifiedMcpTool(serverName, call.name) !== tool &&
      call.name !== `${serverName}_${tool}`
    )
      return { source }
    if (
      call.title != null &&
      (direct !== undefined ||
        call.title.startsWith('Run mcp_') ||
        call.title.startsWith(serverName + '_') ||
        call.title.startsWith('dshteam_')) &&
      antigravityTitledTool(call.title, serverName) !== tool
    )
      return { source }
    if (input && !matchesIdentity(input, serverName, tool)) return { source }
  }
  const claudeCode = plainToolRecord(metadata.claudeCode)
  const claudeIdentityValid =
    !Object.hasOwn(metadata, 'claudeCode') ||
    (claudeCode !== undefined &&
      Object.hasOwn(claudeCode, 'toolName') &&
      qualifiedMcpTool(serverName, claudeCode.toolName) === tool &&
      (!Object.hasOwn(claudeCode, 'mcpServer') || plainToolRecord(claudeCode.mcpServer)?.name === serverName))
  const devinIdentityValid =
    !Object.hasOwn(metadata, 'cognition.ai/toolName') ||
    qualifiedMcpTool(serverName, metadata['cognition.ai/toolName']) === tool

  if (
    (Object.hasOwn(metadata, 'mcp') &&
      (!mcp || mcp.server !== serverName || mcp.tool !== tool || !matchesIdentity(mcp, serverName, tool))) ||
    ['codebuddy.ai/toolName', 'cognition.ai/permissionRule', 'cognition.ai/inferenceToolName'].some((key) =>
      Object.hasOwn(metadata, key),
    ) ||
    (Object.hasOwn(metadata, 'is_mcp_tool_call') && metadata.is_mcp_tool_call !== true) ||
    !matchesIdentity(metadata, serverName, tool) ||
    !claudeIdentityValid ||
    !devinIdentityValid
  )
    return { source }
  return { tool, source, ...(args && { args }) }
}

/** Keep the MCP owner for revocation even if native input contradicts it. */
export function antigravityNativeInput(call: ToolCallUpdate): boolean {
  const input = plainToolRecord(call.rawInput)
  return (
    input !== undefined &&
    ['CommandLine', 'commandLine', 'command', 'AbsolutePath', 'TargetFile', 'TargetContent', 'CodeContent'].some(
      (key) => Object.hasOwn(input, key),
    )
  )
}

/** An unqualified title may identify a presentation row, never a permission. */
export function antigravityTitledTool(title: unknown, serverName: string): string | undefined {
  if (typeof title === 'string' && title.startsWith('MCP Tool ')) return title.slice('MCP Tool '.length)
  if (typeof title === 'string' && title.startsWith('Run mcp_'))
    return antigravityDirectTool(title.slice(4), serverName)
  const prefix = `${serverName}_`
  return typeof title === 'string' && title.startsWith(prefix) ? title.slice(prefix.length) : undefined
}

export function antigravityPresentationTool(call: ToolCallUpdate, serverName: string): string | undefined {
  // A Run title alone may fence revocation but must not become a bare policy tool.
  if (call.title?.startsWith('Run mcp_')) return
  const name = antigravityTitledTool(call.title, serverName)
  return name !== undefined &&
    (call.name == null ||
      call.name === name ||
      call.name === `mcp__${serverName}__${name}` ||
      call.name === `${serverName}_${name}`)
    ? name
    : undefined
}
