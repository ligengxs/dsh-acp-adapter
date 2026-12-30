import { symbols, type Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isDeepStrictEqual } from 'node:util'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { singleTargetPathKeys } from '../../contract/review-operation-detail.ts'

export interface ReadOnlyQueryOptions {
  /** Synchronous, side-effect free. Only literal true accepts this argument snapshot. */
  readonly matchesArguments?: (args: Record<string, unknown> | undefined) => boolean
}

export interface ReadOnlyQueryClaim {
  readonly signal: AbortSignal
  isCurrent(): boolean
}

interface Declaration extends ReadOnlyQueryOptions {
  readonly signal: AbortSignal
  readonly owner: Context
}

// Cordis wraps a service for each caller. Compare the underlying service, not the proxy.
function toolsOwner(ctx: Context): object | undefined {
  const tools = ctx.get('tools', false)
  return tools && (Reflect.get(tools, symbols.original) ?? tools)
}

function eligible(definition: ToolDefinition) {
  return definition.host !== 'explicit' && definition.resolveHost === undefined && definition.origin === undefined
}

function conflicting(args: Record<string, unknown>): boolean {
  for (const aliases of [
    singleTargetPathKeys,
    ['command', 'cmd', 'CommandLine', 'commandLine', 'command_line', 'argv'],
    ['cwd', 'Cwd', 'working_dir'],
  ]) {
    const values = aliases.filter((key) => Object.hasOwn(args, key)).map((key) => args[key])
    if (values.some((value) => !isDeepStrictEqual(value, values[0]))) return true
  }
  return false
}

// The policy and bridge can be loaded from different bundles. Keep the registry
// off the public service type while sharing its key across those entry points.
const registry = Symbol.for('@zaimokuza/dsh-acp-adapter/read-only-queries')

export function installReadOnlyQueries(service: object) {
  const queries = new ReadOnlyQueries()
  Object.defineProperty(service, registry, { value: queries })
  return queries
}

export function matchReadOnlyQuery(ctx: Context, definition: ToolDefinition, input: unknown) {
  const policy = ctx.get('acpPermissionPolicy', false)
  const queries: ReadOnlyQueries | undefined = policy && Reflect.get(policy, registry)
  return queries?.match(ctx, definition, input)
}

/** One registry per policy service, partitioned by the actual Host tools service. */
export class ReadOnlyQueries {
  private readonly scopes = new WeakMap<object, WeakMap<ToolDefinition, Declaration>>()

  declare(owner: Context, definition: ToolDefinition, options: ReadOnlyQueryOptions, lifetime: AbortSignal) {
    const tools = toolsOwner(owner)
    if (!tools || lifetime.aborted || !eligible(definition)) throw new TypeError('Ineligible read-only query')
    const { matchesArguments } = options
    if (matchesArguments !== undefined && typeof matchesArguments !== 'function')
      throw new TypeError('Expected a read-only query argument matcher')
    const entries = this.scopes.get(tools) ?? new WeakMap<ToolDefinition, Declaration>()
    if (entries.has(definition)) throw new Error('Read-only query already declared')
    this.scopes.set(tools, entries)
    const controller = new AbortController()
    const signal = AbortSignal.any([lifetime, controller.signal])
    const entry: Declaration = {
      owner,
      signal,
      ...(matchesArguments && { matchesArguments }),
    }
    const dispose = () => {
      if (entries.get(definition) === entry) entries.delete(definition)
      controller.abort()
    }
    owner.effect(() => dispose, 'dsh-acp: revoke read-only query')
    entries.set(definition, entry)
    return { dispose }
  }

  match(ctx: Context, definition: ToolDefinition, input: unknown): ReadOnlyQueryClaim | undefined {
    const tools = toolsOwner(ctx)
    if (!tools) return
    const entries = this.scopes.get(tools)
    const entry = entries?.get(definition)
    if (!entry || !eligible(definition) || entry.signal.aborted) return
    const args = plainToolRecord(input)
    if (input !== undefined && (!args || conflicting(args))) return
    const snapshot = structuredClone(args)
    try {
      if (entry.matchesArguments && entry.matchesArguments(structuredClone(snapshot)) !== true) return
    } catch {
      return
    }
    const isCurrent = () =>
      !entry.signal.aborted &&
      entries?.get(definition) === entry &&
      toolsOwner(ctx) === tools &&
      toolsOwner(entry.owner) === tools &&
      eligible(definition) &&
      isDeepStrictEqual(input, snapshot)
    return isCurrent() ? { signal: entry.signal, isCurrent } : undefined
  }
}
