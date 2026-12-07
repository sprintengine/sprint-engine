// The worker. BuildDog loads this file in a Node process of its own and calls
// `activate` with a `studio` for this extension.
//
// The worker runs in the background (`background: true` in extension.json).
// The board has to hear things that no call carries: a chat it started
// finishing its turn, which frees a place for the next Ready task; a pull
// request merging; a plan limit resetting. An on-demand worker is stopped
// after five idle minutes and its listeners stop with it, so those would be
// missed until the next tool call. The other way to hear chats finish is the
// `agent.status.changed` event, which needs `conversation:read`, a permission
// to read every chat on the machine; a background worker needs no more than
// the chats it started.

import {
  getConversationService,
  getModuleStorage,
  getScheduledAgentsService,
  type MainHost,
  WorkspaceContextToken,
} from '@builddog/extension-sdk'

import { createBoards } from './boards'
import { createEngine } from './engine'
import { createLauncher, type Launcher } from './launcher'
import { createMethods } from './methods'
import { createSources, type LimitSource, type PullRequestSource } from './sources'
import { createTools } from './tools'

/** How often the worker checks for tasks that may start now: start times and limit resets. */
export const TICK_MS = 60_000

export type WorkerOptions = {
  now?: () => number
  sources?: { pullRequests: PullRequestSource; limits: LimitSource }
  /** False leaves out the regular check, for tests that call `tick` themselves. */
  ticking?: boolean
  timezone?: string
  /** How a folder is mapped to its project; tests stand in for git worktrees. */
  projectOf?: (folder: string) => string
}

export function createWorker(studio: MainHost, options: WorkerOptions = {}) {
  const now = options.now ?? (() => Date.now())
  const storage = getModuleStorage(studio)
  let launcher: Launcher | null = null
  const engine = createEngine({ storage, now, committed: (commits) => launcher?.committed(commits) })
  const boards = createBoards(storage, studio.getService(WorkspaceContextToken), options.projectOf)
  const sources = options.sources ?? createSources(studio)
  const chats = studio.supports('conversations') ? getConversationService(studio) : null
  const schedules = studio.supports('scheduled-agents') ? getScheduledAgentsService(studio) : null

  launcher = createLauncher({
    engine,
    boards,
    chats,
    schedules,
    pullRequests: sources.pullRequests,
    limits: sources.limits,
    now,
    emit: (topic, payload) => studio.emit(topic, payload),
    log: (message) => console.warn(message),
    timezone: options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
  const board = launcher

  studio.registerMcpTools(
    createTools({
      engine,
      boards,
      chatInfo: (agentId) => board.chatInfo(agentId),
      beforeTake: (root, id) => board.beforeTake(root, id),
    }),
  )

  studio.registerMethods(
    createMethods({ engine, boards, launcher: board, limits: sources.limits, now, emit: (topic, payload) => studio.emit(topic, payload) }),
  )

  // Everything below is the worker's own background work: the queue, the
  // listeners and the regular check all start here, in `activate`.
  board.start()
  const stops: Array<() => void> = []
  if (chats) stops.push(chats.watch(undefined, () => board.chatsChanged()))
  stops.push(sources.pullRequests.onMerged((merged) => board.merged(merged.url)))
  stops.push(sources.limits.onChange(() => board.limitsChanged()))
  if (options.ticking !== false) {
    const timer = setInterval(() => board.tick(), TICK_MS)
    timer.unref?.()
    stops.push(() => clearInterval(timer))
  }
  studio.onShutdownBegin(() => {
    for (const stop of stops) stop()
    board.stop()
  })

  return { engine, boards, launcher: board }
}

export function activate(studio: MainHost): void {
  createWorker(studio)
}
