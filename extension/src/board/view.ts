// What the board draws, worked out from the worker's board and the moves and
// adds that the panel has sent but the worker has not confirmed yet. Nothing
// here touches BuildDog or the components runtime, so the tests call it
// directly.

import type { IconName } from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { LANES, type Lane, oneLine, type TaskRow } from '../model'

/** How each lane looks: its lifecycle glyph, and what it says when it is empty. */
export const LANE_LOOK: Record<Lane, { icon: IconName; emptyText: string }> = {
  triage: { icon: 'lifecycle-idea', emptyText: 'Nothing is waiting to be sorted.' },
  ready: { icon: 'lifecycle-ready', emptyText: 'Nothing is ready to start.' },
  in_progress: { icon: 'lifecycle-in-progress', emptyText: 'No agent is working.' },
  in_review: { icon: 'lifecycle-needs-input', emptyText: 'Nothing is waiting on you.' },
  done: { icon: 'lifecycle-done', emptyText: 'Nothing is finished yet.' },
}

// --- How many cards a lane draws ---------------------------------------------
//
// BuildDog refuses a render of more than 5,000 nodes or 512 KiB, and then
// keeps the panel's last good render without a word. The board and the task's
// drawer are one render. A card with all of its marks, a long title, a long
// note and its context menu costs about 16 nodes and 1.6 KiB, and the largest
// drawer about 110 KiB, so the board draws about two hundred cards: the newest
// ones in Done, and the first ones in every other lane, with the lane's real
// count and a sentence in its foot for the rest.

/** The cards that Done draws: the tasks that entered it last. */
export const DONE_SHOWN = 20
/** The cards that every other lane draws, in the owner's order. */
export const LANE_SHOWN = 50

/**
 * What a lane draws of its tasks, and how many it leaves out. A lane that is
 * cut still draws the cards that `kept` names, such as the tasks this panel
 * just added, which go to the end of Triage: it draws that many fewer of the
 * others, in the owner's order, so the cap holds.
 */
export function cardsToDraw(lane: Lane, rows: readonly TaskRow[], kept: (row: TaskRow) => boolean = () => false): { rows: TaskRow[]; hidden: number } {
  if (lane === 'done') {
    const newest = [...rows].sort((a, b) => (b.laneSince ?? 0) - (a.laneSince ?? 0))
    return { rows: newest.slice(0, DONE_SHOWN), hidden: Math.max(0, rows.length - DONE_SHOWN) }
  }
  if (rows.length <= LANE_SHOWN) return { rows: [...rows], hidden: 0 }
  const keep = new Set(rows.filter(kept).slice(0, LANE_SHOWN))
  let room = LANE_SHOWN - keep.size
  const drawn = rows.filter((row) => {
    if (keep.has(row)) return true
    if (room <= 0) return false
    room -= 1
    return true
  })
  return { rows: drawn, hidden: rows.length - drawn.length }
}

/** The sentence in a lane's foot for the tasks that it does not draw. */
export function hiddenWords(lane: Lane, hidden: number): string {
  const one = hidden === 1
  const which = lane === 'done' ? 'older' : 'more'
  return `${hidden} ${which} ${one ? 'task is' : 'tasks are'} not shown.`
}

/** A move that the panel sent to the worker, with the place it asked for among all of the lane's tasks. */
export type PendingMove = {
  seq: number
  id: string
  lane: Lane
  /** The place among all of the lane's tasks; none for Done, which is drawn newest first. */
  index?: number
  /** When the person made the move: a card moved into Done is drawn as its newest. */
  at: number
  /** The lane that the person saw the task in, when the move only makes sense from there, as Done does from review. */
  from?: Lane
  /** How many board reads had started when the worker answered; a later read shows the move. */
  settledAt?: number
}

/** A task that the quick-add field sent to the worker, drawn until the worker's board has it. */
export type PendingAdd = {
  /** The card's id until the worker gives the task one. It can never look like a task id. */
  id: string
  /** Names the add in `task.add`; the saved task's row carries it until the task next changes. */
  token: string
  title: string
  featureId?: string
  /** The id that the worker gave the task, once it answered. */
  taskId?: string
  settledAt?: number
}

/** Whether the worker's board already holds the task that an add made: by its token, or by the id that the worker answered. */
export function addIsIn(view: BoardView, add: PendingAdd): boolean {
  return view.lanes.some((lane) => lane.tasks.some((row) => row.addToken === add.token || (add.taskId !== undefined && row.id === add.taskId)))
}

export type Lanes = Record<Lane, TaskRow[]>

const isLane = (value: string): value is Lane => (LANES as readonly string[]).includes(value)

/** The lanes as the board draws them: the worker's board, the adds still on their way, then each pending move in order. */
export function drawnLanes(view: BoardView, moves: readonly PendingMove[], adds: readonly PendingAdd[]): Lanes {
  const lanes = Object.fromEntries(LANES.map((lane) => [lane, [] as TaskRow[]])) as Lanes
  for (const { lane, tasks } of view.lanes) if (isLane(lane)) lanes[lane] = [...tasks]
  for (const add of adds) {
    // The worker pushes board.changed before it answers the add, so a read
    // can hold the saved task while the add is still pending.
    if (addIsIn(view, add)) continue
    lanes.triage.push({
      id: add.id,
      title: add.title,
      lane: 'triage',
      order: Number.MAX_SAFE_INTEGER,
      archived: false,
      pullRequests: [],
      updatedAt: 0,
      ...(add.featureId ? { featureId: add.featureId } : {}),
    })
  }
  for (const move of moves) applyMove(lanes, move)
  return lanes
}

/** Takes the card out of whichever lane holds it, found by its id, and puts it at its place in the lane it moved to. */
function applyMove(lanes: Lanes, move: PendingMove): void {
  let row: TaskRow | undefined
  for (const each of LANES) {
    const at = lanes[each].findIndex((known) => known.id === move.id)
    if (at !== -1) [row] = lanes[each].splice(at, 1)
  }
  if (!row) return
  const target = lanes[move.lane]
  const moved = row.lane === move.lane ? row : { ...row, lane: move.lane, laneSince: move.at }
  const index = move.index ?? target.length
  target.splice(Math.max(0, Math.min(index, target.length)), 0, moved)
}

/**
 * The place among all of a lane's tasks for a card that the person dropped at
 * `index` among the cards they could see. A lane shows only the chosen
 * feature's cards, and only so many of them, so the card lands before the
 * card it was dropped above, or after the last one it was dropped below.
 * Null for a card the lanes do not hold.
 */
export function placeAmongAll(lanes: Lanes, id: string, lane: Lane, index: number, shown: (row: TaskRow) => boolean): number | null {
  if (!LANES.some((each) => lanes[each].some((row) => row.id === id))) return null
  const others = lanes[lane].filter((row) => row.id !== id)
  const visible = others.filter(shown)
  const anchor = visible[index]
  if (anchor) return others.indexOf(anchor)
  const last = visible.at(-1)
  return last ? others.indexOf(last) + 1 : others.length
}

// --- How many archived tasks the drawer lists ----------------------------------
//
// The archive can hold as many tasks as the board's index, and its list is
// drawn in the drawer over the board, in place of a task's detail. A row
// with its context menu costs about five nodes and 700 bytes, so the list
// draws the most recently changed ones, with a sentence for the rest.

/** The archived tasks that the drawer lists. */
export const ARCHIVED_SHOWN = 100

/** The sentence under the archive's list for the tasks that it does not draw. */
export function hiddenArchivedWords(hidden: number): string {
  return `${hidden} older archived ${hidden === 1 ? 'task is' : 'tasks are'} not shown.`
}

// --- How many features the list draws ----------------------------------------
//
// A feature's row costs about three nodes and, with the longest name in
// characters that JSON doubles, about 500 bytes. The board can hold any
// number of features, so the list beside it draws only so many, with a
// sentence under it for the rest, and a row's name is cut short. The full
// name stays in the feature.

/** The features that the list draws after Everything, in the order they were added. */
export const FEATURES_SHOWN = 40
/** The characters of a feature's name that its row draws. */
export const FEATURE_NAME_MAX = 60

/**
 * What the feature list draws of the features, and how many it leaves out.
 * The feature that the board shows is always drawn, in the last place when it
 * would fall past the cap, so that the person can see what the board shows.
 */
export function featuresToDraw<T extends { id: string }>(features: readonly T[], shown: string | null): { features: T[]; hidden: number } {
  if (features.length <= FEATURES_SHOWN) return { features: [...features], hidden: 0 }
  let drawn = features.slice(0, FEATURES_SHOWN)
  const current = shown === null ? undefined : features.find((feature) => feature.id === shown)
  if (current && !drawn.includes(current)) drawn = [...features.slice(0, FEATURES_SHOWN - 1), current]
  return { features: drawn, hidden: features.length - drawn.length }
}

/** The sentence under the feature list for the features that it does not draw. */
export function hiddenFeatureWords(hidden: number): string {
  return `${hidden} more ${hidden === 1 ? 'feature is' : 'features are'} not shown.`
}

/** A feature's name as its row draws it: on one line, cleared of control characters and cut short. */
export const featureRowName = (name: string, id: string): string => oneLine(name, FEATURE_NAME_MAX) || id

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
  settings: BoardView['settings']
  working: ReadonlySet<string>
  featureNames: ReadonlyMap<string, string>
  /** True while the board shows every feature, so that a Triage card names its own. */
  everyFeature: boolean
  now: number
  locale: string
}

// What a card may carry. BuildDog refuses a render over 512 KiB, and the
// board draws a few hundred cards, so every piece of text that reaches a card
// is cut to a short length when the card is drawn. A card clamps its title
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
function agentOf(row: TaskRow, settings: BoardView['settings']): { cli: string; model?: string } | null {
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
