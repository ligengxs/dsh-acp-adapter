import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { ContextObserver } from '../../../src/domain/session/context-coverage.ts'
import { currentModelContextSnapshots } from '../../../src/domain/session/model-context-snapshots.ts'
import { prepareAcpPrompt } from '../../../src/domain/session/prompt-content.ts'

const cwd = resolve('repo')
const message = (text: string, source: object = { kind: 'user' }) =>
  createUserMessage({ content: [{ type: 'text', text }], source: source as never })
const task = message('continue')
const entries = [
  { name: 'review', description: 'check code' },
  { name: 'private', description: 'local' },
]
const frame =
  '<system-reminder>\n<available_skills>\n- \x60review\x60: check code\n- \x60private\x60: local\n</available_skills>\nKeep routing guidance\n</system-reminder>'
const catalog = message(frame, { kind: 'skill-catalog', form: 'catalog', entries })
const winner = {
  ...entries[0]!,
  provider: 'filesystem',
  source: 'project-agents',
  rank: 200,
  realPath: resolve('repo/skill/SKILL.md'),
  content: 'complete body',
  automatic: true,
  loadable: true,
}
const evidence = { id: catalog.id, winners: [winner], native: [winner] }
const observer = (data = evidence): ContextObserver => ({
  acpSessionId: 'a',
  observeContext: (request) => ({ request, catalog: data }),
})
type Options = Parameters<typeof prepareAcpPrompt>[1]
async function render(messages: UserMessage[], options: Partial<Options> = {}) {
  const result = await prepareAcpPrompt(messages, {
    cwd,
    observer: observer(),
    imageEnabled: false,
    signal: new AbortController().signal,
    modelContextSnapshots: currentModelContextSnapshots([catalog]),
    ...options,
  })
  return {
    text: result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
    key: result.projection?.key,
  }
}

describe('ACP request coverage', () => {
  it('keeps a complete DSH delivery when no native facts exist and collapses only adjacent identical frames', async () => {
    const copy = message(frame, catalog.source)
    const options = { observer: {} }
    expect((await render([task, catalog, copy], options)).text.split(frame)).toHaveLength(2)
    expect((await render([catalog, message(frame), copy], options)).text.split(frame)).toHaveLength(4)
    expect((await render([catalog, copy], { observer: { acpSessionId: 'a' } })).text).toContain('review')
    expect((await render([copy, catalog])).text).not.toContain('review')
    expect((await render([catalog, message('different', catalog.source)])).text).toContain(frame)
  })

  it('uses real paths from both loaders, keeps private entries and changes the receipt when coverage lapses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp006-'))
    try {
      const dir = join(root, 'skill')
      mkdirSync(dir)
      writeFileSync(join(dir, 'SKILL.md'), winner.content)
      symlinkSync(dir, join(root, 'alias'), 'junction')
      const data = {
        ...evidence,
        winners: [{ ...winner, realPath: realpathSync(join(root, 'alias', 'SKILL.md')) }],
        native: [{ ...winner, realPath: realpathSync(join(dir, 'SKILL.md')) }],
      }
      const first = await render([task, catalog], { observer: observer(data) })
      expect(first.text).not.toContain('review')
      expect(first.text).toContain('private')
      expect(first.text).toContain('Keep routing guidance')
      expect(first.text).toContain('supplied below')
      const next = await render([task], { observer: observer(data) })
      expect(next.key).toBe(first.key)
      expect(next.text).not.toContain('review')
      data.winners[0]!.content = 'body changed without a catalog update'
      const changed = await render([task], { observer: observer(data) })
      expect(changed.key).not.toBe(first.key)
      expect(changed.text).toContain(frame)
      expect(catalog.content[0]).toMatchObject({ text: frame })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    { realPath: resolve('other/SKILL.md') },
    { content: 'changed' },
    { content: '' },
    { automatic: false },
    { loadable: false },
    { description: 'different trigger' },
  ])('retains the DSH catalog on native mismatch %j', async (patch) => {
    const data = { ...evidence, native: [{ ...winner, ...patch }] }
    expect((await render([task, catalog], { observer: observer(data) })).text).toContain(frame)
  })

  it.each([
    ['project-dsh', 100],
    ['custom', 300],
    ['user-dsh', 400],
    ['bundled', 600],
    ['project-agents', 500],
  ] as const)('never hides %s at rank %i', async (source, rank) => {
    const data = { ...evidence, winners: [{ ...winner, source, rank }] }
    expect((await render([task], { observer: observer(data) })).text).toContain(frame)
  })

  it('requires unique, complete, current observations and honors explicit DSH selection anywhere', async () => {
    for (const data of [
      { ...evidence, native: [] },
      { ...evidence, winners: [{ ...winner, provider: 'unknown' }] },
      { ...evidence, winners: [{ ...winner, automatic: false }] },
      { ...evidence, winners: [{ ...winner, loadable: false }] },
      { ...evidence, native: [winner, winner] },
      { ...evidence, winners: [winner, winner] },
      { ...evidence, id: task.id },
    ]) {
      expect((await render([task], { observer: observer(data) })).text).toContain(frame)
    }
    const incomplete = message(frame, { kind: 'skill-catalog', form: 'catalog', entries, incomplete: true })
    expect(
      (
        await render([task, incomplete], {
          modelContextSnapshots: currentModelContextSnapshots([incomplete]),
          observer: observer({ ...evidence, id: incomplete.id }),
        })
      ).text,
    ).toContain(frame)
    expect((await render([message('line one\nplease /review /review now')])).text).toContain(frame)
    const explicit = message('DSH full content', { kind: 'skill-invocation', form: 'instructions', name: 'review' })
    const result = await render([task, explicit])
    expect(result.text).toContain(frame)
    expect(result.text).toContain('DSH full content')
  })

  it('isolates restore, fork, directory changes, stale requests, clear, PTC and revocation', async () => {
    const old = { sessionId: 'a', cwd }
    for (const source of [
      {},
      {
        acpSessionId: 'a',
        observeContext: () => {
          throw Error('offline')
        },
      },
      ...['a', 'resumed', 'fork'].map((acpSessionId) => ({
        acpSessionId,
        observeContext: () => ({ request: old, catalog: evidence }),
      })),
    ]) {
      expect((await render([task], { observer: source })).text).toContain(frame)
    }
    expect(
      (
        await render([task], {
          cwd: resolve('other'),
          observer: { acpSessionId: 'a', observeContext: () => ({ request: old, catalog: evidence }) },
        })
      ).text,
    ).toContain(frame)
    expect((await render([task], { reboundAgentInstructions: [message('history')] })).text).toContain(frame)
    const clear = await render([task], { modelContextSnapshots: [] })
    expect(clear.text).toContain('no current snapshot')
    expect(clear.text).not.toContain('private')
    const ptc = await render([task, catalog], { skillRoute: 'ptc' })
    expect(ptc.text).toContain('tools.skill')
    expect(ptc.text).not.toContain('review')
    const clearMessage = message('No skills are currently available.', {
      kind: 'skill-catalog',
      form: 'catalog',
      entries: [],
      update: true,
    })
    const cleared = await render([task, clearMessage], {
      modelContextSnapshots: currentModelContextSnapshots([catalog, clearMessage]),
    })
    expect(cleared.text).toContain('No skills are currently available.')
    expect(cleared.text).not.toContain('private')
    for (const options of [
      { skillRoute: 'disabled' as const },
      { skillRoute: 'ptc' as const, skillCatalogAvailable: false },
    ]) {
      const revoked = await render([task, catalog], options)
      expect(revoked.key).not.toBe(ptc.key)
      expect(revoked.text).not.toContain('private')
      expect(revoked.text).not.toContain('tools.skill')
    }
  })
})

describe('instruction precedence and authority', () => {
  const files = [
    '~/.agents/AGENTS.md',
    'AGENTS.md',
    'CLAUDE.md',
    'AGENTS.local.md',
    'sub/AGENTS.md',
    'sub/CLAUDE.local.md',
  ].map((path, precedence) => ({
    path,
    precedence,
    scope: path.replace(/([^/]+)$/, '\0$1'),
    content: 'rule ' + String(precedence),
    realPath: resolve(cwd, path),
  }))
  const changes = files.map(({ path, scope, content }) => ({
    action: 'set',
    path,
    scope,
    digest: createHash('sha1').update(content).digest('hex'),
  }))
  const source = { kind: 'agent-instructions', form: 'instructions', baseline: true, baselineIdentity: 'root', changes }
  const body =
    '<system-reminder>\nThe following workspace instructions apply.\n\n' +
    files.map((file) => 'Instructions from: ' + file.path + '\n\n' + file.content).join('\n\n') +
    '\n</system-reminder>'
  const base = message(body, source)
  const observed = (active = files): ContextObserver => ({
    acpSessionId: 'a',
    observeContext: (request) => ({ request, baseline: { id: base.id, identity: 'root', files, active } }),
  })
  it('removes proven scopes only, keeps local overlays, user and nested guidance, and preserves later changes', async () => {
    const updates = ['set', 'replace', 'remove'].map((action) =>
      message(action + ' delta', { kind: source.kind, form: source.form, changes: [{ ...changes[4], action }] }),
    )
    const active = [files[1]!, files[3]!, files[5]!]
    const { text } = await render([base, task, ...updates], { observer: observed(active) })
    expect(text).not.toContain('rule 1')
    expect(text).toMatch(/rule 0.*rule 2.*rule 3.*rule 4.*rule 5.*continue.*set delta.*replace delta.*remove delta/s)
    const all = await render([base, task], { observer: observed() })
    expect(all.text).not.toContain('rule 0')
    expect(all.text).not.toContain('rule 4')
    expect(all.text).toContain('rule 5')
    const duplicate = message(body, source)
    const rebound = await render([base, duplicate, task], { reboundAgentInstructions: [base, duplicate, task] })
    expect(rebound.text.split(body)).toHaveLength(2)
  })
  it('retains conflicting, truncated and replacement frames and does not touch original user text or history', async () => {
    for (const patch of [
      { path: 'other' },
      { content: 'different' },
      { scope: 'sub' },
      { realPath: resolve('other') },
      { precedence: 3 },
    ]) {
      expect((await render([base, task], { observer: observed([{ ...files[1]!, ...patch }]) })).text).toContain(body)
    }
    for (const value of [
      body.slice(0, -10),
      body.replace('The following', 'This complete baseline replaces. The following'),
    ]) {
      expect(
        (await render([{ ...base, content: [{ type: 'text', text: value }] }, task], { observer: observed() })).text,
      ).toContain(value)
    }
    expect((await render([base, message(body)], { observer: observed() })).text.split(body)).toHaveLength(2)
    const restored = await render([task], {
      reboundAgentInstructions: [base, message('earlier private user')],
      observer: observed(),
    })
    expect(restored.text).toContain(body)
    expect(restored.text).not.toContain('earlier private user')
    expect((await render([base, message(body, source), task], { observer: {} })).text.split(body)).toHaveLength(2)
  })
})
