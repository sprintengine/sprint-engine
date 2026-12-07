// One worker against the SDK's fake host, with a clock the test moves and the
// stand-in sources the test drives, for the tests of what the board does by
// itself.

import { getPullRequestService, type McpConnectionMetadata, type McpToolResult, type ModulePullRequestService } from '@builddog/extension-sdk'
import { createFakeMainHost } from '@builddog/extension-sdk/testing'

import { createWorker } from '../extension/src/main'
import { pullRequestsFrom } from '../extension/src/sources'
import { type FakeLimits, fakeLimits } from './doubles'
import { manifest } from './manifest'

export const ROOT = '/Users/dev/projects/app'

type SetupOptions = {
  limitClis?: string[]
  /** The board's default CLI, which automatic starts need; null for none. */
  boardCli?: string | null
  /** What an earlier run left in storage, for a test of the app opening again. */
  storage?: { global?: Record<string, unknown>; workspaces?: Record<string, Record<string, unknown>> }
  clock?: number
  limits?: FakeLimits
  /** Stands between the worker and the app's pull request service, for a test of its refusals. */
  pullRequestService?: (service: ModulePullRequestService) => ModulePullRequestService
  capabilities?: readonly string[]
  /** Permissions that the owner did not grant, which the fake host then refuses. */
  withhold?: readonly string[]
  /** Runs before the worker starts, as the app would have done before it closed. */
  before?: (fake: ReturnType<typeof createFakeMainHost>) => Promise<void>
}

export async function setup(options: SetupOptions = {}) {
  let clock = options.clock ?? Date.UTC(2026, 11, 7, 9, 0)
  const withheld = new Set(options.withhold ?? [])
  const fake = createFakeMainHost({
    manifest: { ...manifest, permissions: (manifest.permissions ?? []).filter((permission) => !withheld.has(permission)) },
    workspaces: [{ id: 'ws-app', name: 'App', folderPath: ROOT, mode: 'standard' }],
    now: () => clock,
    ...(options.storage ? { storage: options.storage } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  })
  // A chat in a worktree needs a git repository.
  fake.services.workspaces.setGitInfo('ws-app', { branch: 'main', remotes: [] })
  await options.before?.(fake)
  const limits = options.limits ?? fakeLimits(options.limitClis)
  const logs: string[] = []
  const wrap = options.pullRequestService
  const worker = createWorker(fake.host, {
    now: () => clock,
    ticking: false,
    // Without a wrapper, the worker reaches the fake host's pull request
    // service itself, as it reaches BuildDog's.
    sources: { limits, ...(wrap ? { pullRequests: pullRequestsFrom(wrap(getPullRequestService(fake.host)), (message) => logs.push(message)) } : {}) },
    // The fake puts a chat's worktree at `<project>-worktrees/<name>`.
    projectOf: (folder) => folder.replace(/-worktrees\/[^/]+$/, ''),
  })
  // The board's surface was opened once, which registers the board.
  await worker.boards.rootFor('ws-app')
  await worker.engine.rememberHome(ROOT, 'ws-app', true)
  const boardCli = options.boardCli === undefined ? 'claude-code' : options.boardCli
  if (boardCli) await worker.engine.setSettings(ROOT, { cli: boardCli })
  return {
    fake,
    worker,
    engine: worker.engine,
    owner: { kind: 'owner' } as const,
    settled: () => worker.launcher.settled(),
    pullRequests: {
      /** Merges a pull request, as BuildDog's next read of it finds it. */
      merge: (url: string) => fake.services.pullRequests.set({ url, state: 'merged' }),
      /** The pull requests that the worker holds on BuildDog's watch now. */
      watched: () => fake.services.pullRequests.watched(),
    },
    limits,
    logs,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
    chats: () => fake.services.conversations.all(),
  }
}

export const textOf = (result: McpToolResult): string =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')

export const asChat = (ref: { workspaceId: string; agentId: string }, cliId = 'claude-code'): McpConnectionMetadata => ({
  kind: 'studio-agent',
  verified: true,
  cliId,
  ...ref,
})

/**
 * The app opening again after it was closed for `closedFor` ms: a new host and
 * worker on what the first run left in storage. The first worker is stopped.
 */
export async function reopen(first: Awaited<ReturnType<typeof setup>>, closedFor: number, options: Omit<SetupOptions, 'storage' | 'clock'> = {}) {
  await first.settled()
  first.worker.launcher.stop()
  const store = first.fake.services.storage
  const copy = (root?: string) => Object.fromEntries(store.keys(root).map((key) => [key, store.peek(key, root)]))
  return setup({ ...options, clock: first.now() + closedFor, storage: { global: copy(), workspaces: { [ROOT]: copy(ROOT) } } })
}
