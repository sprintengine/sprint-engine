// The board as its panel holds it: the shared model that every viewer of the
// board sees, the counts that each viewer's lanes show, and one task's detail
// as a viewer's drawer shows it. Nothing here touches BuildDog, so the tests
// call it directly.
//
// The board holds the tasks of every project on the server, and each viewer
// chooses what it shows: every project, one project, or one feature of a
// project. That choice is the viewer's filter, a key such as `*`, `p:<project>`
// or `f:<feature>`. A card names the filters that it is drawn for (`in`), and
// each viewer draws the cards whose `in` holds its own filter.
//
// The shared model may hold 448 KiB, and a viewer's drawing 5,000 nodes. A
// lane therefore draws the first 50 tasks of a filter in the owner's order,
// and Done draws the 20 that entered it last. Each lane states its real count
// for the viewer's filter, so a lane that is cut says how many it holds. The
// model holds the cards of every filter that a viewer uses, and no others: a
// card that two filters draw is held once.

import { createHash } from 'node:crypto'

import { ARCHIVED_SHOWN, cardTitle, DONE_SHOWN, footerOf, hiddenArchivedWords, LANE_SHOWN, type Progress, progressOf, supportingLine } from './cards'
import { bodyToDraw, hiddenLinkWords, hiddenNoteWords, linksOf, notesOf, REVIEW_MAX } from './detail'
import {
  type BoardSettings,
  type FeatureRow,
  LANES,
  type Lane,
  oneLine,
  type TaskRow,
  textMark,
} from './model'
import type { TaskDetail } from './owner'

/** The filter that shows every project. */
export const EVERY = '*'

/** A short key for a project, which the model and the views carry instead of its folder. */
export function projectKey(project: string): string {
  return createHash('sha256').update(project).digest('hex').slice(0, 12)
}

export const projectFilter = (project: string): string => `p:${projectKey(project)}`
export const featureFilter = (featureId: string): string => `f:${featureId}`

/** The name of a project's folder, which the board shows for it. */
export function folderName(project: string): string {
  return project.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || project
}

/** One card, as the shared model holds it. Every optional mark has a flag, so a hidden mark needs no value. */
export type CardModel = {
  id: string
  /** False for the last card of a cut lane, which only says how many tasks it hides. */
  task: boolean
  title: string
  line?: string
  /** The filters that draw this card. */
  in: string[]
  hasAgent: boolean
  agent?: { cli: string; model?: string }
  working: boolean
  hasPullRequest: boolean
  pullRequest?: { icon: string; label: string }
  hasText: boolean
  text?: string
  /** The project's name, which a card shows while every project is shown. */
  project?: string
  mockup: boolean
  hasSince: boolean
  since?: number
  sinceFormat?: 'duration' | 'short'
}

export type FilterRow = {
  /** The filter that pressing the row chooses. */
  key: string
  /** The project's key, which a feature's row carries too, so that it shows under its project. */
  project: string
  name: string
  words: string
  done: number
  inReview: number
  inProgress: number
  remaining: number
}

/** A row of the filter: a project, or one of its features, which shows only while its project is chosen. */
export type FilterListRow = FilterRow & { feature: boolean }

export type BoardModel = {
  lanes: Record<Lane, CardModel[]>
  /** Every project's tasks together first, then each project by name, followed by its features. */
  filters: FilterListRow[]
  /** The board's agent and its pick-up switch are in each viewer's view, so that a refused change can be set back. */
  settings: {
    hasCli: boolean
    pickUpLabel: string
  }
}

/** What the model is built from: the board's rows, as the engine keeps them, and what the worker knows besides. */
export type BoardState = {
  rows: TaskRow[]
  features: FeatureRow[]
  /** Every project that the board knows, with or without tasks. */
  projects: string[]
  settings: BoardSettings
  working: ReadonlySet<string>
  now: number
}

export const NO_BOARD_AGENT = 'Choose the board’s agent so that agents can pick up tasks.'

const isLive = (row: TaskRow) => !row.archived

/** Whether a filter draws a row. */
export function filterHolds(filter: string, row: TaskRow): boolean {
  if (filter === EVERY) return true
  if (filter.startsWith('p:')) return projectKey(row.project) === filter.slice(2)
  if (filter.startsWith('f:')) return row.featureId === filter.slice(2)
  return false
}

/** A lane's rows in the order that it draws them: the owner's order, and Done's newest first. */
function laneRows(rows: readonly TaskRow[], lane: Lane): TaskRow[] {
  const own = rows.filter((row) => row.lane === lane && isLive(row))
  if (lane === 'done') return own.sort((a, b) => (b.laneSince ?? b.updatedAt) - (a.laneSince ?? a.updatedAt))
  return own.sort((a, b) => a.order - b.order)
}

/** How many tasks each lane holds for a filter: the counts that a viewer's lanes show. */
export function countsFor(rows: readonly TaskRow[], filter: string): Record<Lane, number> {
  const counts = { triage: 0, ready: 0, in_progress: 0, in_review: 0, done: 0 }
  for (const row of rows) if (isLive(row) && filterHolds(filter, row)) counts[row.lane] += 1
  return counts
}

function wordsOf(progress: Progress): string {
  return progress.total === 0 ? 'No tasks yet' : `${progress.done} of ${progress.total} done`
}

function filterRow(key: string, project: string, name: string, rows: readonly TaskRow[]): FilterRow {
  const progress = progressOf(rows)
  return {
    key,
    project,
    name,
    words: wordsOf(progress),
    done: progress.done,
    inReview: progress.inReview,
    inProgress: progress.inProgress,
    remaining: progress.remaining,
  }
}

/** Each project's name on the board: its folder's name, and its parent's too when two folders share a name. */
export function projectNames(state: Pick<BoardState, 'rows' | 'projects'>): Map<string, string> {
  const all = [...new Set([...state.projects, ...state.rows.map((row) => row.project)])]
  const counts = new Map<string, number>()
  for (const project of all) counts.set(folderName(project), (counts.get(folderName(project)) ?? 0) + 1)
  return new Map(
    all.map((project) => {
      const name = folderName(project)
      if ((counts.get(name) ?? 0) < 2) return [project, oneLine(name, 80)]
      return [project, oneLine(`${name} (${folderName(project.slice(0, project.length - name.length))})`, 80)]
    }),
  )
}

/** The projects as the filter lists them, by name, each followed by its features. */
export function filterRows(state: Pick<BoardState, 'rows' | 'features' | 'projects'>): FilterListRow[] {
  const live = state.rows.filter(isLive)
  return [...projectNames(state)]
    .map(([project, name]) => ({ project, name }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(({ project, name }) => {
      const own = live.filter((row) => row.project === project)
      const key = projectKey(project)
      const features = state.features
        .filter((feature) => feature.project === project && !feature.archived)
        .map((feature) => ({
          ...filterRow(featureFilter(feature.id), key, oneLine(feature.name, 60) || feature.id, own.filter((row) => row.featureId === feature.id)),
          feature: true,
        }))
      return [{ ...filterRow(`p:${key}`, key, name, own), feature: false }, ...features]
    })
}

/** The key of the project that a filter shows, or of a feature's project; empty for every project or one that is gone. */
export function projectOfFilter(filter: string, state: Pick<BoardState, 'rows' | 'features' | 'projects'>): string | null {
  if (filter.startsWith('p:')) {
    const key = filter.slice(2)
    return [...state.projects, ...state.rows.map((row) => row.project)].find((project) => projectKey(project) === key) ?? null
  }
  if (filter.startsWith('f:')) return state.features.find((feature) => feature.id === filter.slice(2))?.project ?? null
  return null
}

function cardOf(row: TaskRow, filters: string[], state: BoardState, featureNames: ReadonlyMap<string, string>, projectName: string | undefined, locale: string): CardModel {
  const card: CardModel = {
    id: row.id,
    task: true,
    title: cardTitle(row),
    in: filters,
    hasAgent: false,
    working: false,
    hasPullRequest: false,
    hasText: false,
    mockup: false,
    hasSince: false,
  }
  const line = supportingLine(row)
  if (line) card.line = line
  if (filters.includes(EVERY)) card.project = projectName ?? folderName(row.project)
  const parts = footerOf(row, {
    settings: state.settings,
    working: state.working,
    featureNames,
    // A Triage card names its feature while the viewer sees more than one feature.
    everyFeature: !filters.every((filter) => filter.startsWith('f:')),
    now: state.now,
    locale,
  })
  for (const part of parts) {
    if (part.kind === 'agent') {
      card.hasAgent = true
      card.agent = { cli: part.cli, ...(part.model ? { model: part.model } : {}) }
    } else if (part.kind === 'working') card.working = true
    else if (part.kind === 'pull-request') {
      card.hasPullRequest = true
      card.pullRequest = { icon: part.merged ? 'pull-request-merged' : 'pull-request', label: part.label }
    } else if (part.kind === 'text' && !card.hasText) {
      card.hasText = true
      card.text = part.text
    } else if (part.kind === 'mockup') card.mockup = true
    else if (part.kind === 'since') {
      card.hasSince = true
      card.since = part.at
      card.sinceFormat = part.format
    }
  }
  return card
}

/** For each filter, the tasks that one of its viewers has just added or moved, or has open in its drawer. */
export type Keep = ReadonlyMap<string, ReadonlySet<string>>

/**
 * The first `cap` of a filter's tasks in a lane, with the tasks that its
 * viewers keep among them in place of the last of the others. A task that a
 * viewer has just added to a full lane is drawn rather than cut, and the lane
 * still holds no more than its cap.
 */
function drawnWithin(rows: readonly TaskRow[], cap: number, kept: ReadonlySet<string> | undefined): TaskRow[] {
  if (rows.length <= cap || !kept || kept.size === 0) return rows.slice(0, cap)
  const mine = rows.filter((row) => kept.has(row.id)).slice(0, cap)
  const chosen = new Set([...rows.filter((row) => !kept.has(row.id)).slice(0, cap - mine.length), ...mine])
  return rows.filter((row) => chosen.has(row)).slice(0, cap)
}

/** The sentence for the tasks that a cut lane hides from one filter. */
export function hiddenWords(hidden: number): string {
  return `${hidden} more ${hidden === 1 ? 'task is' : 'tasks are'} not shown.`
}

/**
 * The last card of a lane that is cut for a filter, which says how many tasks
 * it hides. It stands in the lane's list because a Lane draws its cards from
 * one template, and holds nothing beside it, so there is no foot to put it in.
 * It cannot be moved, pressed to open or archived.
 */
function moreCard(id: string, hidden: number, filter: string): CardModel {
  return { id, task: false, title: hiddenWords(hidden), in: [filter], hasAgent: false, working: false, hasPullRequest: false, hasText: false, mockup: false, hasSince: false }
}

/** How many cards each lane holds for one filter. Halved, the model fits a board whose cards are all long. */
export type Caps = { lane: number; done: number }
export const FULL_CAPS: Caps = { lane: LANE_SHOWN, done: DONE_SHOWN }

/**
 * The shared model: for each lane, the cards that any of `filters` draws,
 * each naming the filters that draw it. It holds only the filters that its
 * viewers use, so a room whose viewers all show one project keeps that
 * project's cards at full length. A viewer that chooses another filter is
 * sent the model again with that filter in it before its view changes.
 */
export function boardModel(state: BoardState, filters: Iterable<string>, caps: Caps = FULL_CAPS, locale = 'en', keep: Keep = new Map()): BoardModel {
  const wanted = [...new Set(filters)]
  const featureNames = new Map(state.features.map((feature) => [feature.id, feature.name]))
  const names = wanted.includes(EVERY) ? projectNames(state) : new Map<string, string>()
  const lanes = {} as Record<Lane, CardModel[]>
  for (const lane of LANES) {
    const rows = laneRows(state.rows, lane)
    const cap = lane === 'done' ? caps.done : caps.lane
    const drawnFor = new Map<string, string[]>()
    const more: CardModel[] = []
    for (const [i, filter] of wanted.entries()) {
      const held = rows.filter((each) => filterHolds(filter, each))
      for (const row of drawnWithin(held, cap, keep.get(filter))) drawnFor.set(row.id, [...(drawnFor.get(row.id) ?? []), filter])
      const hidden = held.length - Math.min(held.length, cap)
      if (hidden > 0) more.push(moreCard(`more:${lane}:${i}`, hidden, filter))
    }
    lanes[lane] = [
      ...rows
        .filter((row) => drawnFor.has(row.id))
        .map((row) => cardOf(row, drawnFor.get(row.id) ?? [], state, featureNames, names.get(row.project), locale)),
      ...more,
    ]
  }
  const live = state.rows.filter(isLive)
  const { cli, maxAgents } = state.settings
  return {
    lanes,
    filters: [{ ...filterRow(EVERY, '', 'Every project', live), feature: false }, ...filterRows(state)],
    settings: {
      hasCli: Boolean(cli),
      pickUpLabel: `Agents pick up ready tasks, ${maxAgents} at a time`,
    },
  }
}

/** The board's own CLI and model, as its picker shows them. */
export const boardAgent = (settings: BoardState['settings']): { cli?: string; model?: string } => ({
  ...(settings.cli ? { cli: settings.cli } : {}),
  ...(settings.cli && settings.model ? { model: settings.model } : {}),
})

/** Whether the board picks up Ready tasks: only with a default CLI to start them on. */
export const picksUp = (settings: BoardState['settings']): boolean => Boolean(settings.cli) && settings.pickUpReady

/** The size of a value as JSON, in bytes: a little more than the panel measures, so a model that fits here fits there. */
export const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

/** What the model may take, below the panel's 448 KiB, so that a change never meets the limit. */
export const MODEL_BUDGET = 400 * 1024

/**
 * The cards that one model may hold. A viewer draws at most 5,000 components,
 * and counts the cards that its filter hides, so the cards of every filter in
 * the model count. A card is ten components, and the rest of the panel, its
 * drawer at its fullest included, needs fewer than 1,500.
 */
export const MODEL_CARDS = 300

const cardCount = (model: BoardModel): number => LANES.reduce((total, lane) => total + model.lanes[lane].length, 0)

/**
 * The shared model, within its budget of bytes and of cards: the cards of each
 * lane are halved until it fits. Several filters with many tasks each, or long
 * titles and notes on very many cards, are what can fill it.
 */
export function fittedModel(state: BoardState, filters: Iterable<string>, keep: Keep = new Map(), locale = 'en'): BoardModel {
  const wanted = [...filters]
  let caps = FULL_CAPS
  let model = boardModel(state, wanted, caps, locale, keep)
  while ((sizeOf(model) > MODEL_BUDGET || cardCount(model) > MODEL_CARDS) && caps.lane > 1) {
    caps = { lane: Math.max(1, Math.floor(caps.lane / 2)), done: Math.max(1, Math.floor(caps.done / 2)) }
    model = boardModel(state, wanted, caps, locale, keep)
  }
  return model
}

// --- The archive, in a viewer's view ----------------------------------------

export type ArchivedRow = { id: string; title: string; project: string }

/** What the archive's list may take in a viewer's view. */
export const ARCHIVE_BUDGET = 20 * 1024

/** What the archive says when the filter shows no archived task. */
function noneArchivedWords(filter: string): string {
  if (filter.startsWith('p:')) return 'No task of this project is archived.'
  if (filter.startsWith('f:')) return 'No task of this feature is archived.'
  return 'No task is archived.'
}

/** The archived tasks that a filter shows, the most recently changed first, cut to fit the view, and a sentence for the rest. */
export function archivedView(state: Pick<BoardState, 'rows'>, filter: string): { rows: ArchivedRow[]; more: string } {
  const all = state.rows.filter((row) => row.archived && filterHolds(filter, row)).sort((a, b) => b.updatedAt - a.updatedAt)
  let shown = Math.min(all.length, ARCHIVED_SHOWN)
  const rowsOf = (count: number) => all.slice(0, count).map((row) => ({ id: row.id, title: cardTitle(row), project: folderName(row.project) }))
  let rows = rowsOf(shown)
  while (shown > 1 && sizeOf(rows) > ARCHIVE_BUDGET) {
    shown = Math.floor(shown / 2)
    rows = rowsOf(shown)
  }
  const hidden = all.length - rows.length
  return { rows, more: hidden > 0 ? hiddenArchivedWords(hidden) : all.length === 0 ? noneArchivedWords(filter) : '' }
}

// --- A task's detail, in a viewer's view ----------------------------------------

/** The characters of the body that a viewer's drawer holds. */
export const VIEW_BODY_MAX = 12_000
/** What a task's detail may take in a view of 32 KiB, beside the rest of the view. An edit's draft comes out of it. */
export const DETAIL_BUDGET = 26 * 1024
/** What an edit's draft may take: a body longer than this is edited by an agent, not on the board. */
export const EDIT_BUDGET = 16 * 1024

export type StartChoice = 'none' | 'now' | 'at' | 'reset'

/** The three starts that a task can have, each said as a plain sentence. */
export const START_WORDS: Record<Exclude<StartChoice, 'none'>, string> = {
  now: 'Start it as soon as an agent is free',
  at: 'Start it at a set time',
  reset: 'Start it when its plan limit resets',
}

/**
 * A task without a start of its own, as a plain sentence that is true for the
 * lane that it is in and for the board's switch: a task in Triage never
 * starts by itself, and one in Ready starts only when the board picks up tasks.
 */
export function noStartWords(lane: Lane, pickUpReady: boolean): string {
  if (lane === 'triage') return 'Leave it in Triage'
  return pickUpReady ? 'Start it when the board picks it up' : 'Wait until the board picks up tasks'
}

export type DetailView = {
  id: string
  title: string
  /** The name of the task's project. */
  project: string
  /** How many entries the task's log has had, which a note's press carries. */
  logSize: number
  archived: boolean
  live: boolean
  inReview: boolean
  hasReview: boolean
  review: string
  hasBody: boolean
  body: string
  bodyCut: boolean
  links: Array<{
    key: string
    text: string
    isHref: boolean
    href?: string
    isChat: boolean
    chat?: string
    isText: boolean
    isAgent: boolean
    agent?: { cli: string; model?: string }
    icon: string
    label: string
  }>
  hasHiddenLinks: boolean
  hiddenLinks: string
  notes: Array<{ key: string; at: number; isAgent: boolean; cli?: string; who: string; text: string }>
  hasHiddenNotes: boolean
  hiddenNotes: string
  showStart: boolean
  hasOwnAgent: boolean
  agent: { cli?: string; model?: string }
  start: StartChoice
  startOptions: Array<{ value: string; label: string; disabled?: boolean }>
  startAt?: number
  startMin: number
}

/** A task's detail as a viewer's drawer holds it, cut to fit the view: the body first, then the oldest notes shown. */
export function detailView(
  detail: TaskDetail,
  state: Pick<BoardState, 'settings' | 'now' | 'rows' | 'projects'>,
  limitClis: readonly string[],
  options: { withBody?: boolean; budget?: number } = {},
): DetailView {
  const budget = options.budget ?? DETAIL_BUDGET
  const { task } = detail
  const { settings, now } = state
  const live = !task.archived
  const own = task.cli ? { cli: task.cli, ...(task.model ? { model: task.model } : {}) } : null
  const board = settings.cli ? { cli: settings.cli, ...(settings.model ? { model: settings.model } : {}) } : null
  const shownAgent = own ?? board
  const rule = task.start
  const start: StartChoice = !rule ? 'none' : rule.kind === 'reset' ? 'reset' : rule.at <= now ? 'now' : 'at'
  const resetKnown = shownAgent !== null && limitClis.includes(shownAgent.cli)
  const { links, hidden: hiddenLinks } = linksOf(detail)
  const project = projectNames(state).get(task.project) ?? folderName(task.project)
  const make = (bodyMax: number, notesMax: number, linksMax: number): DetailView => {
    const shownLinks = links.slice(0, linksMax)
    const hiddenLinkCount = hiddenLinks + links.length - shownLinks.length
    const body = bodyToDraw(task.body.slice(0, bodyMax + 1))
    const cut = body.cut || task.body.length > bodyMax
    const { notes, hidden } = notesOf(task.log, task.logDropped)
    const shownNotes = notes.slice(0, notesMax)
    const hiddenNotes = hidden + notes.length - shownNotes.length
    const text = body.text.slice(0, bodyMax)
    return {
      id: task.id,
      title: oneLine(task.title, 200) || task.id,
      project,
      logSize: task.log.length + (task.logDropped ?? 0),
      archived: task.archived,
      live,
      inReview: live && task.lane === 'in_review',
      hasReview: live && task.lane === 'in_review' && Boolean(task.review),
      review: oneLine(task.review ?? '', REVIEW_MAX),
      hasBody: options.withBody !== false && text.trim().length > 0,
      body: options.withBody === false ? '' : text,
      bodyCut: options.withBody !== false && cut,
      links: shownLinks.map((part) => ({
        key: part.key,
        text: part.text,
        isHref: part.target.kind === 'href',
        ...(part.target.kind === 'href' ? { href: part.target.href } : {}),
        isChat: part.target.kind === 'chat',
        ...(part.target.kind === 'chat' ? { chat: part.target.chat.agentId } : {}),
        isText: part.target.kind === 'none',
        isAgent: part.mark.kind === 'agent',
        ...(part.mark.kind === 'agent' ? { agent: { cli: part.mark.cli, ...(part.mark.model ? { model: part.mark.model } : {}) } } : {}),
        icon: part.mark.kind === 'icon' ? part.mark.name : 'chat',
        label: part.mark.kind === 'icon' ? part.mark.label : 'Chat',
      })),
      hasHiddenLinks: hiddenLinkCount > 0,
      hiddenLinks: hiddenLinkCount > 0 ? hiddenLinkWords(hiddenLinkCount) : '',
      notes: shownNotes.map((note) => ({
        key: note.key,
        at: note.at,
        isAgent: note.who.kind === 'agent',
        ...(note.who.kind === 'agent' ? { cli: note.who.cli } : {}),
        who: note.who.kind === 'words' ? note.who.text : 'An agent',
        text: note.text,
      })),
      hasHiddenNotes: hiddenNotes > 0,
      hiddenNotes: hiddenNotes > 0 ? hiddenNoteWords(hiddenNotes) : '',
      showStart: live && (task.lane === 'triage' || task.lane === 'ready'),
      hasOwnAgent: own !== null,
      agent: shownAgent ?? {},
      start,
      startOptions: [
        { value: 'none', label: noStartWords(task.lane, settings.pickUpReady) },
        ...(['now', 'at', 'reset'] as const).map((choice) => ({
          value: choice,
          label: START_WORDS[choice],
          ...(choice === 'reset' && !resetKnown ? { disabled: true } : {}),
        })),
      ],
      ...(rule?.kind === 'at' && rule.at > now ? { startAt: rule.at } : {}),
      startMin: Math.ceil(now / 60_000) * 60_000,
    }
  }
  // A long task gives up the end of its body first, then its older notes, then
  // its last links, until it fits. The last step holds only what is short.
  let view = make(VIEW_BODY_MAX, 30, 10)
  for (const [bodyMax, notesMax, linksMax] of [
    [6_000, 30, 10],
    [6_000, 15, 10],
    [2_000, 10, 10],
    [1_000, 5, 5],
    [0, 3, 3],
    [0, 0, 0],
  ] as const) {
    if (sizeOf(view) <= budget) break
    view = make(bodyMax, notesMax, linksMax)
  }
  return view
}

/** What an edit starts from: the title and body to show, and what they were, to tell later whether they changed. */
export function editOf(detail: TaskDetail): { draft: { title: string; body: string }; titleWas: string; bodyMark: string } | null {
  const { task } = detail
  if (sizeOf({ title: task.title, body: task.body }) > EDIT_BUDGET) return null
  return { draft: { title: task.title, body: task.body }, titleWas: task.title, bodyMark: textMark(task.body) }
}
