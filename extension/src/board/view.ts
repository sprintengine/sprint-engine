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

/** A move that the panel sent to the worker, with the place it asked for among all of the lane's tasks. */
export type PendingMove = {
  seq: number
  id: string
  lane: Lane
  index: number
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
  for (const move of moves) applyMove(lanes, move.id, move.lane, move.index)
  return lanes
}

/** Takes the card out of whichever lane holds it, found by its id, and puts it at `index` in `lane`. */
function applyMove(lanes: Lanes, id: string, lane: Lane, index: number): void {
  let row: TaskRow | undefined
  for (const each of LANES) {
    const at = lanes[each].findIndex((known) => known.id === id)
    if (at !== -1) [row] = lanes[each].splice(at, 1)
  }
  if (!row) return
  const target = lanes[lane]
  target.splice(Math.max(0, Math.min(index, target.length)), 0, { ...row, lane })
}

/**
 * The place among all of a lane's tasks for a card that the person dropped at
 * `index` among the cards they could see. With a feature chosen the lane shows
 * only that feature's cards, so the card lands before the card it was dropped
 * above, or after the last one it was dropped below. Null for a card the lanes
 * do not hold.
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

/** The most that BuildDog's catalogue takes in a card's title or description, in UTF-16 units. */
export const CARD_TEXT_MAX = 1024

/**
 * The card's one supporting line: the review request in review, why it did
 * not start, or the latest note. Agents and the app wrote these, so each is
 * put on one line, cleared of control and format characters, and cut to what
 * the catalogue takes; the full text stays in the task's log.
 */
export function supportingLine(row: TaskRow): string | undefined {
  const text = row.lane === 'in_review' && row.review ? row.review : row.lane === 'ready' && row.launch?.failed ? row.launch.failed : row.note
  if (text === undefined) return undefined
  return oneLine(text, CARD_TEXT_MAX) || undefined
}

/** A card's title, on one line and cleared of control and format characters. */
export const cardTitle = (row: TaskRow): string => oneLine(row.title, CARD_TEXT_MAX) || row.id

/** The number of a pull request's address, such as 846 for `…/pull/846`. */
export function pullRequestNumber(url: string): number | null {
  const match = /\/pull\/(\d+)(?:$|[/?#])/.exec(url)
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

/** A moment in words: "today at 14:00", "tomorrow at 9:00", or "on 12 Dec at 9:00". */
export function momentWords(at: number, now: number, locale: string): string {
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(at)
  const day = (value: number) => {
    const date = new Date(value)
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
  }
  const days = day(at) - day(now)
  if (days === 0) return `today at ${time}`
  if (days === 1) return `tomorrow at ${time}`
  return `on ${new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(at)} at ${time}`
}

/** What the card says about when the task starts or why it waits, if anything. */
function waitingWords(row: TaskRow, context: CardContext): string | null {
  const when = (at: number) => momentWords(at, context.now, context.locale)
  if (row.limitWait) return row.limitWait.until ? `Waits for the limit to reset ${when(row.limitWait.until)}` : 'Waits for the limit to reset'
  if (row.lane !== 'ready' || row.holder) return null
  if (row.launch && !row.launch.failed) return 'Starting a chat'
  if (row.start?.kind === 'at') return `Starts ${when(row.start.at)}`
  if (row.start?.kind === 'reset') return `Waits for the limit to reset ${when(row.start.after)}`
  if (!row.launch && context.settings.pickUpReady) return 'Starts with the next free agent'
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
  if (agent) parts.push({ kind: 'agent', ...agent })
  if (context.working.has(row.id)) {
    parts.push({ kind: 'working', label: row.lane === 'ready' ? 'A chat is starting' : 'An agent is working on it now' })
  }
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
    if (name) parts.push({ kind: 'text', text: name })
  }
  if (row.mockup) parts.push({ kind: 'mockup', label: 'It links to a mock-up' })
  if (row.laneSince !== undefined) parts.push({ kind: 'since', at: row.laneSince, format: row.lane === 'done' ? 'short' : 'duration' })
  return parts
}
