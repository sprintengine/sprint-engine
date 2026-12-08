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
  type MainHost,
  WorkspaceContextToken,
} from '@builddog/extension-sdk'

import { createEngine } from './engine'
import { createLauncher, type Launcher } from './launcher'
import { createOwner } from './owner'
import { type BoardPanel, createBoardPanel } from './panel'
import { createProjects } from './projects'
import { createSources, type Sources } from './sources'
import { createTools } from './tools'

/** How often the worker checks for tasks that may start now: start times and limit resets. */
export const TICK_MS = 60_000

export type WorkerOptions = {
  now?: () => number
  /** Sources to use in place of the app's services, for tests that stand in for one of them. */
  sources?: Partial<Sources>
  /** False leaves out the regular check, for tests that call `tick` themselves. */
  ticking?: boolean
  /** How long a send back waits for the chat to take the note (ms); tests make it short. */
  sendWait?: number
  /** How a folder is mapped to its project; tests stand in for git worktrees. */
  projectOf?: (folder: string) => string
}

export function createWorker(studio: MainHost, options: WorkerOptions = {}) {
  const now = options.now ?? (() => Date.now())
  const storage = getModuleStorage(studio)
  let launcher: Launcher | null = null
  // The board's panel draws every change; it is made once the launcher and the owner's operations are.
  let panel: BoardPanel | null = null
  const changed = (): void => panel?.changed()
  const log = (message: string): void => console.warn(message)
  const engine = createEngine({ storage, now, committed: (commits) => launcher?.committed(commits), log })
  const projects = createProjects(storage, studio.getService(WorkspaceContextToken), options.projectOf)
  const sources: Sources = createSources(studio, { now, log, ...(options.sources ? { supplied: options.sources } : {}) })
  const chats = studio.supports('conversations') ? getConversationService(studio) : null

  launcher = createLauncher({
    engine,
    projects,
    chats,
    pullRequests: sources.pullRequests,
    limits: sources.limits,
    now,
    changed,
    log,
    supports: (capability) => studio.supports(capability),
    ...(options.sendWait !== undefined ? { sendWait: options.sendWait } : {}),
  })
  const board = launcher

  studio.registerMcpTools(
    createTools({
      engine,
      projects,
      chatInfo: (agentId) => board.chatInfo(agentId),
      beforeTake: (id) => board.beforeTake(id),
    }),
  )

  const owner = createOwner({ engine, launcher: board, limits: sources.limits, pullRequests: sources.pullRequests, now, changed })
  if (studio.supports('surface-panels')) {
    panel = createBoardPanel({ engine, launcher: board, owner, projects, limits: sources.limits, now, log })
    studio.registerPanels([panel.panel])
  }

  // Everything below is the worker's own background work: the queue, the
  // listeners and the regular check all start here, in `activate`.
  board.start()
  const stops: Array<() => void> = []
  if (chats) stops.push(chats.watch(undefined, () => board.chatsChanged()))
  stops.push(sources.pullRequests.onMerged((merged) => board.merged(merged.url)))
  stops.push(sources.pullRequests.onClosedChanged((url) => board.pullRequestChanged(url)))
  stops.push(sources.limits.onChange(() => board.limitsChanged()))
  if (options.ticking !== false) {
    const timer = setInterval(() => board.tick(), TICK_MS)
    timer.unref?.()
    stops.push(() => clearInterval(timer))
  }
  studio.onShutdownBegin(() => {
    for (const stop of stops) stop()
    sources.pullRequests.close()
    sources.limits.close()
    board.stop()
  })

  return { engine, projects, launcher: board, owner, panel }
}

export function activate(studio: MainHost): void {
  createWorker(studio)
}
