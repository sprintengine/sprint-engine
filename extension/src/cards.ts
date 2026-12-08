// What a card on the board shows, worked out from a task's row. Nothing here
// touches BuildDog, so the tests call it directly.

import { type BoardSettings, type Lane, oneLine, type TaskRow } from './model'

/** How each lane looks: its lifecycle glyph, and what it says when it is empty. */
export const LANE_LOOK: Record<Lane, { icon: string; emptyText: string }> = {
  triage: { icon: 'lifecycle-idea', emptyText: 'Nothing is waiting to be sorted.' },
  ready: { icon: 'lifecycle-ready', emptyText: 'Nothing is ready to start.' },
  in_progress: { icon: 'lifecycle-in-progress', emptyText: 'No agent is working.' },
  in_review: { icon: 'lifecycle-needs-input', emptyText: 'Nothing is waiting on you.' },
  done: { icon: 'lifecycle-done', emptyText: 'Nothing is finished yet.' },
}

// --- How many cards a lane draws ---------------------------------------------
//
// A viewer draws at most 5,000 components, and the shared model may hold
// 448 KiB, so a lane draws its first cards and states its real count. The
// shared model holds the cards of each filter that a viewer uses, so board.ts
// halves these when several filters together would hold too many.

/** The cards that Done draws: the tasks that entered it last. */
export const DONE_SHOWN = 20
/** The cards that every other lane draws, in the owner's order. */
export const LANE_SHOWN = 50

/** The archived tasks that the archive's list draws, the most recently changed first. */
export const ARCHIVED_SHOWN = 100

/** The sentence under the archive's list for the tasks that it does not draw. */
export function hiddenArchivedWords(hidden: number): string {
  return `${hidden} older archived ${hidden === 1 ? 'task is' : 'tasks are'} not shown.`
}

/** What a feature's progress counts: done, in review, in progress, and the rest. */
export type Progress = { done: number; inReview: number; inProgress: number; remaining: number; total: number }

export function progressOf(rows: readonly TaskRow[]): Progress {
  const count = (lane: Lane) => rows.filter((row) => row.lane === lane).length
  const done = count('done')
  const inReview = count('in_review')
  const inProgress = count('in_progress')
  const remaining = count('triage') + count('ready')
  return { done, inReview, inProgress, remaining, total: done + inReview + inProgress + remaining }
}

// --- A card -----------------------------------------------------------------

/** What a card's footer holds, in order. The first `text` takes the room that is left. */
export type FooterPart =
  | { kind: 'agent'; cli: string; model?: string }
  | { kind: 'working'; label: string }
  | { kind: 'pull-request'; merged: boolean; label: string }
  | { kind: 'text'; text: string }
  | { kind: 'mockup'; label: string }
  | { kind: 'since'; at: number; format: 'duration' | 'short' }

export type CardContext = {
  settings: BoardSettings
  working: ReadonlySet<string>
  featureNames: ReadonlyMap<string, string>
  /** True while the board shows every feature, so that a Triage card names its own. */
  everyFeature: boolean
  now: number
  locale: string
}

// What a card may carry. The shared model holds a few hundred cards within
// 448 KiB, so every piece of text that reaches a card is cut to a short
// length. A card clamps its title
// and its description to two lines each, so little that could be read is
// lost, and the full text stays in the task.

/** A card's title and its supporting line, in UTF-16 units. */
export const CARD_LINE_MAX = 120
/** The CLI's and the model's names in the agent's mark. */
export const AGENT_NAME_MAX = 64

/**
 * The card's one supporting line: the review request in review, why it did
 * not start, or the latest note. Agents and the app wrote these, so each is
 * put on one line, cleared of control characters, and cut short.
 */
/** What a card of a chat whose resume after a plan limit waits for a free place says. */
export const WAITS_FOR_AGENT = 'Waits for a free agent'

export function supportingLine(row: TaskRow): string | undefined {
  const waits = row.lane === 'in_progress' && row.limitStop?.waitsForAgent && !row.limitStop.outcome && !row.limitStop.sending
  if (waits) return WAITS_FOR_AGENT
  const text = row.lane === 'in_review' && row.review ? row.review : row.lane === 'ready' && row.launch?.failed ? row.launch.failed : row.note
  if (text === undefined) return undefined
  return oneLine(text, CARD_LINE_MAX) || undefined
}

/** A card's title, on one line, cleared of control characters and cut short. */
export const cardTitle = (row: TaskRow): string => oneLine(row.title, CARD_LINE_MAX) || row.id

/** The number of a pull request's address, such as 846 for `…/pull/846`; null for none, or one too long to be real. */
export function pullRequestNumber(url: string): number | null {
  const match = /\/pull\/(\d{1,9})(?:$|[/?#])/.exec(url)
  return match ? Number(match[1]) : null
}

/** The CLI and model that work a task: the holder's, else the task's own, else the board's once the task is Ready or later. */
function agentOf(row: TaskRow, settings: BoardSettings): { cli: string; model?: string } | null {
  if (row.lane === 'done') return null
  if (row.holder?.cliId) return { cli: row.holder.cliId, ...(row.holder.model ? { model: row.holder.model } : {}) }
  if (row.cli) return { cli: row.cli, ...(row.model ? { model: row.model } : {}) }
  if (row.lane !== 'triage' && settings.cli) return { cli: settings.cli, ...(settings.model ? { model: settings.model } : {}) }
  return null
}

/**
 * A moment in words, time first, so that a footer cut short keeps the part
 * that matters: "9:00 today", "9:00 tomorrow" or "9:00 on 12 Dec".
 */
export function momentWords(at: number, now: number, locale: string): string {
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(at)
  const day = (value: number) => {
    const date = new Date(value)
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
  }
  const days = day(at) - day(now)
  if (days === 0) return `${time} today`
  if (days === 1) return `${time} tomorrow`
  return `${time} on ${new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(at)}`
}

/** What the card says about when the task starts or why it waits, if anything. */
function waitingWords(row: TaskRow, context: CardContext): string | null {
  // A footer is one line in a narrow lane: each sentence is short, and puts
  // the time first.
  const when = (at: number) => momentWords(at, context.now, context.locale)
  if (row.limitWait) return row.limitWait.until ? `Waits until ${when(row.limitWait.until)}` : 'Waits for its plan limit'
  if (row.lane !== 'ready' || row.holder) return null
  if (row.launch && !row.launch.failed) return 'Starting a chat'
  // A start whose moment has passed, a start "now" among them, waits for a place among the agents at once.
  if (row.start?.kind === 'at') return row.start.at <= context.now ? 'Waits for a free agent' : `Starts at ${when(row.start.at)}`
  if (row.start?.kind === 'reset') return `Waits until ${when(row.start.after)}`
  if (!row.launch && context.settings.pickUpReady) return 'Waits for a free agent'
  return null
}

/**
 * A card's footer: the agent that works the task, a working mark while one
 * of the board's chats works on it, its pull request, when it starts or why
 * it waits, a mark when it links a mock-up, and how long it has been in its
 * lane.
 */
export function footerOf(row: TaskRow, context: CardContext): FooterPart[] {
  const parts: FooterPart[] = []
  const agent = agentOf(row, context.settings)
  if (agent) {
    parts.push({
      kind: 'agent',
      cli: oneLine(agent.cli, AGENT_NAME_MAX),
      ...(agent.model ? { model: oneLine(agent.model, AGENT_NAME_MAX) } : {}),
    })
  }
  // A Ready task whose chat is starting says so in words, so it has no mark too.
  if (context.working.has(row.id) && row.lane !== 'ready') parts.push({ kind: 'working', label: 'An agent is working on it now' })
  const words = waitingWords(row, context)
  // Done is no proof of a merge, since the owner may put any task there: the
  // merged mark is for a pull request whose merge BuildDog reported. With
  // several, the merged one is shown, else the newest.
  const merges = row.pullRequests.filter((each) => row.merged?.includes(each))
  const url = merges.at(-1) ?? row.pullRequests.at(-1)
  if (url) {
    const number = pullRequestNumber(url)
    const merged = merges.includes(url)
    const name = number === null ? 'Pull request' : `Pull request #${number}`
    parts.push({ kind: 'pull-request', merged, label: merged ? `${name}, merged` : name })
    // With words to say, the number stays in the mark's tooltip.
    if (number !== null && !words) parts.push({ kind: 'text', text: `#${number}` })
  }
  if (words) parts.push({ kind: 'text', text: words })
  else if (!url && row.lane === 'triage' && context.everyFeature && row.featureId) {
    const name = context.featureNames.get(row.featureId)
    if (name) parts.push({ kind: 'text', text: oneLine(name, CARD_LINE_MAX) })
  }
  if (row.mockup) parts.push({ kind: 'mockup', label: 'It links to a mock-up' })
  if (row.laneSince !== undefined) parts.push({ kind: 'since', at: row.laneSince, format: row.lane === 'done' ? 'short' : 'duration' })
  return parts
}
