// What can happen to a board, and the rules for each change.
//
// There is one board for the server, with the tasks of every project on it.
// A new task takes the project of whoever adds it, and every other change
// names a task by its id, which is unique on the board.
//
// Every change runs under the board's lock (see lock.ts): it reads the index
// and the task, decides, writes the task and then the index, and only then
// lets the next change to that board start. That is what makes sprint_take
// atomic: two agents can call it at the same moment, but the second one reads
// the task only after the first one's holder is saved, and is refused.
//
// The engine itself never starts chats. It reports each change
// it made (`committed`), and the launcher reacts to them.

import { notFound, OpError } from './errors'
import { createKeyedLock, type KeyedLock } from './lock'
import {
  type BoardIndex,
  type BoardSettings,
  type Feature,
  type Holder,
  LANE_TITLES,
  type Lane,
  LIMITS,
  type Link,
  type LimitStop,
  type LinkKind,
  MAX_AGENTS_LIMIT,
  normaliseUrl,
  orderAt,
  ordersTooClose,
  rowOf,
  type StartRule,
  type Task,
  type TaskRow,
  textMark,
  type Who,
} from './model'
import { type BoardStore, createBoardStore } from './store'
import type { ModuleStorageService } from '@builddog/extension-sdk'

/**
 * The chat that called a tool, as the call's metadata names it. Only a call
 * that BuildDog verified carries an identity: its agent, CLI and name. Any
 * other caller is anonymous, and its workspace only picks the board.
 */
export type Caller = {
  verified: boolean
  workspaceId?: string
  agentId?: string
  cliId?: string
  name?: string
}

const UNVERIFIED_ADD =
  'BuildDog could not verify which chat made this call. Such a call can add a task to Triage with a title and a body, but without links or a feature.'

const UNVERIFIED =
  'BuildDog could not verify which chat made this call. Such a call can list and read the board and add a task to Triage, but nothing more.'

export type Actor = { kind: 'owner' } | { kind: 'engine' } | { kind: 'agent'; caller: Caller }

/** One task as a change left it, and as it was before (null for a new task). */
export type Commit = { before: Task | null; after: Task }

export type ListFilter = {
  /** Only the tasks of this project. */
  project?: string
  lane?: Lane
  featureId?: string
  text?: string
  includeArchived?: boolean
}

export type AddInput = {
  title: string
  body?: string
  feature?: string
  lane?: Lane
  links?: Array<{ kind: LinkKind; url: string; title?: string }>
  cli?: string
  model?: string
  /** The owner's surface names the add, so it can tell the saved task from the card it drew meanwhile. */
  token?: string
}

/**
 * A change to a task's title, body or feature. `titleWas` is the title that
 * the owner started editing from, and `bodyMark` is the `textMark` of the
 * body that they started from: a change to a field that changed since is
 * refused, so that an edit never overwrites newer text that the owner has not
 * seen.
 */
export type EditInput = { title?: string; body?: string; feature?: string | null; titleWas?: string; bodyMark?: string }

export type TakeResult = { task: Task; already: boolean } | null

export type FeatureView = Feature & { counts: Record<Lane, number>; total: number }

export type EngineDeps = {
  storage: ModuleStorageService
  now: () => number
  /** Hears every change, after the board's lock is released. */
  committed?: (commits: Commit[]) => void
  log?: (message: string) => void
}

export function whoOf(actor: Actor): Who {
  if (actor.kind !== 'agent') return { kind: actor.kind }
  if (!actor.caller.verified) return { kind: 'agent', unverified: true }
  const { workspaceId, agentId, cliId, name } = actor.caller
  return {
    kind: 'agent',
    ...(workspaceId ? { workspaceId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(cliId ? { cliId } : {}),
    ...(name ? { name } : {}),
  }
}

// While a chat that the owner took a task away from is still being stopped,
// nothing new takes the task, so that chat can never hold it again.
/** The one key that the board's lock is held under. */
const BOARD = 'board'

const stillStopping = (id: string): string =>
  `The chat that worked on task ${id} is still being stopped, so the task cannot be taken yet. Try again in a minute.`

const notDueYet = (task: Task): string =>
  task.start?.kind === 'at'
    ? `Task ${task.id} starts at ${new Date(task.start.at).toISOString().slice(0, 16).replace('T', ' ')} UTC, and cannot be taken before then.`
    : `Task ${task.id} waits for its CLI's plan limit to reset, and cannot be taken before then.`

// The index keeps every task's pull requests, so their number is capped too.
function checkLinks(links: readonly Link[]): void {
  if (links.length > LIMITS.links) throw new OpError('invalid', `A task keeps at most ${LIMITS.links} links.`)
  const pullRequests = links.filter((link) => link.kind === 'pull_request').length
  if (pullRequests > LIMITS.pullRequests) {
    throw new OpError('invalid', `A task keeps at most ${LIMITS.pullRequests} pull requests. Add a new task for more work.`)
  }
}

const emptyCounts = (): Record<Lane, number> => ({ triage: 0, ready: 0, in_progress: 0, in_review: 0, done: 0 })

/** Whether a Ready task's start rule lets it start now. */
export function startIsDue(start: StartRule | undefined, now: number): boolean {
  if (!start) return true
  if (start.kind === 'at') return start.at <= now
  return start.after <= now
}

/**
 * Whether a chat that the board started for a task is still on its way. A
 * launch ends when its chat is recorded as the holder, when it fails, or when
 * the task leaves Ready. One that a restart cut short is resumed with its own
 * command id, so it never runs out on a timer.
 */
export function launchIsActive(row: Pick<TaskRow, 'launch'>): boolean {
  return row.launch !== undefined && row.launch.failed === undefined
}

export type Engine = ReturnType<typeof createEngine>

/**
 * Where a moved task goes in its lane: a place (0 is the top), or just before
 * or just after another task. A task that is named but has left the lane puts
 * the moved one at the end.
 */
export type Place = number | { before: string } | { after: string }

/**
 * A check of the task as it is under the board's lock, which throws an
 * OpError to refuse the change. The panel uses it for what depends on the task
 * at the moment of the change, such as whether a chat would be stopped.
 */
export type Guard = (task: Task) => void

/** The place among `ids` (in the lane's order, without the moved task) that `at` names. */
export function placeIn(ids: readonly string[], at: Place): number {
  if (typeof at === 'number') return at
  if ('before' in at) {
    const found = ids.indexOf(at.before)
    return found < 0 ? ids.length : found
  }
  const found = ids.indexOf(at.after)
  return found < 0 ? ids.length : found + 1
}

export function createEngine(deps: EngineDeps) {
  const keyed: KeyedLock = createKeyedLock()
  const lock = <T>(work: () => Promise<T>): Promise<T> => keyed(BOARD, work)
  const store: BoardStore = createBoardStore(deps.storage, deps.log)

  const report = (commits: Commit[]): void => {
    if (commits.length > 0) deps.committed?.(commits)
  }

  // The first time a worker run reaches the board, it compares the index with
  // the records in storage, under the lock, and repairs what differs. A task
  // whose index write was lost then shows in every list again, not only when
  // someone asks for it by id.
  let checked: Promise<void> | null = null
  const board = async (): Promise<BoardStore> => {
    if (!checked) {
      const ready = lock(async () => {
        const index = await store.readIndex()
        if (await store.reconcile(index)) await store.writeIndex(index)
      })
      checked = ready
      ready.catch(() => {
        if (checked === ready) checked = null
      })
    }
    await checked
    return store
  }

  /** Runs `work` under the board's lock, then reports what it changed. */
  const change = async <T>(work: (store: BoardStore, index: BoardIndex, commits: Commit[]) => Promise<T>): Promise<T> => {
    const commits: Commit[] = []
    await board()
    try {
      return await lock(async () => {
        const index = await store.readIndex()
        return work(store, index, commits)
      })
    } finally {
      // A change that failed part way may still have saved some tasks.
      report(commits)
    }
  }

  // Whether the index's row for a task says what the task's own record says.
  const rowMatches = (index: BoardIndex, task: Task): boolean => {
    const row = index.rows.find((known) => known.id === task.id)
    return row !== undefined && JSON.stringify(row) === JSON.stringify(rowOf(task))
  }

  // Reads a task under the board's lock. The task is written before the
  // index, so the index can be behind when the worker stopped between the two
  // writes or the second one failed. The task's own record wins, and its row
  // is repaired here.
  const loadTask = async (store: BoardStore, index: BoardIndex, id: string): Promise<Task> => {
    const task = await store.readTask(id)
    const at = index.rows.findIndex((row) => row.id === id)
    if (!task) {
      if (at !== -1) {
        index.rows.splice(at, 1)
        await store.writeIndex(index)
      }
      throw notFound(id)
    }
    if (!rowMatches(index, task)) {
      if (at === -1) index.rows.push(rowOf(task))
      else index.rows[at] = rowOf(task)
      index.nextTask = Math.max(index.nextTask, Number(task.id.slice(1)) + 1)
      await store.writeIndex(index)
    }
    return task
  }

  // A task keeps its most recent notes, within a size that can always be saved.
  const trimLog = (task: Task): void => {
    let drop = Math.max(0, task.log.length - LIMITS.notes)
    const bytes = () => Buffer.byteLength(JSON.stringify(task))
    if (drop > 0) task.log.splice(0, drop)
    while (task.log.length > 1 && bytes() > LIMITS.taskBytes) {
      task.log.shift()
      drop += 1
    }
    if (drop > 0) task.logDropped = (task.logDropped ?? 0) + drop
  }

  const save = async (store: BoardStore, index: BoardIndex, commits: Commit[], before: Task | null, after: Task) => {
    // The add's token only has to last until the surface that added the task
    // reads the board once, so the next change lets it go.
    if (before) delete after.addToken
    trimLog(after)
    after.updatedAt = deps.now()
    await store.saveTask(index, after)
    commits.push({ before, after })
  }

  const note = (task: Task, who: Who, text: string, written = false): void => {
    task.log.push({ at: deps.now(), who, text, ...(written ? { written: true as const } : {}) })
  }

  const lastOrder = (index: BoardIndex, lane: Lane, except?: string): number => {
    const orders = index.rows.filter((row) => row.lane === lane && row.id !== except).map((row) => row.order)
    return orders.length === 0 ? 1024 : Math.max(...orders) + 1024
  }

  // Finds a feature of the project by id or by name, ignoring case, and
  // makes one when the name is new. Answers its id.
  const featureFor = async (store: BoardStore, index: BoardIndex, project: string, value: string): Promise<string> => {
    const wanted = value.trim()
    const own = index.features.filter((feature) => feature.project === project)
    const byId = own.find((feature) => feature.id === wanted)
    if (byId) return byId.id
    const byName = own.find((feature) => feature.name.toLowerCase() === wanted.toLowerCase())
    if (byName) return byName.id
    return (await createFeature(store, index, project, wanted, '')).id
  }

  // Makes a feature of the project with this name, whatever the name looks like.
  const createFeature = async (store: BoardStore, index: BoardIndex, project: string, wanted: string, body: string): Promise<Feature> => {
    if (wanted.length === 0 || wanted.length > LIMITS.featureName) {
      throw new OpError('invalid', `A feature name has 1 to ${LIMITS.featureName} characters.`)
    }
    const now = deps.now()
    const number = Math.max(index.nextFeature, (await store.highestFeature()) + 1)
    const feature: Feature = {
      id: `f${number}`,
      project,
      name: wanted,
      body,
      archived: false,
      createdAt: now,
      updatedAt: now,
    }
    index.nextFeature = number + 1
    await store.writeFeature(feature)
    index.features.push({ id: feature.id, project, name: feature.name, archived: false })
    return feature
  }

  // An anonymous caller may list, read and add to Triage, and nothing more.
  const mustBeVerified = (actor: Actor): void => {
    if (actor.kind === 'agent' && !actor.caller.verified) throw new OpError('not_allowed', UNVERIFIED)
  }

  const holderFor = (caller: Caller, info: { ownChat: boolean; model?: string }): Holder => {
    if (!caller.verified || !caller.workspaceId || !caller.agentId) {
      throw new OpError(
        'not_allowed',
        'Only a BuildDog chat that BuildDog verified can hold a task, because the task is linked to the chat that holds it. Call this from a chat in BuildDog.',
      )
    }
    return {
      workspaceId: caller.workspaceId,
      agentId: caller.agentId,
      ...(caller.cliId ? { cliId: caller.cliId } : {}),
      ...(info.model ? { model: info.model } : {}),
      ownChat: info.ownChat,
      since: deps.now(),
    }
  }

  // Refuses an action of the owner's that only makes sense while the task is
  // in `lane` and not archived, when the task has changed since the owner saw it.
  const stillIn = (task: Task, lane: Lane, done: string): void => {
    if (task.archived) throw new OpError('conflict', `Task ${task.id} is archived now, so it was not ${done}.`)
    if (task.lane !== lane) throw new OpError('conflict', `Task ${task.id} is in ${LANE_TITLES[task.lane]} now, so it was not ${done}.`)
  }

  // A chat that the extension started is stopped once its task is taken away
  // from it, so that it does not go on working beside the next one.
  const stopHolderChat = (task: Task): void => {
    const holder = task.holder
    if (!holder?.ownChat) return
    if (task.stopping?.some((chat) => chat.agentId === holder.agentId)) return
    task.stopping = [...(task.stopping ?? []), { workspaceId: holder.workspaceId, agentId: holder.agentId }]
  }

  // Leaves the lane a task was in: whatever only made sense there goes.
  const leaveLane = (task: Task, to: Lane): void => {
    if (to !== 'ready') {
      delete task.launch
      delete task.limitWait
    }
    if (to === 'ready' || to === 'triage') {
      stopHolderChat(task)
      delete task.holder
    }
    if (to !== 'in_review') delete task.review
    // The board resumes a chat that a limit stopped only while its task is
    // In progress, so a task that leaves the lane forgets the stop.
    if (to !== 'in_progress') delete task.limitStop
  }

  const moveTo = (index: BoardIndex, task: Task, lane: Lane, at?: Place): void => {
    const from = task.lane
    leaveLane(task, lane)
    if (from !== lane) task.laneSince = deps.now()
    task.lane = lane
    if (at === undefined) {
      task.order = from === lane ? task.order : lastOrder(index, lane, task.id)
      return
    }
    const others = index.rows
      .filter((row) => row.lane === lane && row.id !== task.id && !row.archived)
      .sort((a, b) => a.order - b.order)
    task.order = orderAt(
      others.map((row) => row.order),
      placeIn(
        others.map((row) => row.id),
        at,
      ),
    )
  }

  // Spreads a lane's orders out again once midpoints stop separating them.
  const respace = async (store: BoardStore, index: BoardIndex, lane: Lane, commits: Commit[]) => {
    const rows = index.rows.filter((row) => row.lane === lane).sort((a, b) => a.order - b.order)
    if (!ordersTooClose(rows.map((row) => row.order))) return
    const tasks = await store.readTasks(rows.map((row) => row.id))
    for (const [i, task] of tasks.entries()) {
      const before = structuredClone(task)
      task.order = (i + 1) * 1024
      await save(store, index, commits, before, task)
    }
  }

  return {
    now: deps.now,

    /** Remembers a workspace of a project to start the board's chats for that project from. */
    async rememberHome(project: string, workspaceId: string, prefer: boolean): Promise<void> {
      await board()
      await lock(async () => {
        const index = await store.readIndex()
        const known = index.homes?.[project]
        if (known === workspaceId) return
        if (known && !prefer) return
        index.homes = { ...index.homes, [project]: workspaceId }
        await store.writeIndex(index)
      })
    },

    async readIndex(): Promise<BoardIndex> {
      return (await board()).readIndex()
    },

    async list(filter: ListFilter = {}): Promise<TaskRow[]> {
      const index = await (await board()).readIndex()
      const text = filter.text?.trim().toLowerCase()
      return index.rows
        .filter((row) => filter.project === undefined || row.project === filter.project)
        .filter((row) => filter.includeArchived || !row.archived)
        .filter((row) => !filter.lane || row.lane === filter.lane)
        .filter((row) => !filter.featureId || row.featureId === filter.featureId)
        .filter((row) => !text || row.title.toLowerCase().includes(text) || row.id === text)
        .sort((a, b) => laneRank(a.lane) - laneRank(b.lane) || a.order - b.order)
    },

    async get(id: string): Promise<Task> {
      await board()
      const [index, task] = await Promise.all([store.readIndex(), store.readTask(id)])
      if (task && rowMatches(index, task)) return task
      // Something is out of step: read it again under the lock, which repairs the row.
      return lock(async () => loadTask(store, await store.readIndex(), id))
    },

    /** Adds a task to a project, at the end of its lane. */
    async add(project: string, input: AddInput, actor: Actor, info: { ownChat: boolean; model?: string } = { ownChat: false }) {
      return change(async (store, index, commits) => {
        const lane = input.lane ?? 'triage'
        const allowed: readonly Lane[] =
          actor.kind !== 'agent' ? ['triage', 'ready', 'in_progress'] : actor.caller.verified ? ['triage', 'in_progress'] : ['triage']
        // An anonymous caller adds a title and a body to Triage, and nothing
        // more: no links, which the index keeps, and no new feature.
        if (actor.kind === 'agent' && !actor.caller.verified && (lane !== 'triage' || input.links?.length || input.feature)) {
          throw new OpError('not_allowed', UNVERIFIED_ADD)
        }
        if (!allowed.includes(lane)) {
          throw new OpError(
            'not_allowed',
            actor.kind === 'agent'
              ? 'An agent adds a task to Triage, or to In progress when it is doing the work itself. Ready is the owner’s choice.'
              : 'A new task goes to Triage, Ready or In progress.',
          )
        }
        const now = deps.now()
        // The next id comes from the task keys as well as the index, so that a
        // task the index lost is never written over.
        let number = Math.max(index.nextTask, (await store.highestTask()) + 1)
        while (await store.readTask(`t${number}`)) number += 1
        const task: Task = {
          id: `t${number}`,
          project,
          title: input.title,
          body: input.body ?? '',
          lane,
          order: lastOrder(index, lane),
          links: (input.links ?? []).map((link) => ({ ...link, addedAt: now })),
          log: [],
          archived: false,
          createdAt: now,
          updatedAt: now,
          laneSince: now,
        }
        checkLinks(task.links)
        index.nextTask = number + 1
        if (input.feature) task.featureId = await featureFor(store, index, project, input.feature)
        if (input.cli) task.cli = input.cli
        if (input.model) task.model = input.model
        if (input.token && actor.kind === 'owner') task.addToken = input.token
        if (lane === 'in_progress' && actor.kind === 'agent') task.holder = holderFor(actor.caller, info)
        note(task, whoOf(actor), `Added to ${LANE_TITLES[lane]}.`)
        try {
          await save(store, index, commits, null, task)
        } catch (error) {
          // The caller is told that the add failed, so it must not appear later.
          index.rows = index.rows.filter((row) => row.id !== task.id)
          await store.deleteTask(task.id).catch(() => {})
          throw error
        }
        return task
      })
    },

    async edit(id: string, input: EditInput, actor: Actor) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        const changed = (input.title !== undefined && input.titleWas !== undefined && task.title !== input.titleWas) ||
          (input.body !== undefined && input.bodyMark !== undefined && textMark(task.body) !== input.bodyMark)
        if (changed) throw new OpError('conflict', `Task ${id} changed since you started editing it, so your text was not saved.`)
        const before = structuredClone(task)
        if (input.title !== undefined) task.title = input.title
        if (input.body !== undefined) task.body = input.body
        if (input.feature === null) delete task.featureId
        else if (input.feature !== undefined) task.featureId = await featureFor(store, index, task.project, input.feature)
        if (input.title !== undefined && input.title !== before.title) note(task, whoOf(actor), 'Renamed the task.')
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * The owner moves a task to a lane, at a place in it (0 is the top). The
     * owner's move is never refused, out of Done too. No agent tool moves a
     * task out of Done: for agents, a fix after Done is a new task.
     *
     * A move that only makes sense from one lane, such as Done for a task in
     * review, names that lane in `from`, and is refused when the task has
     * left it or was archived since the person saw it.
     *
     * A place that names a card is found under the board's lock, so another
     * move, take or add that lands first does not put the card one place off.
     */
    async move(id: string, lane: Lane, at: Place | undefined, actor: Actor, from?: Lane, guard?: Guard) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (from !== undefined) stillIn(task, from, 'moved')
        guard?.(task)
        if (actor.kind !== 'owner' && task.lane === 'done' && lane !== 'done') {
          throw new OpError('not_allowed', `Task ${id} is Done. Add a new task for a fix after Done.`)
        }
        const before = structuredClone(task)
        moveTo(index, task, lane, at)
        if (before.lane !== lane) note(task, whoOf(actor), `Moved to ${LANE_TITLES[lane]}.`)
        await save(store, index, commits, before, task)
        await respace(store, index, lane, commits)
        return task
      })
    },

    /**
     * A chat of `project` takes a Ready task: the one named, or else the next
     * Ready task of that project in the owner's order. A chat works in its own
     * project's checkout, so it never takes another project's task.
     */
    async take(project: string, id: string | undefined, caller: Caller, info: { ownChat: boolean; model?: string }): Promise<TakeResult> {
      return change(async (store, index, commits) => {
        const holder = holderFor(caller, info)
        const now = deps.now()
        let task: Task
        if (id) {
          task = await loadTask(store, index, id)
          if (task.holder?.agentId === holder.agentId && task.lane !== 'done') return { task, already: true }
          if (task.project !== project) {
            throw new OpError('not_allowed', `Task ${id} belongs to another project than the one this chat works in, so this chat cannot take it.`)
          }
          if (task.archived) throw new OpError('conflict', `Task ${id} is archived.`)
          if (task.lane !== 'ready') {
            const held = task.holder ? ' and another agent holds it' : ''
            throw new OpError(
              'conflict',
              `Task ${id} is in ${LANE_TITLES[task.lane]}${held}. Only a Ready task can be taken.`,
            )
          }
          // The chat that the board started for a task already holds it by
          // now (the call waits for the launch), so this refuses only others.
          if (task.stopping?.length) throw new OpError('conflict', stillStopping(task.id))
          if (!startIsDue(task.start, now)) throw new OpError('conflict', notDueYet(task))
        } else {
          const free = (row: TaskRow | Task) =>
            row.project === project &&
            row.lane === 'ready' && !row.archived && !row.holder && !row.stopping?.length && startIsDue(row.start, now) && !launchIsActive(row)
          const candidates = index.rows.filter(free).sort((a, b) => a.order - b.order)
          let found: Task | undefined
          // The row may be behind its task: decide on the task's own record.
          for (const row of candidates) {
            const loaded = await loadTask(store, index, row.id).catch(() => undefined)
            if (loaded && free(loaded)) {
              found = loaded
              break
            }
          }
          if (!found) return null
          task = found
        }
        const before = structuredClone(task)
        moveTo(index, task, 'in_progress')
        task.holder = holder
        delete task.start
        note(task, whoOf({ kind: 'agent', caller }), 'Took the task.')
        await save(store, index, commits, before, task)
        return { task, already: false }
      })
    },

    /** Records the chat the launcher started for a task as its holder. */
    async assignLaunched(id: string, holder: Holder, commandId: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.launch?.commandId !== commandId) return null
        if (task.lane !== 'ready' || task.holder || task.archived) return null
        const before = structuredClone(task)
        moveTo(index, task, 'in_progress')
        task.holder = holder
        delete task.start
        note(task, { kind: 'engine' }, 'Started a chat for this task.')
        await save(store, index, commits, before, task)
        return task
      })
    },

    /** Marks a Ready task as having a chat on its way, before the chat is started. */
    async markLaunching(id: string, commandId: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        const now = deps.now()
        if (task.lane !== 'ready' || task.holder || task.archived || launchIsActive(task)) return null
        if (task.launch?.failed) return null
        // A chat that worked on the task is still being stopped: no second one
        // starts beside it.
        if (task.stopping?.length) return null
        // The owner may have postponed the task, or turned pick-up off, while
        // the launcher was deciding: decide again under the lock.
        const settings = await store.readSettings()
        if (!startIsDue(task.start, now)) return null
        if (!settings.pickUpReady && task.start === undefined) return null
        if (!task.cli && !settings.cli) return null
        const before = structuredClone(task)
        task.launch = { at: now, commandId }
        delete task.limitWait
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * Decides again, under the lock, whether a stored reservation may still
     * start its chat, before the launcher replays it with its command id. The
     * replay may be the first real create, so the task must be eligible now:
     * its start is due, pick-up is on or it has a start rule, it names a CLI or
     * the board does, no chat of it is still stopping, and `allowed` (the
     * launcher's own checks, such as the plan limit) agrees. When it is not,
     * the reservation is dropped and nothing is created.
     */
    async confirmLaunch(id: string, commandId: string, allowed: (task: Task, settings: BoardSettings) => boolean) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (!task.launch || task.launch.failed || task.launch.commandId !== commandId) return null
        if (task.lane !== 'ready' || task.holder || task.archived) return null
        const settings = await store.readSettings()
        const eligible =
          !task.stopping?.length &&
          startIsDue(task.start, deps.now()) &&
          (settings.pickUpReady || task.start !== undefined) &&
          Boolean(task.cli || settings.cli) &&
          allowed(task, settings)
        if (eligible) return task
        const before = structuredClone(task)
        delete task.launch
        await save(store, index, commits, before, task)
        return null
      })
    },

    /** Says on a Ready task why the board will not start a chat for it, until the task moves. */
    async refuseLaunch(id: string, message: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.lane !== 'ready' || task.holder || task.archived || task.launch) return null
        const before = structuredClone(task)
        task.launch = { at: deps.now(), commandId: '', failed: message }
        note(task, { kind: 'engine' }, `The board did not start a chat for this task: ${message} Then move the task out of Ready and back.`)
        await save(store, index, commits, before, task)
        return task
      })
    },

    async launchFailed(id: string, commandId: string, message: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.launch?.commandId !== commandId) return null
        const before = structuredClone(task)
        task.launch = { ...task.launch, failed: message }
        note(task, { kind: 'engine' }, `The chat for this task could not be started: ${message} Move the task out of Ready and back to try once more.`)
        await save(store, index, commits, before, task)
        return task
      })
    },

    async note(id: string, text: string, actor: Actor) {
      mustBeVerified(actor)
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        const before = structuredClone(task)
        note(task, whoOf(actor), text, true)
        await save(store, index, commits, before, task)
        return task
      })
    },

    async link(id: string, link: { kind: LinkKind; url: string; title?: string }, actor: Actor) {
      mustBeVerified(actor)
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (actor.kind === 'agent' && task.holder && task.holder.agentId !== actor.caller.agentId) {
          throw new OpError('not_allowed', `Another agent holds task ${id}, so only that agent can attach links to it. Add a note instead.`)
        }
        const before = structuredClone(task)
        const existing = task.links.find((known) => normaliseUrl(known.url) === normaliseUrl(link.url))
        if (existing) {
          existing.kind = link.kind
          if (link.title) existing.title = link.title
        } else {
          const added: Link = { kind: link.kind, url: link.url.trim(), addedAt: deps.now() }
          if (link.title) added.title = link.title
          task.links.push(added)
          if (link.kind === 'pull_request') note(task, whoOf(actor), `Linked the pull request ${added.url}.`)
        }
        checkLinks(task.links)
        await save(store, index, commits, before, task)
        return task
      })
    },

    /** An agent asks the owner to look at a task, in one line. */
    async review(id: string, request: string, actor: Actor) {
      mustBeVerified(actor)
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.lane === 'done') throw new OpError('not_allowed', `Task ${id} is Done. Add a new task for a fix after Done.`)
        if (actor.kind === 'agent' && task.holder?.agentId !== actor.caller.agentId) {
          throw new OpError(
            'not_allowed',
            task.holder
              ? `Another agent holds task ${id}. Only the agent that holds it can send it to review.`
              : `Nobody holds task ${id}. Only the agent that holds a task can send it to review.`,
          )
        }
        const before = structuredClone(task)
        moveTo(index, task, 'in_review')
        task.review = request
        note(task, whoOf(actor), `Asked for review: ${request}`)
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * The owner sends a task back from review with a note. A task that a chat
     * holds goes back to In progress, for that chat; one that nobody holds
     * goes back to Ready. It is refused when the task left review, or was
     * archived, after the owner read it, so that a late answer cannot reopen
     * work that is done.
     */
    async sendBack(id: string, text: string, guard?: Guard) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        stillIn(task, 'in_review', 'sent back')
        guard?.(task)
        const before = structuredClone(task)
        moveTo(index, task, task.holder ? 'in_progress' : 'ready')
        note(task, { kind: 'owner' }, text, true)
        await save(store, index, commits, before, task)
        return task
      })
    },

    async archive(id: string, archived: boolean, actor: Actor, guard?: Guard) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.archived === archived) return task
        guard?.(task)
        const before = structuredClone(task)
        task.archived = archived
        if (archived) {
          delete task.launch
          delete task.limitWait
          delete task.limitStop
          // Nobody works on an archived task. Done keeps who did the work.
          if (task.lane !== 'done') stopHolderChat(task)
        }
        note(task, whoOf(actor), archived ? 'Archived the task.' : 'Brought the task back from the archive.')
        await save(store, index, commits, before, task)
        return task
      })
    },

    async setStart(id: string, start: StartRule | null) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.lane === 'done') throw new OpError('not_allowed', `Task ${id} is Done.`)
        const before = structuredClone(task)
        if (start === null) delete task.start
        else task.start = start.kind === 'at' ? { kind: 'at', at: start.at } : { kind: 'reset', after: start.after }
        await save(store, index, commits, before, task)
        return task
      })
    },

    async setAgent(id: string, cli: string | null, model: string | null) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        const before = structuredClone(task)
        if (cli) task.cli = cli
        else delete task.cli
        if (model) task.model = model
        else delete task.model
        // A launch that failed may work on the CLI that was just chosen.
        if (cli && task.launch?.failed) delete task.launch
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * Clears every failed launch on the board, so that those tasks are tried
     * again. It runs when the board's CLI is set and when the worker starts,
     * because the cause of a failure (no CLI, or a BuildDog too old for
     * worktrees) can have changed since.
     */
    async clearFailedLaunches(): Promise<void> {
      const failed = (await this.readIndex()).rows.filter((row) => row.lane === 'ready' && row.launch?.failed !== undefined)
      if (failed.length === 0) return
      await change(async (store, index, commits) => {
        for (const row of failed) {
          const task = await loadTask(store, index, row.id)
          if (!task.launch?.failed) continue
          const before = structuredClone(task)
          delete task.launch
          await save(store, index, commits, before, task)
        }
      })
    },

    /**
     * Deletes an archived task for good: its record, then its row. The record
     * goes first, so that a failed second write leaves a row without a record,
     * which the next read drops, and never a record that comes back. A task
     * whose chat the board is still stopping is refused.
     */
    async deleteArchived(id: string): Promise<{ id: string }> {
      return change(async (store, index) => {
        const task = await loadTask(store, index, id)
        if (!task.archived) throw new OpError('not_allowed', `Task ${id} is not archived. Archive it first, then delete it for good.`)
        // The board stops a chat from the task's record, so a record that
        // still lists a chat to stop must stay until that chat has stopped.
        if (task.stopping?.length) {
          throw new OpError('conflict', 'The board is still stopping the chat that worked on this task, so it cannot be deleted yet. It is in the archive. Try again in a moment.')
        }
        await store.deleteTask(id)
        index.rows = index.rows.filter((row) => row.id !== id)
        await store.writeIndex(index)
        return { id }
      })
    },

    /** Forgets a chat that the launcher stopped, or that stopped by itself. */
    async clearStopping(id: string, agentId: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (!task.stopping?.some((chat) => chat.agentId === agentId)) return task
        const before = structuredClone(task)
        task.stopping = task.stopping.filter((chat) => chat.agentId !== agentId)
        if (task.stopping.length === 0) delete task.stopping
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * Records, or clears with null, that a task waits on a plan limit, while
     * the task is still in the lane that the launcher saw it in.
     */
    async setLimitWait(id: string, wait: Task['limitWait'] | null, lane: Lane) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.lane !== lane) return task
        const same = JSON.stringify(task.limitWait ?? null) === JSON.stringify(wait)
        if (same) return task
        const before = structuredClone(task)
        if (wait) task.limitWait = wait
        else delete task.limitWait
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * Records that a plan limit stopped the chat that holds a task, or what
     * became of that stop, while the task is In progress and that chat still
     * holds it. An outcome is final: a stop that was resumed is never marked
     * as waiting again. A note, when given, goes in the task's log.
     */
    async setLimitStop(id: string, stop: LimitStop, text?: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.lane !== 'in_progress' || task.archived || task.holder?.agentId !== stop.agentId) return null
        const known = task.limitStop
        if (known?.agentId === stop.agentId && known.hitAt === stop.hitAt && known.outcome) return null
        if (JSON.stringify(known ?? null) === JSON.stringify(stop) && !text) return task
        const before = structuredClone(task)
        task.limitStop = stop
        if (text) note(task, { kind: 'engine' }, text)
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * Marks the message that tells a task's chat to carry on after a plan
     * limit as on its way, before it is sent, so that it is sent once. The
     * launcher decided on what it read earlier, so the claim decides again on
     * the task as it is stored: still In progress, not archived, held by the
     * same chat, with the same stop, and no outcome or message on its way.
     */
    async claimResume(id: string, stop: LimitStop, commandId: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        if (task.lane !== 'in_progress' || task.archived || task.holder?.agentId !== stop.agentId) return null
        const known = task.limitStop
        if (known?.agentId !== stop.agentId || known.hitAt !== stop.hitAt || known.outcome || known.sending) return null
        const before = structuredClone(task)
        const { waitsForAgent: _waited, ...rest } = known
        task.limitStop = { ...rest, sending: commandId, sentAt: deps.now() }
        await save(store, index, commits, before, task)
        return task
      })
    },

    /** Records what became of a message to carry on, once BuildDog answered it, and logs it. */
    async finishResume(id: string, stop: LimitStop, outcome: 'resumed' | 'failed', text: string) {
      return change(async (store, index, commits) => {
        const task = await loadTask(store, index, id)
        const known = task.limitStop
        if (!known?.sending || known.agentId !== stop.agentId || known.hitAt !== stop.hitAt) return null
        const before = structuredClone(task)
        const { sending: _sent, ...rest } = known
        task.limitStop = { ...rest, outcome, answeredAt: deps.now() }
        note(task, { kind: 'engine' }, text)
        await save(store, index, commits, before, task)
        return task
      })
    },

    /**
     * Moves every task that links this pull request to Done, and logs it. A
     * merge moves a task once: the app may report it again, and a task that
     * the owner moved out of Done after the merge stays where it is. A task
     * that the owner had already put in Done stays there and records the
     * merge too, so that its card can show the pull request as merged.
     */
    async markMerged(url: string) {
      return change(async (store, index, commits) => {
        const wanted = normaliseUrl(url)
        const rows = index.rows.filter((row) => row.pullRequests.includes(wanted) && !row.merged?.includes(wanted))
        const moved: Task[] = []
        const failed: Array<{ id: string; message: string }> = []
        for (const row of rows) {
          // One task that cannot be saved must not keep the others from hearing the merge.
          try {
            const task = await store.readTask(row.id)
            if (!task || task.merged?.includes(wanted)) continue
            const before = structuredClone(task)
            if (task.lane !== 'done') moveTo(index, task, 'done')
            task.merged = [...(task.merged ?? []), wanted]
            note(task, { kind: 'engine' }, `Its pull request merged: ${url}`)
            await save(store, index, commits, before, task)
            moved.push(task)
          } catch (error) {
            failed.push({ id: row.id, message: error instanceof Error ? error.message : String(error) })
          }
        }
        return { moved, failed }
      })
    },

    /** The features of the board, or of one project, each with its tasks counted by lane. */
    async features(project?: string): Promise<FeatureView[]> {
      await board()
      const [index, features] = await Promise.all([store.readIndex(), store.readFeatures()])
      return features
        .filter((feature) => project === undefined || feature.project === project)
        .map((feature) => {
          const counts = emptyCounts()
          for (const row of index.rows) {
            if (row.featureId === feature.id && !row.archived) counts[row.lane] += 1
          }
          const total = Object.values(counts).reduce((sum, value) => sum + value, 0)
          return { ...feature, counts, total }
        })
        .sort((a, b) => a.createdAt - b.createdAt)
    },

    async addFeature(project: string, name: string, body: string): Promise<Feature> {
      return change(async (store, index) => {
        if (index.features.some((feature) => feature.project === project && feature.name.toLowerCase() === name.trim().toLowerCase())) {
          throw new OpError('conflict', `There is already a feature named ${name.trim()}.`)
        }
        // Always a new feature: a name that looks like an id, such as "f1",
        // is still a name.
        const feature = await createFeature(store, index, project, name.trim(), body)
        await store.writeIndex(index)
        return feature
      })
    },

    async editFeature(id: string, input: { name?: string; body?: string; archived?: boolean }): Promise<Feature> {
      return change(async (store, index) => {
        const feature = await store.readFeature(id)
        const row = index.features.find((known) => known.id === id)
        if (!feature || !row) throw new OpError('not_found', `There is no feature ${id} on this board.`)
        if (input.name !== undefined) {
          const clash = index.features.find(
            (known) => known.id !== id && known.project === feature.project && known.name.toLowerCase() === input.name?.toLowerCase(),
          )
          if (clash) throw new OpError('conflict', `There is already a feature named ${input.name}.`)
          feature.name = input.name
          row.name = input.name
        }
        if (input.body !== undefined) feature.body = input.body
        if (input.archived !== undefined) {
          feature.archived = input.archived
          row.archived = input.archived
        }
        feature.updatedAt = deps.now()
        await store.writeFeature(feature)
        await store.writeIndex(index)
        return feature
      })
    },

    async settings(): Promise<BoardSettings> {
      return store.readSettings()
    },

    async setSettings(patch: { pickUpReady?: boolean; maxAgents?: number; cli?: string | null; model?: string | null }) {
      const settings = await this.writeSettings(patch)
      if (patch.cli) await this.clearFailedLaunches()
      return settings
    },

    async writeSettings(patch: { pickUpReady?: boolean; maxAgents?: number; cli?: string | null; model?: string | null }) {
      return lock(async () => {
        const settings = await store.readSettings()
        if (patch.pickUpReady !== undefined) settings.pickUpReady = patch.pickUpReady
        if (patch.maxAgents !== undefined) {
          if (!Number.isInteger(patch.maxAgents) || patch.maxAgents < 1 || patch.maxAgents > MAX_AGENTS_LIMIT) {
            throw new OpError('invalid', `The number of agents at once is a whole number from 1 to ${MAX_AGENTS_LIMIT}.`)
          }
          settings.maxAgents = patch.maxAgents
        }
        if (patch.cli === null) delete settings.cli
        else if (patch.cli !== undefined) settings.cli = patch.cli
        if (patch.model === null) delete settings.model
        else if (patch.model !== undefined) settings.model = patch.model
        // The board checks a CLI's plan limit before it starts a chat, so it
        // needs to know the CLI. Without one, BuildDog would pick a runtime
        // whose limit nobody checked.
        if (settings.pickUpReady && !settings.cli) {
          throw new OpError('invalid', 'Choose a default CLI for the board before it picks up Ready tasks, so that it can check that CLI’s plan limit.')
        }
        await store.writeSettings(settings)
        return settings
      })
    },
  }
}

function laneRank(lane: Lane): number {
  return ['triage', 'ready', 'in_progress', 'in_review', 'done'].indexOf(lane)
}
