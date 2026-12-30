import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { detachedSession } from '../../support/session.ts'
import { externalAgentApproval } from '../../../src/host/composition/external-agent-approval.ts'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import AcpPermissionPolicy, {
  type ReadOnlyQueryOptions,
} from '../../../src/host/composition/external-permission-policy.ts'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import {
  createAcpNativePermissionHandler,
  validatePermissionResponse,
  NO_EXTERNAL_POLICY,
  type AcpNativeApprovalService,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const input = { provider: 'acp-antigravity-acp', model: 'fixture' }
const allowed = { outcome: 'selected', optionId: 'once' }
const denied = { outcome: 'selected', optionId: 'no' }
const cancelled = { outcome: 'cancelled' }

async function fixture(profile = 'antigravity', name = 'list_subagent_models') {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const agent = {
    ctx,
    session: detachedSession(SessionId('lead')),
    status: 'running',
    id: 'lead',
    inbox: { nextStep: [], nextTurn: [] },
  }
  const definition: ToolDefinition = defineTool({
    name,
    description: name,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'models',
  })
  let live = definition
  ctx.provide('tools', { get: (key: string) => (key === name ? live : undefined) } as never)
  ctx.provide('agents', { get: () => agent } as never)
  const service = await ctx.plugin(AcpPermissionPolicy)
  const policy = ctx.get('acpPermissionPolicy', false)!
  const declare = (options?: ReadOnlyQueryOptions, target = definition) =>
    policy.declareReadOnlyQuery(ctx, target, options)
  const lease = (await createDshToolBridge(ctx, agent.id, { mcpCapabilities: { http: true } }, profile, [
    { name, description: name, parameters: { type: 'object', properties: {} } },
  ]))!
  cleanup.push(() => lease.close())
  lease.beginPrompt(new AbortController().signal)
  const server = lease.servers[0]!.name
  const params: RequestPermissionRequest = {
    sessionId: 's',
    toolCall: {
      toolCallId: 'query',
      kind: 'execute',
      ...(profile === 'antigravity'
        ? {
            name: 'call_mcp_tool',
            title: 'MCP Tool ' + name,
            rawInput: { ServerName: server, ToolName: name, Arguments: structuredClone(input) },
          }
        : { name: 'mcp__' + server + '__' + name, rawInput: structuredClone(input) }),
    },
    options: [
      { kind: 'allow_once', optionId: 'once', name: 'Allow' },
      { kind: 'reject_once', optionId: 'no', name: 'Reject' },
    ],
  }
  const card = vi.fn<AcpNativeApprovalService['request']>(async () => 'rejected')
  const evaluate = vi.fn<NonNullable<AcpNativeApprovalService['evaluateBinary']>>(async () => NO_EXTERNAL_POLICY)
  const append = vi.fn(async (_record: AcpPermissionAuditRecord) => {})
  const audit = vi.fn(async () => {})
  const snapshots = new Map<string, RequestPermissionRequest['toolCall']>()
  const resolve = async (unattended = false, audited = true, realPolicy = false) => {
    return resolvePromptPermission(params, {
      snapshots,
      reviewedOperations: new WeakMap(),
      lease: () => lease,
      review: undefined,
      signal: undefined,
      agent: () => undefined,
      verifiedCwd: () => undefined,
      isCurrent: () => true,
      rememberFeedback() {},
      onPermissionCheck: audit,
      handler: (request, signal, _feedback, _review, verifiedToolName, hints) =>
        createAcpNativePermissionHandler({
          ...hints,
          ...(verifiedToolName && { verifiedToolName }),
          getAgent: () => agent,
          permissionProfile: profile,
          isUnattended: () => unattended,
          approval: realPolicy
            ? { ...externalAgentApproval(ctx, () => agent as unknown as Agent), request: card }
            : { request: card, evaluateBinary: evaluate, evaluateExternal: evaluate },
          ...(audited && { audit: { append } }),
        })(request, signal),
    })
  }
  const run = async (unattended = false, audited = true) => (await resolve(unattended, audited)).outcome
  return {
    resolve,
    ctx,
    policy,
    service,
    lease,
    definition,
    declare,
    name,
    server,
    params,
    run,
    card,
    evaluate,
    append,
    audit,
    snapshots,
    replace: () => {
      live = { ...definition }
    },
  }
}

it.each(['lazy', 'direct'])('audits one declared %s ACP read without a card even when unattended', async (mode) => {
  const f = await fixture()
  const matchesArguments = vi.fn((args) => args.provider === input.provider && args.model === input.model)
  f.declare({ matchesArguments })
  if (mode === 'direct') {
    const name = 'mcp_' + f.server + '_' + f.name
    f.params.toolCall = { toolCallId: 'direct', name, title: 'Run ' + name, rawInput: input }
  }
  expect(await f.run(true)).toEqual(allowed)
  expect(matchesArguments).toHaveBeenCalledExactlyOnceWith(input)
  expect(f.card).not.toHaveBeenCalled()
  expect(f.append.mock.calls.map(([r]) => r.data.phase)).toEqual(['asked', 'decided'])
  expect(f.append.mock.calls[1]![0].data).toMatchObject({
    decisionVia: 'external-policy',
    note: 'antigravity-declared-read-only-query',
    selectedOptionKind: 'allow_once',
  })
  const request = f.evaluate.mock.calls[0]![0]
  expect(request).not.toHaveProperty('readOnlyQueryCurrent')
  expect(JSON.stringify(request.params)).not.toContain('readOnlyQuery')
  expect(f.policy).not.toHaveProperty('matchReadOnlyQuery')
})

it.each(['list_subagent_models', 'taskboard_list', 'list_agents', 'mcp__external__list_agents'])(
  'shows undeclared %s with complete query arguments',
  async (name) => {
    const f = await fixture('antigravity', name)
    f.declare({}, { ...f.definition })
    expect(await f.run()).toEqual(denied)
    const card = f.card.mock.lastCall![0]
    expect(card.toolName).toBe(name)
    expect(card.reason).toContain(input.provider)
    expect(card.reason).not.toMatch(/Command details|未提供命令/)
    expect(card).not.toHaveProperty('commandLine')
  },
)

it.each(['metadata', 'cached name', 'cached arguments', 'foreign server'])(
  'does not use %s as declaration evidence',
  async (mode) => {
    const f = await fixture()
    const matchesArguments = vi.fn(() => true)
    f.declare({ matchesArguments })
    const toolCallId = 'query'
    if (mode === 'metadata') {
      f.params.toolCall = { toolCallId, rawInput: input, _meta: { mcp: { server: f.server, tool: f.name } } }
    } else if (mode === 'cached name') {
      const name = 'mcp_' + f.server + '_' + f.name
      f.snapshots.set(toolCallId, { toolCallId, name, title: 'Run ' + name })
      f.params.toolCall = { toolCallId, rawInput: input }
    } else if (mode === 'cached arguments') {
      f.snapshots.set(toolCallId, f.params.toolCall)
      f.params.toolCall = { toolCallId }
    } else {
      Object.assign(f.params.toolCall.rawInput as object, { ServerName: 'foreign' })
    }
    expect(await f.run()).toEqual(mode === 'foreign server' ? cancelled : denied)
    if (mode !== 'foreign server') expect(f.card).toHaveBeenCalledOnce()
    expect(matchesArguments).not.toHaveBeenCalled()
  },
)

it('cancels a declaration revoked during the bridge check', async () => {
  const f = await fixture()
  const handle = f.declare()
  f.audit.mockImplementation(async () => handle.dispose())
  expect(await f.run()).toEqual(cancelled)
  expect(f.evaluate).not.toHaveBeenCalled()
  expect(f.card).not.toHaveBeenCalled()
})

it.each(['lazy', 'direct'])('rejects conflicting path aliases on %s before matching', async (mode) => {
  const f = await fixture()
  const matchesArguments = vi.fn(() => true)
  f.declare({ matchesArguments })
  for (const alias of ['filepath', 'absolute_path', 'target_file']) {
    const args = { path: 'one', [alias]: 'two' }
    const name = 'mcp_' + f.server + '_' + f.name
    if (mode === 'direct') f.params.toolCall = { toolCallId: alias, name, title: 'Run ' + name, rawInput: args }
    else f.params.toolCall.rawInput = { ServerName: f.server, ToolName: f.name, Arguments: args }
    expect(await f.run()).toEqual(denied)
    expect(f.card.mock.lastCall![0].toolArgs).toEqual(args)
    expect(matchesArguments).not.toHaveBeenCalled()
  }
})

it.each(['deny-once', 'not-applicable', 'next'] as const)(
  'combines the real %s policy chain with a declaration',
  async (decision) => {
    const f = await fixture()
    f.declare()
    let calls = 0
    f.ctx.on('dsh-acp/binary-permission-policy', async (_request, next) => {
      calls++
      return decision === 'next' ? next() : decision
    })
    const response = await f.resolve(false, true, true)
    expect(calls).toBe(1)
    expect(response.outcome).toEqual(decision === 'next' ? allowed : denied)
    expect(f.card).toHaveBeenCalledTimes(decision === 'not-applicable' ? 1 : 0)
    expect(f.evaluate).not.toHaveBeenCalled()
  },
)

it.each(['manual', 'declared'])(
  'withdraws %s selections if revoked between prompt resolution and delivery',
  async (mode) => {
    const f = await fixture()
    if (mode === 'declared') f.declare()
    f.card.mockResolvedValue('allowed-once')
    const response = await f.resolve()
    expect(response.outcome).toEqual(allowed)
    queueMicrotask(() => f.lease.endPrompt())
    await Promise.resolve()
    expect((await validatePermissionResponse(response)).outcome).toEqual(cancelled)
    expect(f.append.mock.calls.map(([r]) => r.data.phase)).toEqual(['asked', 'decided', 'decision-withdrawn'])
  },
)

it.each(['explicit', 'resolver', 'origin'])('refuses a %s definition', async (kind) => {
  const f = await fixture()
  const change =
    kind === 'explicit'
      ? { host: 'explicit' as const }
      : kind === 'resolver'
        ? { resolveHost: () => undefined }
        : { origin: f.definition }
  expect(() => f.declare({}, { ...f.definition, ...change })).toThrow(/Ineligible/)
  expect(await f.run()).toEqual(denied)
})

it.each(['false', 'throws', 'conflict', 'before', 'no audit', 'different service'])(
  'requires approval on %s',
  async (mode) => {
    const f = await fixture()
    const matchesArguments = vi.fn((args) => {
      args.provider = 'mutated'
      if (mode === 'throws') throw new Error('invalid')
      return mode !== 'false'
    })
    if (mode === 'different service') {
      const other = new Context()
      cleanup.push(() => other.fiber.dispose())
      other.provide('tools', { get: () => f.definition } as never)
      f.policy.declareReadOnlyQuery(other, f.definition)
    } else {
      const handle = f.declare({ matchesArguments })
      if (mode === 'before') handle.dispose()
    }
    if (mode === 'conflict')
      Object.assign((f.params.toolCall.rawInput as { Arguments: object }).Arguments, { path: 'a', file_path: 'b' })
    expect(await f.run(false, mode !== 'no audit')).toEqual(denied)
    expect(f.card.mock.lastCall![0].toolArgs).toMatchObject(input)
  },
)

it.each(['codex', 'claude', 'devin', 'opencode', 'codebuddy'])(
  'never substitutes a declared read on %s',
  async (profile) => {
    const f = await fixture(profile)
    const matchesArguments = vi.fn(() => true)
    f.declare({ matchesArguments })
    expect(await f.run(true)).toEqual(denied)
    expect(matchesArguments).not.toHaveBeenCalled()
  },
)

it.each(['not-applicable', 'deny-once', 'cancelled'] as const)('honors explicit %s', async (decision) => {
  const f = await fixture()
  f.declare()
  f.evaluate.mockResolvedValue(decision)
  expect(await f.run()).toEqual(decision === 'cancelled' ? cancelled : denied)
  expect(f.card).toHaveBeenCalledTimes(decision === 'not-applicable' ? 1 : 0)
})

it.each(['allow_always', 'duplicate', 'missing'])('does not grant choices with %s', async (mode) => {
  const f = await fixture()
  f.declare()
  if (mode === 'missing') f.params.options.pop()
  else
    f.params.options.push({
      optionId: 'extra',
      name: 'Extra',
      kind: mode === 'duplicate' ? 'allow_once' : 'allow_always',
    })
  expect(await f.run(true)).not.toEqual(allowed)
  expect(f.append.mock.calls[1]![0].data).not.toMatchObject({ selectedOptionKind: 'allow_once' })
})

it.each(['asked', 'decided'])('fails closed when %s audit fails', async (phase) => {
  const f = await fixture()
  f.declare()
  f.append.mockImplementation(async (r) => {
    if (r.data.phase === phase) throw new Error('audit')
  })
  expect(await f.run()).toEqual(cancelled)
  expect(f.card).not.toHaveBeenCalled()
})

it.each(['dispose', 'replace', 'service', 'redeclare'])('withdraws a late grant after %s', async (change) => {
  const f = await fixture()
  const handle = f.declare()
  f.append.mockImplementation(async (r) => {
    if (r.data.phase !== 'decided') return
    if (change === 'replace') f.replace()
    else if (change === 'service') await f.service.dispose()
    else {
      handle.dispose()
      if (change === 'redeclare') f.declare()
    }
  })
  expect(await f.run()).toEqual(cancelled)
  await vi.waitFor(() =>
    expect(f.append.mock.calls.map(([r]) => r.data.phase)).toEqual(['asked', 'decided', 'decision-withdrawn']),
  )
})

it('revokes pending inspection on declaring fiber disposal', async () => {
  const f = await fixture()
  const owner = await f.ctx.plugin((ctx: Context) => {
    f.policy.declareReadOnlyQuery(ctx, f.definition)
  })
  await f.lease.inspectPermission!(f.params)
  const signal = f.lease.permissionSignal!(f.params)!
  expect(signal.aborted).toBe(false)
  await owner.dispose()
  expect(signal.aborted).toBe(true)
  expect(f.lease.validatePermissionDecision!(f.params)).toBe(false)
  expect(await f.run()).toEqual(denied)
})
