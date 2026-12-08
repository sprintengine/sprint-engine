// What the board does by itself: it starts chats for Ready tasks, keeps to
// the number of agents at once, starts tasks that wait for a start time,
// sends the owner's notes back to chats, and moves a task to Done when its
// pull request merges.
//
// All of it runs in one queue that the worker starts in `activate`. A change
// only adds a job to the queue and returns. That keeps a tool call short, and
// it means a chat the board starts is started by the extension's own
// background work, as the person who approved the extension, rather than by
// whichever agent's call happened to free a place.

import { createHash, randomUUID } from 'node:crypto'

import type {
  ModuleConversationService,
  ModuleConversationStatus,
  ModuleConversationSummary,
} from '@builddog/extension-sdk'

import type { Boards } from './boards'
import { type Commit, type Engine, launchIsActive, startIsDue } from './engine'
import { type BoardIndex, type BoardSettings, type Holder, type Lane, type LimitStop, type LimitWait, normaliseUrl, type Task, type TaskRow } from './model'
import { chatName, limitResumePrompt, sendBackPrompt, takenAwayPrompt, takePrompt } from './prompt'
import { type LimitSource, type LimitState, type PullRequestSource, UNKNOWN_LIMIT } from './sources'

/** The statuses of a chat that is doing work, and so takes one of the board's places. */
const WORKING = new Set<ModuleConversationStatus | 'absent'>(['starting', 'active', 'awaiting_approval'])

/** The statuses of a chat that has nothing left to stop. */
const ENDED = new Set<ModuleConversationStatus | 'absent'>(['stopped', 'failed', 'absent'])

export type LauncherDeps = {
  engine: Engine
  boards: Boards
  chats: ModuleConversationService | null
  pullRequests: PullRequestSource
  limits: LimitSource
  now: () => number
  emit: (topic: string, payload: unknown) => void
  log: (message: string) => void
  /** Whether the host has a capability, as `studio.supports` answers. */
  supports: (capability: string) => boolean
  /** How long a send back waits for the chat to take the note before it answers (ms). */
  sendWait?: number
}

export type SendBackResult = { task: Task; delivered: boolean; reason?: string }

type Job =
  | { kind: 'pump'; root: string }
  | { kind: 'pump-all' }
  | { kind: 'merged'; url: string }
  | { kind: 'catch-up' }
  | { kind: 'working' }
  | { kind: 'watch' }
  | { kind: 'limits' }

/**
 * How long after a plan limit's reset a waiting task starts, so that it does
 * not start on the minute the window turns over and meet the old limit.
 */
export const RESET_MARGIN_MS = 2 * 60_000
/** A stop this soon after the board told a chat to carry on came straight back, because the limit had not lifted. */
export const STRAIGHT_BACK_MS = 3 * 60_000

/**
 * How long a send back waits for the chat to take the owner's note before it
 * answers. BuildDog answers a send only when the chat's turn ends, which can
 * take as long as the work, so the board waits only long enough to hear a
 * refusal, such as a chat that cannot start again.
 */
export const SEND_WAIT_MS = 2_000

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A short, stable name for a board that surfaces and tags can carry. */
export function boardKey(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 12)
}

// Whether a change touched anything the launcher acts on, as opposed to its
// own bookkeeping (a launch mark, a limit wait) or a note.
function matters(before: Task | null, after: Task): boolean {
  if (!before) return true
  const pick = (task: Task) => [task.lane, task.holder?.agentId, task.start, task.archived, task.cli, task.model]
  return JSON.stringify(pick(before)) !== JSON.stringify(pick(after))
}

// Whether a change can change which pull requests the board watches: a pull
// request linked, a task entering or leaving Done or the archive, or a merge.
function watchMatters(before: Task | null, after: Task): boolean {
  const pullRequests = (task: Task) => task.links.filter((link) => link.kind === 'pull_request').map((link) => link.url)
  if (!before) return pullRequests(after).length > 0
  const pick = (task: Task) => [task.lane === 'done', task.archived, pullRequests(task), task.merged ?? []]
  return JSON.stringify(pick(before)) !== JSON.stringify(pick(after))
}

/** The order in which tasks' pull requests are watched when the app's limit does not let the board watch them all. */
const WATCH_ORDER: readonly Lane[] = ['in_progress', 'in_review', 'ready', 'triage']

export function createLauncher(deps: LauncherDeps) {
  const { engine, boards, chats } = deps
  const queue: Job[] = []
  const pending = new Map<string, Promise<void>>()
  let busy = false
  let started = false
  let stopped = false
  let wake: (() => void) | null = null
  let idle: Array<() => void> = []

  // Messages to chats that are on their way. BuildDog answers a send only
  // when the chat's turn ends, which can take as long as the work or wait on
  // an approval, so no send is awaited inside the queue: it would hold up
  // merges, stops, starts and every other chat's message behind one turn.
  // Each is started here instead, and what it changes on the board is
  // written when its answer comes.
  const inFlight = new Map<string, Promise<void>>()

  const dispatch = (key: string, work: () => Promise<void>): void => {
    if (inFlight.has(key)) return
    const running = work()
      .catch((error: unknown) => deps.log(`Sprint Engine could not finish sending a message to a chat: ${messageOf(error)}`))
      .finally(() => inFlight.delete(key))
    inFlight.set(key, running)
  }

  const enqueue = (job: Job): void => {
    if (stopped) return
    if (job.kind === 'pump' && queue.some((queued) => queued.kind === 'pump-all' || (queued.kind === 'pump' && queued.root === job.root))) return
    if (job.kind === 'pump-all' && queue.some((queued) => queued.kind === 'pump-all')) return
    if ((job.kind === 'working' || job.kind === 'watch' || job.kind === 'limits') && queue.some((queued) => queued.kind === job.kind)) return
    queue.push(job)
    const waking = wake
    wake = null
    waking?.()
  }

  const settleWaiters = (): void => {
    if (busy || queue.length > 0) return
    const waiting = idle
    idle = []
    for (const resolve of waiting) resolve()
  }

  const loop = async (): Promise<void> => {
    while (!stopped) {
      const job = queue.shift()
      if (!job) {
        settleWaiters()
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        continue
      }
      busy = true
      try {
        await run(job)
      } catch (error) {
        deps.log(`Sprint Engine could not finish a ${job.kind} job: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        busy = false
      }
    }
    settleWaiters()
  }

  const run = async (job: Job): Promise<void> => {
    if (job.kind === 'pump') return pump(job.root)
    if (job.kind === 'working') return tellWorking()
    if (job.kind === 'watch') return holdPullRequests()
    if (job.kind === 'limits') return deps.limits.refresh()
    if (job.kind === 'pump-all') {
      for (const root of await boards.all()) await pump(root)
      return
    }
    if (job.kind === 'catch-up') {
      for (const root of await boards.all()) {
        try {
          await catchUp(root)
        } catch (error) {
          deps.log(`Sprint Engine could not catch up a board after it started: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return
    }
    await mergedEverywhere(job.url)
  }

  const recordMerge = async (root: string, url: string): Promise<void> => {
    const { failed } = await engine.markMerged(root, url)
    for (const task of failed) deps.log(`Sprint Engine could not move task ${task.id} to Done after its merge: ${task.message}`)
  }

  const mergedEverywhere = async (url: string): Promise<void> => {
    // A board that cannot be reached must not keep the others from hearing the merge.
    for (const root of await boards.all()) {
      try {
        await recordMerge(root, url)
      } catch (error) {
        deps.log(`Sprint Engine could not record a merge on a board: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  // --- After a start: what happened while the app was closed --------------

  const catchUp = async (root: string): Promise<void> => {
    // A launch refused before the app closed may work now: an update can have
    // brought worktree support, or the owner can have chosen a CLI.
    await engine.clearFailedLaunches(root)
  }

  // --- Pull requests: which ones the app watches --------------------------
  //
  // The app's watch on a pull request does not outlive the worker, and a
  // merge while the app was closed is never sent as an event. So the worker
  // watches again, when it starts, every pull request of a task that is
  // neither Done nor archived. A watch answers first with where the pull
  // request stands, so one that merged in the meantime is recorded then. The
  // same list is held again after every change that can alter it and at
  // every minute's check: that lets go of the pull requests of tasks that
  // were done, archived or deleted, and asks again for those that the app's
  // limits refused before.

  // What each board wanted watched when it was last read, so that a board
  // that cannot be read keeps its pull requests watched while the others go on.
  const wantedBy = new Map<string, Array<{ url: string; rank: number; order: number }>>()
  const unreadable = new Set<string>()

  const holdPullRequests = async (): Promise<void> => {
    const wanted: Array<{ url: string; rank: number; order: number }> = []
    for (const root of await boards.all()) {
      try {
        const index = await engine.readIndex(root)
        const mine: Array<{ url: string; rank: number; order: number }> = []
        for (const row of index.rows) {
          if (row.archived || row.lane === 'done') continue
          for (const url of row.pullRequests) {
            if (row.merged?.includes(url)) continue
            mine.push({ url, rank: WATCH_ORDER.indexOf(row.lane), order: row.order })
          }
        }
        wantedBy.set(root, mine)
        unreadable.delete(root)
      } catch (error) {
        if (!unreadable.has(root)) {
          unreadable.add(root)
          deps.log(`Sprint Engine could not read a board to see which pull requests it links, so it keeps watching what it watched for that board: ${messageOf(error)}`)
        }
      }
      wanted.push(...(wantedBy.get(root) ?? []))
    }
    wanted.sort((a, b) => a.rank - b.rank || a.order - b.order)
    deps.pullRequests.hold(wanted.map((each) => each.url))
  }

  // --- Places: how many of the board's chats are working now ---------------

  // The chats that were seen with a session running during this worker's
  // run. One of them that has none now was stopped while the app was open;
  // after the app starts, every chat has none until it runs again.
  const seenLive = new Set<string>()

  /** The extension's chats as the app lists them now, by agent id. */
  const readChats = async (): Promise<Map<string, ModuleConversationSummary>> => {
    if (!chats) return new Map()
    const list = await chats.list()
    for (const chat of list) if (chat.status !== 'absent') seenLive.add(chat.agentId)
    return new Map(list.map((chat) => [chat.agentId, chat]))
  }

  const statusesOf = (summaries: Map<string, ModuleConversationSummary>): Map<string, ModuleConversationStatus | 'absent'> =>
    new Map([...summaries].map(([agentId, chat]) => [agentId, chat.status]))

  const statuses = async (): Promise<Map<string, ModuleConversationStatus | 'absent'>> => statusesOf(await readChats())

  // A chat counts while it works: one that holds a task, and one that the
  // owner took a task away from until its stop is confirmed.
  const countRunning = async (index: BoardIndex, known?: Map<string, ModuleConversationStatus | 'absent'>): Promise<number> => {
    const status = known ?? (await statuses())
    const working = new Set<string>()
    const isWorking = (agentId: string) => WORKING.has(status.get(agentId) ?? 'absent')
    for (const row of index.rows) {
      if (row.holder?.ownChat && isWorking(row.holder.agentId)) working.add(row.holder.agentId)
      // A chat that is being told to carry on after a limit takes its place again from the moment the message goes.
      if (row.holder?.ownChat && row.limitStop?.sending && !row.limitStop.outcome) working.add(row.holder.agentId)
      for (const chat of row.stopping ?? []) if (isWorking(chat.agentId)) working.add(chat.agentId)
    }
    const launching = index.rows.filter((row) => row.lane === 'ready' && launchIsActive(row)).length
    return working.size + launching
  }

  // The tasks that one of the board's chats is working on, or that a chat is
  // starting for: the cards that show a working mark.
  const workingOf = (index: BoardIndex, status: Map<string, ModuleConversationStatus | 'absent'>): string[] =>
    index.rows
      .filter(
        (row) =>
          !row.archived &&
          ((row.holder?.ownChat && WORKING.has(status.get(row.holder.agentId) ?? 'absent')) || (row.lane === 'ready' && launchIsActive(row))),
      )
      .map((row) => row.id)

  // The working tasks that each board's surfaces were last told of. A chat
  // that finishes a turn, resumes or fails changes no task, so no change
  // pushes `board.changed` for it; this does, when a card's mark would change.
  const toldWorking = new Map<string, string>()

  const tellWorking = async (): Promise<void> => {
    const status = await statuses()
    for (const root of await boards.all()) {
      const working = workingOf(await engine.readIndex(root), status).join(' ')
      if ((toldWorking.get(root) ?? '') === working) continue
      toldWorking.set(root, working)
      deps.emit('board.changed', { board: boardKey(root) })
    }
  }

  // --- Starting chats for Ready tasks ---------------------------------------

  /** The Ready tasks the board may start now, in the owner's order. */
  const startable = (index: BoardIndex, settings: BoardSettings, now: number): TaskRow[] =>
    index.rows
      .filter((row) => row.lane === 'ready' && !row.archived && !row.holder && !row.stopping?.length)
      .filter((row) => !launchIsActive(row) && !row.launch?.failed)
      .filter((row) => startIsDue(row.start, now))
      // A start rule is the owner's explicit wish for that task, so it holds
      // even when the board does not pick up Ready tasks by itself.
      .filter((row) => settings.pickUpReady || row.start !== undefined)
      .sort((a, b) => a.order - b.order)

  // --- Start times and plan limits ------------------------------------------
  //
  // A task that waits, for its start time or for a plan limit to reset, is
  // started by the same check as every other Ready task: through the locked
  // launch, within the number of agents at once, and never on a CLI and model
  // whose limit is reached. The worker runs that check when it hears a change
  // and every minute. It runs in the background, so it starts with the app
  // and checks at once: a time or a reset that passed while the app was
  // closed is caught as soon as it opens. A one-time scheduled agent would
  // survive a closed app too, but it starts its chat whether or not a place
  // is free and whether or not the limit really lifted.
  //
  // A task held by a limit stays in Ready with `limitWait` saying until when,
  // and starts once the reset has passed by RESET_MARGIN_MS and the limit is
  // lifted.

  const limitOf = (cli: string | undefined, model: string | undefined): LimitState =>
    cli ? deps.limits.current(cli, model) : UNKNOWN_LIMIT

  const sameWait = (a: LimitWait | undefined, b: Omit<LimitWait, 'since'> | null): boolean =>
    (a === undefined && b === null) ||
    (a !== undefined && b !== null && a.cli === b.cli && a.model === b.model && a.until === b.until)

  const waitFor = (cli: string, model: string | undefined, state: LimitState, now: number): LimitWait => ({
    cli,
    ...(model ? { model } : {}),
    until: state.resetsAt,
    since: now,
  })

  /** Records, on each task a chat is working on, whether that chat's limit is reached. */
  const refreshWorkingHolds = async (root: string, index: BoardIndex, now: number): Promise<void> => {
    for (const row of index.rows) {
      if (row.lane !== 'in_progress' || !row.holder?.cliId) continue
      const state = limitOf(row.holder.cliId, row.holder.model)
      const wanted = state.known && state.limited ? waitFor(row.holder.cliId, row.holder.model, state, now) : null
      if (sameWait(row.limitWait, wanted)) continue
      await engine.setLimitWait(root, row.id, wanted, 'in_progress')
    }
  }

  /**
   * Stops each chat that the owner took a task away from, unless it has
   * already stopped. A chat that is idle between turns is stopped too, so its
   * session cannot be resumed onto the task later. A chat that holds another
   * task on the board is not stopped, because that would end its work on
   * both: it is told that the owner took the named task away. A chat whose
   * stop failed keeps its place and is tried again at the next check.
   */
  const settleStopping = async (root: string, index: BoardIndex, status: Map<string, ModuleConversationStatus | 'absent'>) => {
    if (!chats) return
    for (const row of index.rows) {
      for (const chat of row.stopping ?? []) {
        const now = status.get(chat.agentId) ?? 'absent'
        if (!ENDED.has(now)) {
          const elsewhere = index.rows.some((other) => other.id !== row.id && other.holder?.agentId === chat.agentId)
          if (elsewhere) {
            const conversations = chats
            dispatch(`taken-away\n${chat.agentId}\n${row.id}\n${randomUUID()}`, async () => {
              const sent = await conversations.send(chat, { message: takenAwayPrompt(row.id) })
              if (!sent.ok) deps.log(`Sprint Engine could not tell a chat that task ${row.id} was taken away from it: ${sent.message}`)
            })
          } else {
            const stopped = await chats.stop(chat)
            if (!stopped.ok) {
              deps.log(`Sprint Engine could not stop the chat of task ${row.id}: ${stopped.message}`)
              continue
            }
            status.set(chat.agentId, 'stopped')
          }
        }
        await engine.clearStopping(root, row.id, chat.agentId)
      }
    }
  }

  // --- Chats that a plan limit stopped ---------------------------------------
  //
  // BuildDog's own resume of a chat that a limit stopped is off unless the
  // owner turns it on, so the board resumes its own chats. While the chat's
  // summary carries `usageLimit`, the board records the stop on the task, so
  // that it is remembered after the notice goes away at the reset and after
  // the app restarts. Once the limit for the chat's CLI and model has reset,
  // by the margin that a waiting start keeps too, the chat is sent one short
  // message to carry on, with a command id made from the stop, so it is sent
  // at most once for each stop. The board leaves the chat alone when BuildDog
  // has a resume scheduled for it, when it works again by itself, when
  // BuildDog's notice went away before the reset (the owner wrote to the chat
  // or dismissed the notice), when it is no longer running at the reset, and
  // when its task leaves In progress.

  // A chat that a limit stopped gives up its place among the number of
  // agents at once. Its resume is a start like any other: it waits for a free
  // place, and it goes ahead of the Ready tasks that would start a new chat.
  // While it waits, its card says so. Answers how many places are taken
  // once the resumes that went ahead are counted.
  //
  // One chat can hold more than one task. Each task records the stop, but
  // the chat gets one message for each stop, which names every task that it
  // holds, and the outcome is written on all of them.
  const resumeAfterLimits = async (
    root: string,
    index: BoardIndex,
    seen: Map<string, ModuleConversationSummary>,
    now: number,
    places: { running: number; max: number },
  ): Promise<number> => {
    let running = places.running
    if (!chats) return running
    type Group = { holder: { workspaceId: string; agentId: string }; stop: LimitStop; rows: TaskRow[] }
    const groupOf = (groups: Map<string, Group>, key: string, holder: Group['holder'], stop: LimitStop, row: TaskRow) => {
      const group = groups.get(key) ?? { holder, stop, rows: [] }
      group.rows.push(row)
      groups.set(key, group)
    }
    const onTheirWay = new Map<string, Group>()
    const due = new Map<string, Group>()
    for (const row of index.rows) {
      const holder = row.holder
      if (row.lane !== 'in_progress' || row.archived || !holder?.ownChat) continue
      const chat = seen.get(holder.agentId)
      const notice = chat?.usageLimit
      const known = row.limitStop?.agentId === holder.agentId ? row.limitStop : undefined
      // While a message to carry on is on its way, a new stop waits for its
      // answer, so that the stop is known to have come during that turn.
      if (chat && notice && known?.hitAt !== notice.hitAt && !known?.sending) {
        // BuildDog resumes this one itself, or its resume was refused.
        if (notice.resumeAt !== null || notice.failure) continue
        const model = chat.modelId || holder.model
        // BuildDog answers the message only when the turn ends, so the time
        // of that answer says nothing about how long the chat worked. A stop
        // soon after the board sent its message means the limit had not
        // really lifted, but a later one is an ordinary stop.
        const bounced =
          known?.outcome === 'resumed' && known.sentAt !== undefined && notice.hitAt >= known.sentAt && notice.hitAt - known.sentAt <= STRAIGHT_BACK_MS
        const stop: LimitStop = {
          agentId: holder.agentId,
          cli: notice.cli,
          ...(model ? { model } : {}),
          hitAt: notice.hitAt,
          resetsAt: notice.resetsAt,
          ...(bounced ? { afterResume: true as const } : {}),
        }
        await engine.setLimitStop(root, row.id, stop)
        continue
      }
      // After the app starts, a chat is listed only once its workspace has
      // loaded, so one that is not listed is waited for, not given up on.
      if (!known || known.outcome || !chat) continue
      if (known.sending) {
        // The message to carry on is on its way. One that a restart cut short
        // is sent again with its own command id, which BuildDog answers from
        // its receipt, so the chat never gets it twice.
        groupOf(onTheirWay, known.sending, holder, known, row)
        continue
      }
      const end = (outcome: NonNullable<LimitStop['outcome']>, text?: string) => engine.setLimitStop(root, row.id, { ...known, outcome }, text)
      const status = chat.status
      const state = limitOf(known.cli, known.model)
      // A reading of the limits since the stop that shows the limit lifted.
      const lifted = state.known && !state.limited && state.observedAt !== null && state.observedAt > known.hitAt
      // BuildDog's notice goes away before the reset when the owner writes to
      // the chat or dismisses the notice, and the board cannot tell which, or
      // whether something else took it away. Either way the chat is the
      // owner's to carry on, and the log says why the board left it alone.
      const beforeReset = known.resetsAt !== null ? now < known.resetsAt : !lifted
      if (!notice && beforeReset) {
        await end('carried_on', 'BuildDog’s notice that a plan limit stopped the chat of this task went away before the limit reset, so the board left the chat alone.')
        continue
      }
      // BuildDog resumes it itself, or the chat works again with the notice
      // gone. A chat that works while the same notice is still on it has not
      // carried on from the stop, so it is resumed after the reset as usual.
      if ((notice && (notice.resumeAt !== null || notice.failure)) || (!notice && WORKING.has(status))) {
        await end('carried_on')
        continue
      }
      const until = known.heldUntil ?? known.resetsAt
      if (state.known && state.limited) {
        // A later window holds it back too, such as a weekly limit behind the
        // session one: wait for that one. A resume that waited for a place
        // now waits for the limit instead, so its card stops saying so.
        const later = state.resetsAt !== null && (until === null || state.resetsAt > until)
        if (later || known.waitsForAgent) {
          const { waitsForAgent: _waited, ...rest } = known
          await engine.setLimitStop(root, row.id, { ...rest, ...(later && state.resetsAt !== null ? { heldUntil: state.resetsAt } : {}) })
        }
        continue
      }
      // A stop that said no reset time, and one that came straight back after
      // the board's own resume, are resumed only once a reading of the limits
      // that is newer than the stop shows the limit lifted. The clock alone
      // would resume them a few minutes after the stop, again and again,
      // while the plan still refused turns.
      const timed = until === null || now >= until + RESET_MARGIN_MS
      const reset = until === null || known.afterResume ? lifted && timed : timed
      if (!reset) continue
      // The board cannot tell why a chat ended, only that it is no longer
      // running now that the limit has reset: then it is not brought back.
      if (status === 'stopped' || status === 'failed' || (status === 'absent' && seenLive.has(holder.agentId))) {
        await end('stopped', 'A plan limit stopped the chat of this task, and the chat was no longer running when the limit reset, so the board did not tell it to carry on.')
        continue
      }
      groupOf(due, `${holder.agentId}\n${known.hitAt}`, holder, known, row)
    }
    for (const [commandId, group] of onTheirWay) {
      dispatchResume(root, group.rows.map((row) => row.id), group.holder, group.stop, commandId)
    }
    for (const group of due.values()) {
      if (running >= places.max) {
        for (const row of group.rows) {
          const known = row.limitStop
          if (known && !known.waitsForAgent) await engine.setLimitStop(root, row.id, { ...known, waitsForAgent: true })
        }
        continue
      }
      // The resume is marked as on its way before the message goes, so that
      // it is sent once, and its outcome is written when BuildDog answers.
      const commandId = resumeCommandId(root, group.holder, group.stop.hitAt)
      const claimed: string[] = []
      for (const row of group.rows) {
        if ((await engine.claimResume(root, row.id, group.stop, commandId))?.limitStop?.sending === commandId) claimed.push(row.id)
      }
      if (claimed.length === 0) continue
      running += 1
      dispatchResume(root, claimed, group.holder, group.stop, commandId)
    }
    return running
  }

  /** The command id of the one message that tells a chat to carry on after one stop. */
  const resumeCommandId = (root: string, chat: { workspaceId: string; agentId: string }, hitAt: number): string =>
    `sprint-resume-${boardKey(root)}-${createHash('sha256').update(`${chat.workspaceId}\n${chat.agentId}`).digest('hex').slice(0, 12)}-${hitAt}`

  /** Sends a chat the message to carry on with its tasks, outside the queue, and records the outcome on each when BuildDog answers. */
  const dispatchResume = (root: string, ids: string[], holder: { workspaceId: string; agentId: string }, stop: LimitStop, commandId: string): void => {
    if (!chats) return
    const conversations = chats
    dispatch(commandId, async () => {
      let sent: { ok: true } | { ok: false; message: string }
      try {
        sent = await conversations.send({ workspaceId: holder.workspaceId, agentId: holder.agentId }, { message: limitResumePrompt(ids), commandId })
      } catch (error) {
        sent = { ok: false, message: messageOf(error) }
      }
      for (const id of ids) {
        if (sent.ok) {
          await engine.finishResume(root, id, stop, 'resumed', 'A plan limit stopped the chat of this task. The limit has reset, so the board told the chat to carry on.')
        } else {
          await engine.finishResume(root, id, stop, 'failed', `A plan limit stopped the chat of this task. The limit has reset, but the board could not tell the chat to carry on: ${sent.message}`)
        }
      }
      // The turn has ended: a stop that came during it can be recorded now.
      enqueue({ kind: 'pump', root })
    })
  }

  const pump = async (root: string): Promise<void> => {
    if (!chats) return
    // Nothing starts on a limit that the board has not read yet.
    await deps.limits.ready()
    const now = deps.now()
    const settings = await engine.settings(root)
    let index = await engine.readIndex(root)
    const seen = await readChats()
    const status = statusesOf(seen)
    await settleStopping(root, index, status)
    const cutShort = index.rows.filter((row) => row.lane === 'ready' && !row.holder && !row.archived && launchIsActive(row))
    for (const row of cutShort) await resume(root, row, settings, index.homeWorkspaceId)
    // A replay may have started a chat or dropped its reservation: decide on what is stored now.
    if (cutShort.length > 0) index = await engine.readIndex(root)
    await refreshWorkingHolds(root, index, now)
    const resumed = await resumeAfterLimits(root, index, seen, now, { running: await countRunning(index, status), max: settings.maxAgents })
    const candidates = startable(index, settings, now)
    if (candidates.length === 0) return
    // An older BuildDog ignores the worktree and starts every chat in the
    // same checkout, where the board's chats would work over each other.
    if (!deps.supports('conversation-worktrees')) {
      for (const row of candidates) {
        await engine.refuseLaunch(root, row.id, 'This BuildDog is too old to start a chat in a worktree of its own, so the board does not start chats by itself. Update BuildDog.')
      }
      return
    }
    let running = resumed
    for (const row of candidates) {
      if (running >= settings.maxAgents) break
      // A task held by a limit waits for the reset and the margin after it.
      if (row.limitWait?.until != null && now < row.limitWait.until + RESET_MARGIN_MS) continue
      const cli = row.cli ?? settings.cli
      const model = row.model ?? settings.model
      if (!cli) {
        await engine.refuseLaunch(root, row.id, 'Neither the task nor the board names a CLI, so the board cannot check its plan limit. Choose a CLI for the task, or a default CLI for the board.')
        continue
      }
      const state = limitOf(cli, model)
      if (state.known && state.limited) {
        const wait = waitFor(cli, model, state, now)
        if (!sameWait(row.limitWait, wait)) await engine.setLimitWait(root, row.id, wait, 'ready')
        continue
      }
      if (await launch(root, row, settings, index.homeWorkspaceId)) running += 1
    }
  }

  const launch = async (root: string, row: TaskRow, settings: BoardSettings, home: string | undefined): Promise<boolean> => {
    if (!chats) return false
    const workspaceId = await boards.workspaceFor(root, home)
    if (!workspaceId) {
      deps.log('Sprint Engine is waiting for a workspace of the project to open before it starts a chat.')
      return false
    }
    // A fresh id per attempt: BuildDog answers a reused id with the first
    // attempt's result, which after a failure would be the failure again.
    const commandId = `sprint-${boardKey(root)}-${row.id}-${randomUUID()}`
    const task = await engine.markLaunching(root, row.id, commandId)
    if (!task) return false
    await track(root, task.id, startChat(root, task, settings, workspaceId, commandId))
    return true
  }

  /**
   * Finishes a launch that a restart cut short. BuildDog answers a reused
   * command id with the first attempt's result, so calling create again with
   * the stored id either finds the chat that the first attempt started or
   * starts it now, and never starts a second one.
   */
  const resume = async (root: string, row: TaskRow, settings: BoardSettings, home: string | undefined): Promise<void> => {
    if (!chats || !row.launch || pending.has(`${root}\n${row.id}`)) return
    const workspaceId = await boards.workspaceFor(root, home)
    if (!workspaceId) return
    const commandId = row.launch.commandId
    const task = await engine.confirmLaunch(root, row.id, commandId, (current, now) => {
      if (!deps.supports('conversation-worktrees')) return false
      const cli = current.cli ?? now.cli
      const state = limitOf(cli, current.model ?? now.model)
      return !(state.known && state.limited)
    })
    if (!task) return
    await track(root, task.id, startChat(root, task, settings, workspaceId, commandId))
  }

  const track = async (root: string, id: string, work: Promise<void>): Promise<void> => {
    const key = `${root}\n${id}`
    pending.set(key, work)
    try {
      await work
    } finally {
      pending.delete(key)
    }
  }

  const startChat = async (root: string, task: Task, settings: BoardSettings, workspaceId: string, commandId: string): Promise<void> => {
    if (!chats) return
    const cli = task.cli ?? settings.cli
    const model = task.model ?? settings.model
    let result: Awaited<ReturnType<ModuleConversationService['create']>>
    try {
      result = await chats.create({
        workspaceId,
        prompt: takePrompt(task),
        name: chatName(task),
        commandId,
        worktree: { name: `sprint-${task.id}` },
        ...(cli ? { cli } : {}),
        ...(model ? { model } : {}),
      })
    } catch (error) {
      result = { ok: false, code: 'conversation_start_failed', message: error instanceof Error ? error.message : String(error) }
    }
    if (!result.ok) {
      await gone(engine.launchFailed(root, task.id, commandId, result.message))
      return
    }
    const conversation = result.conversation
    const holder: Holder = {
      workspaceId: conversation.workspaceId,
      agentId: conversation.agentId,
      cliId: conversation.cli,
      ...(conversation.modelId ? { model: conversation.modelId } : {}),
      ownChat: true,
      since: deps.now(),
    }
    // The task moved, was archived or was deleted while the chat was starting:
    // the chat has nothing to do, and nothing else would ever stop it.
    const assigned = await gone(engine.assignLaunched(root, task.id, holder, commandId))
    if (!assigned) await chats.stop({ workspaceId: conversation.workspaceId, agentId: conversation.agentId })
  }

  /** The answer of a change to a task, or null when the task no longer exists. */
  const gone = async <T>(work: Promise<T>): Promise<T | null> => {
    try {
      return await work
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'not_found') return null
      throw error
    }
  }

  return {
    /** Starts the queue and the board's listeners. Call it once, from `activate`. */
    start(): void {
      if (started) return
      started = true
      void loop()
      enqueue({ kind: 'catch-up' })
      enqueue({ kind: 'watch' })
      enqueue({ kind: 'pump-all' })
    },

    stop(): void {
      stopped = true
      const waking = wake
      wake = null
      waking?.()
    },

    /** Resolves once every queued job has run. For tests and shutdown. */
    settled(): Promise<void> {
      if (!busy && queue.length === 0) return Promise.resolve()
      return new Promise((resolve) => idle.push(resolve))
    },

    /** Waits for every message on its way to be answered; true when there were any. For tests. */
    async sendsSettled(): Promise<boolean> {
      if (inFlight.size === 0) return false
      await Promise.allSettled([...inFlight.values()])
      return true
    },

    /** Hears every change the engine made. */
    committed(commits: Commit[]): void {
      const roots = new Set<string>()
      for (const commit of commits) {
        roots.add(commit.root)
        const { before, after } = commit
        // A pull request that a task links anew is asked about again, even one that closed.
        for (const link of after.links) {
          if (link.kind !== 'pull_request') continue
          if (before?.links.some((known) => known.kind === 'pull_request' && normaliseUrl(known.url) === normaliseUrl(link.url))) continue
          deps.pullRequests.relinked(normaliseUrl(link.url))
        }
        if (watchMatters(before, after)) enqueue({ kind: 'watch' })
        const moved = matters(before, after) && (after.lane === 'ready' || before?.lane === 'ready' || before?.lane === 'in_progress')
        if (moved || after.stopping?.length) {
          enqueue({ kind: 'pump', root: commit.root })
        }
      }
      for (const root of roots) deps.emit('board.changed', { board: boardKey(root) })
    },

    /** Something about the extension's chats changed: a place may have come free, and a card's working mark may change. */
    chatsChanged(): void {
      enqueue({ kind: 'pump-all' })
      enqueue({ kind: 'working' })
    },

    /** A plan limit changed: tasks may start, or must wait. */
    limitsChanged(): void {
      enqueue({ kind: 'pump-all' })
    },

    /** The regular check: start times, limit resets, tasks that may start now, and pull requests to watch. */
    tick(): void {
      enqueue({ kind: 'limits' })
      enqueue({ kind: 'pump-all' })
      enqueue({ kind: 'watch' })
    },

    pump(root: string): void {
      enqueue({ kind: 'pump', root })
    },

    merged(url: string): void {
      enqueue({ kind: 'merged', url })
    },

    /**
     * A pull request closed without a merge, or opened again. Nothing on the
     * board changes, but a task's detail shows the pull request's state, so
     * each board that watches it tells its surfaces to read again.
     */
    pullRequestChanged(url: string): void {
      for (const [root, wanted] of wantedBy) {
        if (wanted.some((each) => each.url === url)) deps.emit('board.changed', { board: boardKey(root) })
      }
    },

    /** Waits for a chat the board is starting for this task. */
    async beforeTake(root: string, id: string): Promise<void> {
      await pending.get(`${root}\n${id}`)?.catch(() => {})
    },

    /** Whether the extension started this chat, and its model. */
    async chatInfo(agentId: string | undefined): Promise<{ ownChat: boolean; model?: string }> {
      if (!chats || !agentId) return { ownChat: false }
      const chat = (await chats.list()).find((known) => known.agentId === agentId)
      if (!chat) return { ownChat: false }
      return { ownChat: true, ...(chat.modelId ? { model: chat.modelId } : {}) }
    },

    /** The name of a chat that the extension started, for the task's detail; none for any other chat. */
    async chatName(agentId: string): Promise<string | undefined> {
      if (!chats) return undefined
      try {
        return (await chats.list()).find((known) => known.agentId === agentId)?.name || undefined
      } catch {
        return undefined
      }
    },

    /**
     * How many of the board's chats are working now, and the tasks that one
     * of them is working on or starting, for a card's working mark. Only the
     * chats that the extension started can be seen, so a task that one of the
     * owner's own chats holds is never listed.
     */
    async activity(root: string): Promise<{ running: number; working: string[] }> {
      const [index, status] = await Promise.all([engine.readIndex(root), statuses()])
      // Only the push advances what the board's surfaces were last told: a
      // read by one panel must not keep the others from hearing a change.
      const working = workingOf(index, status)
      return { running: await countRunning(index, status), working }
    },

    /**
     * Sends a task back from review with the owner's note, and sends the note
     * to the chat that holds it when the extension started that chat. A chat
     * the extension did not start cannot be sent messages: the note stays in
     * the task's log, where the agent reads it on its next sprint_get.
     */
    async sendBack(root: string, id: string, note: string, commandId?: string): Promise<SendBackResult> {
      const task = await engine.sendBack(root, id, note)
      const holder = task.holder
      if (!holder) {
        return { task, delivered: false, reason: 'No chat holds this task, so it went back to Ready with the note in its log.' }
      }
      if (!holder.ownChat || !chats) {
        return {
          task,
          delivered: false,
          reason: 'Sprint Engine did not start the chat that holds this task, so it cannot send that chat a message. The note is in the task’s log, and the agent reads it the next time it calls sprint_get.',
        }
      }
      // BuildDog answers the send when the chat's turn ends. The owner's call
      // waits only long enough to hear a refusal; a send that is still going
      // then has been taken by the chat, and its answer comes in later.
      const sending = chats.send(
        { workspaceId: holder.workspaceId, agentId: holder.agentId },
        { message: sendBackPrompt(task, note), ...(commandId ? { commandId } : {}) },
      )
      const key = `send-back\n${holder.agentId}\n${task.id}\n${randomUUID()}`
      const answered = sending.then(
        (sent) => sent,
        (error: unknown) => ({ ok: false as const, message: messageOf(error) }),
      )
      dispatch(key, async () => {
        const sent = await answered
        if (!sent.ok) deps.log(`Sprint Engine could not send the owner's note on task ${task.id} to its chat: ${sent.message}`)
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      const early = await Promise.race([
        answered,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), deps.sendWait ?? SEND_WAIT_MS)
        }),
      ])
      clearTimeout(timer)
      if (early && !early.ok) {
        return { task, delivered: false, reason: `The note is in the task’s log, but the chat could not be sent it: ${early.message}` }
      }
      return { task, delivered: true }
    },
  }
}

export type Launcher = ReturnType<typeof createLauncher>
