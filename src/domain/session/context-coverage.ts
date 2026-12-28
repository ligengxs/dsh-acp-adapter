import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { ModelContextSnapshot } from './model-context-snapshots.ts'

/** Only a trusted local observer of BOTH loaders may supply this. Never deserialize
 * it from commands, message metadata, replay, or an Agent's self-report. Paths
 * are realpath results from the same local filesystem at load time. */
interface LoadedFile {
  realPath: string
  content: string
}

interface Skill extends LoadedFile {
  name: string
  description: string
  automatic: boolean
  loadable: boolean
}

interface Rule extends LoadedFile {
  path: string
  scope: string
  precedence: number
}

interface Observation {
  request: CoverageRequest
  catalog?: {
    id: string
    winners: readonly (Skill & { provider: string; source: string; rank?: number })[]
    native: readonly Skill[]
  }
  baseline?: {
    id: string
    identity: string
    files: readonly Rule[]
    active: readonly Rule[]
  }
}

interface CoverageRequest {
  readonly sessionId: string
  readonly cwd: string
}

/** No built-in ACP command listing proves automatic invocation or active instructions. */
export interface ContextObserver {
  readonly acpSessionId?: string | undefined
  observeContext?(request: CoverageRequest): Observation | undefined
}

function sameFile(left: LoadedFile, right: LoadedFile) {
  return (
    isAbsolute(left.realPath) &&
    left.realPath === right.realPath &&
    typeof left.content === 'string' &&
    left.content.length > 0 &&
    left.content === right.content
  )
}

function explicitlySelected(messages: readonly UserMessage[]) {
  const selected = new Set<string>()
  for (const message of messages) {
    const source = message.source as { kind: string; name?: string }
    if (source.kind === 'skill-invocation' && source.name) selected.add(source.name)
    if (source.kind !== 'user') continue
    for (const block of message.content) {
      if (block.type !== 'text') continue
      for (const match of block.text.matchAll(/(?:^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)) selected.add(match[1]!)
    }
  }
  return selected
}

function projectCatalog(
  snapshot: ModelContextSnapshot,
  proof: NonNullable<Observation['catalog']>,
  selected: Set<string>,
) {
  const entries = snapshot.entries
  if (!entries?.length || !snapshot.id || snapshot.id !== proof.id) return snapshot
  const names = new Set(entries.map((entry) => entry.name))
  if (names.size !== entries.length) return snapshot
  if (entries.some(({ name, description }) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || /[\r\n]/.test(description)))
    return snapshot
  const rows = entries.map(({ name, description }) => {
    const escaped = description.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    return `- \`${name}\`: ${escaped}`
  })
  const frame = (lines: string[]) => ['<available_skills>', ...lines, '</available_skills>'].join('\n')
  const original = frame(rows)
  const parts = snapshot.text.split(original)
  if (parts.length !== 2 || parts.some((part) => /<\/?available_skills>/.test(part))) return snapshot
  const kept = rows.filter((_, index) => {
    const { name, description } = entries[index]!
    if (selected.has(name)) return true
    const matches = proof.winners.filter((skill) => skill.name === name)
    const native = proof.native.filter((skill) => skill.name === name)
    const winner = matches[0]
    const peer = native[0]
    if (!winner || !peer || matches.length !== 1 || native.length !== 1) return true
    // SkillRegistry.get returns the winner after ranking and omits the candidate rank.
    const shared =
      winner.provider === 'filesystem' &&
      ((winner.source === 'project-agents' && (winner.rank === undefined || winner.rank === 200)) ||
        (winner.source === 'user-agents' && (winner.rank === undefined || winner.rank === 500)))
    return !(
      shared &&
      sameFile(winner, peer) &&
      winner.description === description &&
      peer.description === description &&
      winner.automatic === true &&
      winner.loadable === true &&
      peer.automatic === true &&
      peer.loadable === true
    )
  })
  if (kept.length === rows.length) return snapshot
  return { ...snapshot, text: parts[0] + frame(kept) + parts[1] }
}

// Reconstruct the whole initial frame from the ordered files. Never parse headings
// out of file bodies or edit replacement, removal, budget or host-qualified frames.
function projectBaseline(message: UserMessage, proof: NonNullable<Observation['baseline']>): UserMessage {
  const source = message.source as {
    kind: string
    form?: string
    baseline?: boolean
    baselineIdentity?: string
    changes?: unknown[]
  }
  const block = message.content[0]
  if (
    source.kind !== 'agent-instructions' ||
    source.form !== 'instructions' ||
    source.baseline !== true ||
    !message.id ||
    message.id !== proof.id ||
    !proof.identity ||
    source.baselineIdentity !== proof.identity ||
    message.content.length !== 1 ||
    block?.type !== 'text' ||
    !proof.files.length
  )
    return message
  const changes = proof.files.map(({ scope, path, content }) => ({
    action: 'set',
    scope,
    path,
    digest: createHash('sha1').update(content).digest('hex'),
  }))
  if (
    !isDeepStrictEqual(source.changes, changes) ||
    new Set(changes.map((change) => change.scope)).size !== changes.length
  )
    return message
  const intro = block.text.split('\n\n', 1)[0]!
  if (
    !intro.startsWith('<system-reminder>\nThe following workspace instructions ') ||
    intro.includes('Instructions from:')
  )
    return message
  const render = (files: readonly Rule[]) =>
    [
      intro,
      ...files.map((file) =>
        ('Instructions from: ' + file.path + '\n\n' + file.content).replaceAll(
          '</system-reminder>',
          '<\\/system-reminder>',
        ),
      ),
    ].join('\n\n') + '\n</system-reminder>'
  if (render(proof.files) !== block.text) return message
  const kept = proof.files.filter((file, index) => {
    if (!file.scope || !/(^|[\\/])(AGENTS|CLAUDE)\.md$/.test(file.path) || file.precedence !== index) return true
    const matches = proof.active.filter((rule) => rule.scope === file.scope)
    const peer = matches[0]
    return (
      !peer || matches.length !== 1 || peer.path !== file.path || peer.precedence !== index || !sameFile(file, peer)
    )
  })
  if (kept.length === proof.files.length) return message
  return { ...message, content: [{ ...block, text: render(kept) }] }
}

export function projectContext(
  messages: readonly UserMessage[],
  snapshots: readonly ModelContextSnapshot[],
  observer: ContextObserver | undefined,
  cwd: string | undefined,
) {
  // Adjacent duplicate DSH deliveries need no native evidence: the identical
  // generated message still crosses this very request, including its source order.
  const admitted = messages.filter((message, index) => {
    const next = messages[index + 1]
    const source = message.source as { kind: string; form?: string; baseline?: boolean; baselineIdentity?: string }
    if (
      !next ||
      message.role !== 'user' ||
      next.role !== 'user' ||
      message.content.length !== 1 ||
      message.content[0]?.type !== 'text' ||
      !message.content[0].text
    )
      return true
    if (
      !(source.kind === 'skill-catalog' && source.form === 'catalog') &&
      !(
        source.kind === 'agent-instructions' &&
        source.form === 'instructions' &&
        source.baseline === true &&
        source.baselineIdentity
      )
    )
      return true
    return !isDeepStrictEqual(next.source, source) || !isDeepStrictEqual(next.content, message.content)
  })
  const unchanged = { messages: admitted, snapshots }
  try {
    if (!observer?.observeContext || !observer.acpSessionId || !cwd) return unchanged
    const request = Object.freeze({ sessionId: observer.acpSessionId, cwd })
    const proof = observer.observeContext(request)
    if (proof?.request !== request || observer.acpSessionId !== request.sessionId) return unchanged
    const catalog = snapshots.find((snapshot) => snapshot.source === 'skill-catalog')
    const inBand = admitted.filter((message) => (message.source.kind as string) === 'skill-catalog')
    const complete = inBand.every((message) => {
      const source = message.source as { form?: string; entries?: unknown; incomplete?: boolean }
      const block = message.content[0]
      return (
        message.id === catalog?.id &&
        message.role === 'user' &&
        source.form === 'catalog' &&
        source.incomplete === undefined &&
        isDeepStrictEqual(source.entries, catalog?.entries) &&
        message.content.length === 1 &&
        block?.type === 'text' &&
        block.text === catalog?.text
      )
    })
    const projected =
      complete && catalog && proof.catalog && projectCatalog(catalog, proof.catalog, explicitlySelected(messages))
    return {
      snapshots:
        projected && projected !== catalog ? snapshots.map((item) => (item === catalog ? projected : item)) : snapshots,
      messages: admitted.map((message) => {
        const block = message.content[0]
        if (projected && projected !== catalog && inBand.includes(message) && block?.type === 'text')
          return { ...message, content: [{ ...block, text: projected.text }] }
        return proof.baseline ? projectBaseline(message, proof.baseline) : message
      }),
    }
  } catch {
    return unchanged
  }
}
