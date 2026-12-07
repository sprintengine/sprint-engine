// What the board does by itself: it starts chats for Ready tasks, keeps to
// the number of agents at once, schedules tasks that wait for a start time,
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
  ModuleScheduledAgentsService,
  ScheduledAgentDraft,
} from '@builddog/extension-sdk'

import type { Boards } from './boards'
import { type Commit, type Engine, launchIsActive, startIsDue } from './engine'
import type { BoardIndex, BoardSettings, Holder, LimitWait, Task, TaskRow } from './model'
import { chatName, sendBackPrompt, takePrompt } from './prompt'
import { type LimitSource, type LimitState, type PullRequestSource, UNKNOWN_LIMIT } from './sources'

/** The statuses of a chat that is doing work, and so takes one of the board's places. */
const WORKING = new Set<ModuleConversationStatus | 'absent'>(['starting', 'active', 'awaiting_approval'])

export type LauncherDeps = {
  engine: Engine
  boards: Boards
  chats: ModuleConversationService | null
  schedules: ModuleScheduledAgentsService | null
  pullRequests: PullRequestSource
  limits: LimitSource
  now: () => number
  emit: (topic: string, payload: unknown) => void
  log: (message: string) => void
  /** The zone a scheduled agent's cron is read in. */
  timezone: string
}

export type SendBackResult = { task: Task; delivered: boolean; reason?: string }

type Job =
  | { kind: 'pump'; root: string }
  | { kind: 'pump-all' }
  | { kind: 'schedule'; commit: Commit }
  | { kind: 'merged'; url: string }

/**
 * How long after a plan limit's reset a waiting task starts, so that it does
 * not start on the minute the window turns over and meet the old limit.
 */
export const RESET_MARGIN_MS = 2 * 60_000

/** A short, stable name for a board that surfaces and tags can carry. */
export function boardKey(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 12)
}

/** The five-field cron that names the minute of `at` in `timezone`. */
export function cronAt(at: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    minute: 'numeric',
    hour: 'numeric',
    day: 'numeric',
    month: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(at))
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return `${part('minute')} ${part('hour')} ${part('day')} ${part('month')} *`
}

// Whether a change touched anything the launcher acts on, as opposed to its
// own bookkeeping (a launch mark, a limit wait) or a note.
function matters(before: Task | null, after: Task): boolean {
  if (!before) return true
  const pick = (task: Task) => [task.lane, task.holder?.agentId, task.start, task.archived, task.cli, task.model]
  return JSON.stringify(pick(before)) !== JSON.stringify(pick(after))
}

const startAt = (task: Task | null): number | undefined => (task?.start?.kind === 'at' ? task.start.at : undefined)
const scheduleOf = (task: Task | null): string | undefined =>
  task?.start?.kind === 'at' ? task.start.scheduleId : undefined

export function createLauncher(deps: LauncherDeps) {
  const { engine, boards, chats, schedules } = deps
  const queue: Job[] = []
  const pending = new Map<string, Promise<void>>()
  let busy = false
  let started = false
  let stopped = false
  let wake: (() => void) | null = null
  let idle: Array<() => void> = []

  const enqueue = (job: Job): void => {
    if (stopped) return
    if (job.kind === 'pump' && queue.some((queued) => queued.kind === 'pump-all' || (queued.kind === 'pump' && queued.root === job.root))) return
    if (job.kind === 'pump-all' && queue.some((queued) => queued.kind === 'pump-all')) return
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
    if (job.kind === 'pump-all') {
      for (const root of await boards.all()) await pump(root)
      return
    }
    if (job.kind === 'schedule') return syncSchedule(job.commit)
    for (const root of await boards.all()) await engine.markMerged(root, job.url)
  }

  // --- Places: how many of the board's chats are working now ---------------

  const statuses = async (): Promise<Map<string, ModuleConversationStatus | 'absent'>> => {
    if (!chats) return new Map()
    const list = await chats.list()
    return new Map(list.map((chat) => [chat.agentId, chat.status]))
  }

  const countRunning = async (index: BoardIndex, now: number): Promise<number> => {
    const status = await statuses()
    const working = new Set<string>()
    for (const row of index.rows) {
      if (row.holder?.ownChat && WORKING.has(status.get(row.holder.agentId) ?? 'absent')) working.add(row.holder.agentId)
    }
    const launching = index.rows.filter((row) => row.lane === 'ready' && launchIsActive(row, now)).length
    return working.size + launching
  }

  // --- Starting chats for Ready tasks ---------------------------------------

  /** The Ready tasks the board may start now, in the owner's order. */
  const startable = (index: BoardIndex, settings: BoardSettings, now: number): TaskRow[] =>
    index.rows
      .filter((row) => row.lane === 'ready' && !row.archived && !row.holder)
      .filter((row) => !launchIsActive(row, now) && !row.launch?.failed)
      // A task with a start time and a schedule is started by its schedule.
      .filter((row) => !(row.start?.kind === 'at' && row.start.scheduleId))
      .filter((row) => startIsDue(row.start, now))
      // A start rule is the owner's explicit wish for that task, so it holds
      // even when the board does not pick up Ready tasks by itself.
      .filter((row) => settings.pickUpReady || row.start !== undefined)
      .sort((a, b) => a.order - b.order)

  // --- Plan limits ----------------------------------------------------------
  //
  // The board never starts a chat on a CLI and model whose limit is reached.
  // The task stays in Ready with `limitWait` saying until when, and starts
  // once the reset has passed by RESET_MARGIN_MS and the limit is lifted,
  // still within the number of agents at once. The worker hears limit changes
  // and checks every minute; because it runs in the background, it starts
  // with the app and checks at once, so a reset that passed while the app was
  // closed is caught at start-up. A one-time scheduled agent per waiting task
  // was the other choice, but it would start its chat whether or not a place
  // is free and whether or not the limit really lifted.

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
      await engine.setLimitWait(root, row.id, wanted)
    }
  }

  const pump = async (root: string): Promise<void> => {
    if (!chats) return
    const now = deps.now()
    const [settings, index] = await Promise.all([engine.settings(root), engine.readIndex(root)])
    await refreshWorkingHolds(root, index, now)
    const candidates = startable(index, settings, now)
    if (candidates.length === 0) return
    let running = await countRunning(index, now)
    for (const row of candidates) {
      if (running >= settings.maxAgents) break
      // A task held by a limit waits for the reset and the margin after it.
      if (row.limitWait?.until != null && now < row.limitWait.until + RESET_MARGIN_MS) continue
      const cli = row.cli ?? settings.cli
      const model = row.model ?? settings.model
      const state = limitOf(cli, model)
      if (cli && state.known && state.limited) {
        const wait = waitFor(cli, model, state, now)
        if (!sameWait(row.limitWait, wait)) await engine.setLimitWait(root, row.id, wait)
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
    const cli = task.cli ?? settings.cli
    const model = task.model ?? settings.model
    const work = (async () => {
      const result = await chats.create({
        workspaceId,
        prompt: takePrompt(task),
        name: chatName(task),
        commandId,
        worktree: { name: `sprint-${task.id}` },
        ...(cli ? { cli } : {}),
        ...(model ? { model } : {}),
      })
      if (!result.ok) {
        await engine.launchFailed(root, task.id, commandId, result.message)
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
      const assigned = await engine.assignLaunched(root, task.id, holder, commandId)
      // The task moved while the chat was starting: the chat has nothing to do.
      if (!assigned) await chats.stop({ workspaceId: conversation.workspaceId, agentId: conversation.agentId })
    })()
    const key = `${root}\n${task.id}`
    pending.set(key, work)
    try {
      await work
    } finally {
      pending.delete(key)
    }
    return true
  }

  // --- Start times: one-time scheduled agents --------------------------------

  const syncSchedule = async (commit: Commit): Promise<void> => {
    if (!schedules) return
    const { root, before, after } = commit
    const old = scheduleOf(before)
    if (old && old !== scheduleOf(after)) await schedules.remove(old)
    const task = await engine.get(root, after.id)
    const at = startAt(task)
    const scheduleId = scheduleOf(task)
    const wanted = at !== undefined && at > deps.now() && task.lane === 'ready' && !task.archived && !task.holder
    if (!wanted) {
      if (scheduleId && at !== undefined) {
        await schedules.remove(scheduleId)
        await engine.setScheduleId(root, task.id, at, undefined)
      }
      return
    }
    if (scheduleId || at === undefined) return
    const settings = await engine.settings(root)
    const cli = task.cli ?? settings.cli
    if (!cli) {
      await engine.note(
        root,
        task.id,
        'Sprint Engine could not schedule this task because no CLI is chosen for it or for the board. It starts with the next free agent once its time comes, while BuildDog is open.',
        { kind: 'engine' },
      )
      return
    }
    const draft: ScheduledAgentDraft = {
      name: chatName(task),
      tag: `${boardKey(root)}:${task.id}`,
      prompt: takePrompt(task),
      schedule: { cron: cronAt(at, deps.timezone), timezone: deps.timezone, once: at },
      folderPath: root,
      hostId: null,
      cli,
      cliModel: task.model ?? settings.model ?? null,
      permissionPreset: null,
      skills: [],
      mcpServers: [],
      worktree: { name: `sprint-${task.id}` },
    }
    const created = await schedules.create(draft)
    if (!created.ok) {
      await engine.note(root, task.id, `Sprint Engine could not schedule this task: ${created.message}`, { kind: 'engine' })
      return
    }
    const recorded = await engine.setScheduleId(root, task.id, at, created.agent.id)
    if (!recorded) await schedules.remove(created.agent.id)
  }

  return {
    /** Starts the queue and the board's listeners. Call it once, from `activate`. */
    start(): void {
      if (started) return
      started = true
      void loop()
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

    /** Hears every change the engine made. */
    committed(commits: Commit[]): void {
      const roots = new Set<string>()
      for (const commit of commits) {
        roots.add(commit.root)
        const { before, after } = commit
        for (const link of after.links) {
          if (link.kind !== 'pull_request') continue
          if (before?.links.some((known) => known.url === link.url && known.kind === 'pull_request')) continue
          deps.pullRequests.watch(link.url, after.holder?.workspaceId)
        }
        const timed = startAt(before) !== undefined || startAt(after) !== undefined
        if (timed && (matters(before, after) || scheduleOf(before) !== scheduleOf(after))) enqueue({ kind: 'schedule', commit })
        if (matters(before, after) && (after.lane === 'ready' || before?.lane === 'ready' || before?.lane === 'in_progress')) {
          enqueue({ kind: 'pump', root: commit.root })
        }
      }
      for (const root of roots) deps.emit('board.changed', { board: boardKey(root) })
    },

    /** Something about the extension's chats changed: a place may have come free. */
    chatsChanged(): void {
      enqueue({ kind: 'pump-all' })
    },

    /** A plan limit changed: tasks may start, or must wait. */
    limitsChanged(): void {
      enqueue({ kind: 'pump-all' })
    },

    /** The regular check: start times without a schedule, limit resets, and tasks that may start now. */
    tick(): void {
      enqueue({ kind: 'pump-all' })
    },

    pump(root: string): void {
      enqueue({ kind: 'pump', root })
    },

    merged(url: string): void {
      enqueue({ kind: 'merged', url })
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

    /** How many of the board's chats are working now. */
    async running(root: string): Promise<number> {
      return countRunning(await engine.readIndex(root), deps.now())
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
      const sent = await chats.send(
        { workspaceId: holder.workspaceId, agentId: holder.agentId },
        { message: sendBackPrompt(task, note), ...(commandId ? { commandId } : {}) },
      )
      if (!sent.ok) {
        return { task, delivered: false, reason: `The note is in the task’s log, but the chat could not be sent it: ${sent.message}` }
      }
      return { task, delivered: true }
    },
  }
}

export type Launcher = ReturnType<typeof createLauncher>
