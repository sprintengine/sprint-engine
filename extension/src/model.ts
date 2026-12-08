// The board's records: tasks, features and the board's own settings, and the
// small rules that every writer shares. Nothing here touches BuildDog, so the
// rules are easy to test on their own.
//
// There is one board on each server, and it holds the tasks of every project
// on it. A task and a feature each name their project by its folder: the main
// checkout of the project, whichever worktree the work happens in.

export const LANES = ['triage', 'ready', 'in_progress', 'in_review', 'done'] as const
export type Lane = (typeof LANES)[number]

export const LANE_TITLES: Record<Lane, string> = {
  triage: 'Triage',
  ready: 'Ready',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
}

export const LINK_KINDS = ['pull_request', 'mockup', 'chat', 'other'] as const
export type LinkKind = (typeof LINK_KINDS)[number]

export type Link = {
  kind: LinkKind
  /** The address the link points at: a web address, or a chat's own address. */
  url: string
  title?: string
  addedAt: number
}

/** Who wrote a note or made a change: the owner, the engine itself, or an agent. */
export type Who =
  | { kind: 'owner' }
  | { kind: 'engine' }
  | { kind: 'agent'; workspaceId?: string; agentId?: string; cliId?: string; name?: string; unverified?: true }

export type Note = {
  at: number
  who: Who
  text: string
  /**
   * True for a note that someone wrote (sprint_note, the owner's note, or a
   * send-back), rather than a line that the board recorded about a change.
   * A card shows the latest written note.
   */
  written?: true
}

/** A chat, as BuildDog names it. */
export type ChatRef = { workspaceId: string; agentId: string }

/** The chat that holds a task. */
export type Holder = {
  workspaceId: string
  agentId: string
  cliId?: string
  model?: string
  /**
   * True when the extension started this chat, so it can send the chat
   * messages. A chat the extension
   * did not start can hold a task, but only reads notes on its own.
   */
  ownChat: boolean
  since: number
}

/**
 * When a Ready task may start. Absent means "with the next free agent".
 * `at` waits for a moment. `reset` waits
 * for the plan limit of the task's CLI and model to reset after `after`.
 */
export type StartRule = { kind: 'at'; at: number } | { kind: 'reset'; after: number }

/** Why a task is waiting on a plan limit, and until when (null when unknown). */
export type LimitWait = {
  cli: string
  model?: string
  until: number | null
  since: number
}

/**
 * A chat of the board's whose turn a plan limit stopped while it worked on a
 * task, as the chat's own summary said it. The board tells the chat to carry
 * on once the limit resets, at most once for each stop.
 */
export type LimitStop = {
  agentId: string
  cli: string
  model?: string
  /** When the limit stopped the chat's turn. It names the stop, so the same stop is never resumed twice. */
  hitAt: number
  /** When the limit lifts (epoch ms), as the chat's notice said it, or null when nothing said. */
  resetsAt: number | null
  /** A later reset to wait for, when another window still held the chat back at the first one. */
  heldUntil?: number
  /** The command id of the message to carry on, while it is on its way and BuildDog has not answered yet. */
  sending?: string
  /** True while the limit has reset and the resume waits for a free place among the number of agents at once. */
  waitsForAgent?: true
  /** When the message to carry on went, and when BuildDog answered it, which is when the chat's turn ended. */
  sentAt?: number
  answeredAt?: number
  /**
   * True for a stop that came within three minutes of the board's own message
   * to carry on, which means that the limit had not really lifted. A later
   * stop is an ordinary one. Such a stop is resumed only once a reading of the
   * limits that is newer than the stop shows the limit lifted, so that a plan
   * that still refuses turns does not get a message every few minutes.
   */
  afterResume?: true
  /**
   * What became of the stop: the board told the chat to carry on, the chat
   * was stopped, it carried on without the board (the owner wrote to it, or
   * BuildDog resumed it), or the message to carry on could not be sent.
   * Absent while the board waits for the reset.
   */
  outcome?: 'resumed' | 'stopped' | 'carried_on' | 'failed'
}

/** The engine's record of a chat it started for a task that is still in Ready. */
export type Launch = {
  at: number
  commandId: string
  /** Why the chat could not be started; the task is not tried again until it moves. */
  failed?: string
}

export type Task = {
  id: string
  /** The folder of the project that the task belongs to: its main checkout. */
  project: string
  title: string
  body: string
  featureId?: string
  lane: Lane
  order: number
  links: Link[]
  log: Note[]
  /** How many of the oldest notes were dropped to keep the task small. */
  logDropped?: number
  holder?: Holder
  start?: StartRule
  cli?: string
  model?: string
  review?: string
  limitWait?: LimitWait
  limitStop?: LimitStop
  launch?: Launch
  /**
   * The pull requests whose merge has moved this task to Done. A merge moves
   * a task only once, so a task that the owner moved out of Done afterwards
   * stays where the owner put it.
   */
  merged?: string[]
  /**
   * Chats that the extension started for this task and that the owner took
   * the task away from. The launcher stops each one, and counts its place
   * until the stop is confirmed.
   */
  stopping?: ChatRef[]
  archived: boolean
  createdAt: number
  updatedAt: number
  /** When the task entered the lane it is in. Tasks saved before this field have none. */
  laneSince?: number
  /** The token of the owner's add that made the task, until the task next changes. */
  addToken?: string
}

export type Feature = {
  id: string
  /** The project that the feature belongs to. Two projects may each have a feature of the same name. */
  project: string
  name: string
  body: string
  archived: boolean
  createdAt: number
  updatedAt: number
}

/** One task as the index keeps it: enough for a list, never the body or the log. */
export type TaskRow = {
  id: string
  project: string
  title: string
  lane: Lane
  order: number
  featureId?: string
  archived: boolean
  holder?: { workspaceId: string; agentId: string; cliId?: string; model?: string; ownChat: boolean }
  start?: StartRule
  cli?: string
  model?: string
  review?: string
  limitWait?: LimitWait
  limitStop?: LimitStop
  launch?: Launch
  stopping?: ChatRef[]
  pullRequests: string[]
  /** The latest written note, on one line and cut to `LIMITS.rowNote` characters. */
  note?: string
  /** True when the task links a mock-up. */
  mockup?: true
  /** The pull requests whose merge BuildDog reported, as `pullRequests` spells them. */
  merged?: string[]
  laneSince?: number
  addToken?: string
  updatedAt: number
}

export type FeatureRow = { id: string; project: string; name: string; archived: boolean }

export type BoardIndex = {
  version: 1
  nextTask: number
  nextFeature: number
  rows: TaskRow[]
  features: FeatureRow[]
  /** For each project, a workspace of it that the board's chats for that project can be started from. */
  homes?: Record<string, string>
}

export type BoardSettings = {
  /** Start a chat for each task that enters Ready. */
  pickUpReady: boolean
  /** How many chats the board runs at once. */
  maxAgents: number
  /** The CLI and model a task without its own uses; absent leaves the choice to BuildDog. */
  cli?: string
  model?: string
}

export const DEFAULT_SETTINGS: BoardSettings = { pickUpReady: false, maxAgents: 3 }
export const MAX_AGENTS_LIMIT = 16

export const LIMITS = {
  title: 200,
  body: 100_000,
  note: 4_000,
  review: 200,
  url: 2_000,
  linkTitle: 200,
  featureName: 80,
  links: 20,
  pullRequests: 10,
  pullRequestUrl: 300,
  /** The most recent notes a task keeps; older ones are dropped and counted. */
  notes: 200,
  /** The characters of the latest note that the index keeps for a card. */
  rowNote: 160,
  /** The bytes of JSON a task may take, under BuildDog's cap of 1 MB for one value. */
  taskBytes: 900_000,
} as const


export function emptyIndex(): BoardIndex {
  return { version: 1, nextTask: 1, nextFeature: 1, rows: [], features: [] }
}

export const taskKey = (id: string): string => `task.${id}`
export const featureKey = (id: string): string => `feature.${id}`
export const INDEX_KEY = 'index'
/** The rows of archived tasks, kept apart so that the main index stays small. */
export const ARCHIVE_KEY = 'archived'
export const SETTINGS_KEY = 'settings'

/**
 * Reads what an agent or a person typed as a task id: `t12`, `T12`, `12` or
 * the number 12 all name task `t12`. Null for anything else.
 */
export function normaliseTaskId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return `t${value}`
  if (typeof value !== 'string') return null
  const match = /^\s*#?t?(\d{1,9})\s*$/i.exec(value)
  if (!match) return null
  const number = Number(match[1])
  return number > 0 ? `t${number}` : null
}

export function rowOf(task: Task): TaskRow {
  const row: TaskRow = {
    id: task.id,
    project: task.project,
    title: task.title,
    lane: task.lane,
    order: task.order,
    archived: task.archived,
    pullRequests: task.links.filter((link) => link.kind === 'pull_request').map((link) => normaliseUrl(link.url)),
    updatedAt: task.updatedAt,
  }
  if (task.featureId) row.featureId = task.featureId
  if (task.holder) {
    row.holder = {
      workspaceId: task.holder.workspaceId,
      agentId: task.holder.agentId,
      ownChat: task.holder.ownChat,
      ...(task.holder.cliId ? { cliId: task.holder.cliId } : {}),
      ...(task.holder.model ? { model: task.holder.model } : {}),
    }
  }
  if (task.start) row.start = task.start
  if (task.cli) row.cli = task.cli
  if (task.model) row.model = task.model
  if (task.review) row.review = task.review
  if (task.limitWait) row.limitWait = task.limitWait
  if (task.limitStop) row.limitStop = task.limitStop
  if (task.launch) row.launch = task.launch
  if (task.stopping?.length) row.stopping = task.stopping
  const latest = task.log.findLast((entry) => entry.written)
  if (latest) row.note = oneLine(latest.text, LIMITS.rowNote)
  if (task.links.some((link) => link.kind === 'mockup')) row.mockup = true
  if (task.merged?.length) row.merged = task.merged
  if (task.laneSince !== undefined) row.laneSince = task.laneSince
  if (task.addToken) row.addToken = task.addToken
  return row
}

/**
 * Text on one line, for a card or a row: runs of white space become one
 * space, and control characters and lone halves of a surrogate pair are
 * dropped, because JSON writes each of them six characters long. So are the bidi embeddings, overrides and isolates, the
 * zero-width space, the word joiner and the byte order mark, which let a
 * writer reverse or hide text. The zero-width joiner and non-joiner stay,
 * because Persian, Indic scripts and joined emoji need them. Text longer than `max`
 * UTF-16 units, which is how BuildDog's catalogue counts, is cut on a whole
 * code point and ends with an ellipsis, so a surrogate pair is never split.
 */
export function oneLine(text: string, max: number): string {
  // The byte order mark counts as white space to \s, so the hidden characters go first.
  const flat = text
    .replace(/[\u202A-\u202E\u2066-\u2069\u200B\u2060\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\p{Cc}|\p{Cs}/gu, '')
    .trim()
  if (flat.length <= max) return flat
  let cut = ''
  for (const point of flat) {
    if (cut.length + point.length > max - 1) break
    cut += point
  }
  return `${cut.trimEnd()}…`
}

/**
 * A short mark of a text: its length and a 53-bit hash of it. The drawer
 * sends the mark of the body that an edit started from, which stays small
 * however long the body is, and the worker compares it with the body that it
 * holds. It is not a secret, only a way to see that the text changed.
 */
export function textMark(text: string): string {
  let h1 = 0xdeadbeef ^ text.length
  let h2 = 0x41c6ce57 ^ text.length
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${text.length}-${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`
}

/** A pull request's address in one spelling, so a merge finds the task that linked it. */
export function normaliseUrl(url: string): string {
  const trimmed = url.trim()
  try {
    const parsed = new URL(trimmed)
    parsed.hash = ''
    parsed.search = ''
    const path = parsed.pathname.replace(/\/+$/, '').replace(/\/(files|commits|checks)$/, '')
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`
  } catch {
    return trimmed
  }
}

/** The order that puts a task at `index` among `others` (sorted, without the task itself). */
export function orderAt(others: readonly number[], index: number): number {
  const at = Math.max(0, Math.min(index, others.length))
  const before = at > 0 ? others[at - 1] : undefined
  const after = at < others.length ? others[at] : undefined
  if (before === undefined && after === undefined) return 1024
  if (before === undefined) return (after as number) - 1024
  if (after === undefined) return before + 1024
  return (before + after) / 2
}

/** Whether a lane's orders have grown so close that a midpoint would no longer separate them. */
export function ordersTooClose(orders: readonly number[]): boolean {
  for (let i = 1; i < orders.length; i += 1) {
    if (orders[i] - orders[i - 1] < 1e-6) return true
  }
  return false
}

/**
 * Who wrote a note, in words. An agent's entry always reads as an agent's,
 * whatever name its chat has, so that no chat can pass for the owner or for
 * Sprint Engine.
 */
export function describeWho(who: Who): string {
  if (who.kind === 'owner') return 'the owner'
  if (who.kind === 'engine') return 'Sprint Engine'
  if (who.unverified) return 'a caller that BuildDog could not verify'
  const kind = who.cliId ? `a ${who.cliId.replace(/[^\w.-]/g, '')} agent` : 'an agent'
  const name = who.name?.replace(/[\s`]+/g, ' ').trim().slice(0, 60)
  return name ? `${kind}, in the chat named “${name}”` : kind
}
