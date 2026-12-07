// One worker against the SDK's fake host, with a clock the test moves and the
// stand-in sources the test drives, for the tests of what the board does by
// itself.

import {
  getPullRequestService,
  getUsageLimitsService,
  type McpConnectionMetadata,
  type McpToolResult,
  type ModulePullRequestService,
  type ModuleUsageLimitsService,
} from '@builddog/extension-sdk'
import { createFakeMainHost, type FakeUsageLimitWindow } from '@builddog/extension-sdk/testing'

import { createWorker } from '../extension/src/main'
import { limitsFrom, pullRequestsFrom } from '../extension/src/sources'
import { manifest } from './manifest'

export const ROOT = '/Users/dev/projects/app'

type SetupOptions = {
  limitClis?: string[]
  /** The board's default CLI, which automatic starts need; null for none. */
  boardCli?: string | null
  /** What an earlier run left in storage, for a test of the app opening again. */
  storage?: { global?: Record<string, unknown>; workspaces?: Record<string, Record<string, unknown>> }
  clock?: number
  /** Stands between the worker and the app's pull request service, for a test of its refusals. */
  pullRequestService?: (service: ModulePullRequestService) => ModulePullRequestService
  /** Stands between the worker and the app's usage limits service. */
  usageLimitsService?: (service: ModuleUsageLimitsService) => ModuleUsageLimitsService
  /** How long the worker waits for the first reading of the limits (ms), with a wrapped usage limits service. */
  limitsReadyTimeout?: number
  capabilities?: readonly string[]
  /** Permissions that the owner did not grant, which the fake host then refuses. */
  withhold?: readonly string[]
  /** Runs before the worker starts, as the app would have done before it closed. */
  before?: (fake: ReturnType<typeof createFakeMainHost>) => Promise<void>
  /**
   * Stands between the worker and one of the host's own service registries,
   * by its token's key, such as `conversation.module-service`. A registry's
   * methods take the module's id first.
   */
  services?: Record<string, (registry: Registry) => Registry>
  /** Makes every send to a chat wait for `releaseSends`, as BuildDog's send waits for the turn to end. */
  holdSends?: boolean
}

// biome-ignore lint/suspicious/noExplicitAny: a registry's methods differ from service to service.
type Registry = Record<string, (...args: any[]) => any>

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
  const limits = drivenLimits(fake, options.limitClis ?? ['claude-code', 'codex'])
  await options.before?.(fake)
  const held: Array<() => void> = []
  let holding = options.holdSends === true
  const wrappers: Record<string, (registry: Registry) => Registry> = { ...options.services }
  const outer = wrappers['conversation.module-service']
  wrappers['conversation.module-service'] = (registry) => {
    const inner = outer ? outer(registry) : registry
    return {
      ...inner,
      // The message is delivered at once; the answer waits, as BuildDog's does until the turn ends.
      send: async (...args: unknown[]) => {
        const answer = await inner.send?.(...args)
        if (holding) await new Promise<void>((resolve) => held.push(resolve))
        return answer
      },
    }
  }
  const requireService = fake.host.requireService.bind(fake.host)
  const getService = fake.host.getService.bind(fake.host)
  const wrapped = new Map<string, Registry>()
  const through = <T>(token: { key: string }, found: T): T => {
    const wrap = wrappers[token.key]
    if (!wrap || found === undefined) return found
    let registry = wrapped.get(token.key)
    if (!registry) {
      registry = wrap(found as Registry)
      wrapped.set(token.key, registry)
    }
    return registry as T
  }
  fake.host.requireService = ((token: { key: string }) => through(token, requireService(token as never))) as typeof fake.host.requireService
  fake.host.getService = ((token: { key: string }) => through(token, getService(token as never))) as typeof fake.host.getService
  const logs: string[] = []
  const wrap = options.pullRequestService
  const wrapLimits = options.usageLimitsService
  const say = (message: string) => logs.push(message)
  const worker = createWorker(fake.host, {
    now: () => clock,
    ticking: false,
    // Without a wrapper, the worker reaches the fake host's pull request
    // service itself, as it reaches BuildDog's.
    sources: {
      ...(wrap ? { pullRequests: pullRequestsFrom(wrap(getPullRequestService(fake.host)), say, { now: () => clock }) } : {}),
      ...(wrapLimits
        ? {
            limits: limitsFrom(wrapLimits(getUsageLimitsService(fake.host)), () => clock, say, {
              ...(options.limitsReadyTimeout !== undefined ? { readyTimeout: options.limitsReadyTimeout } : {}),
            }),
          }
        : {}),
    },
    // The fake puts a chat's worktree at `<project>-worktrees/<name>`.
    projectOf: (folder) => folder.replace(/-worktrees\/[^/]+$/, ''),
    // How long a send back waits for the chat to take the note: short, so a held send does not slow the tests.
    sendWait: 20,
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
    /** Waits until the queue is idle and every message that the worker sent has been answered. */
    settled: async () => {
      for (;;) {
        await worker.launcher.settled()
        if (!(await worker.launcher.sendsSettled())) return
      }
    },
    /** Answers every send that is being held, and stops holding new ones. */
    releaseSends: () => {
      holding = false
      for (const release of held.splice(0)) release()
    },
    /** How many sends are waiting for their answer. */
    heldSends: () => held.length,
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

/**
 * The plan limits that BuildDog has heard from the CLIs, as the fake host
 * keeps them, set the way a test thinks of them: a CLI's plan, or one model's
 * window, is at its limit or not, and resets at a time. The CLIs named have a
 * plan from the start, with nothing limited, as Claude Code and Codex on a
 * subscription do once they have run; any other CLI has none.
 */
function drivenLimits(fake: ReturnType<typeof createFakeMainHost>, clis: readonly string[]) {
  const windows = new Map<string, Map<string, FakeUsageLimitWindow>>()
  const put = (cli: string) => fake.services.usageLimits.set({ cli, windows: [...(windows.get(cli)?.values() ?? [])] })
  for (const cli of clis) {
    windows.set(cli, new Map())
    put(cli)
  }
  return {
    /** Sets where a CLI's limit stands, for its whole plan or for one model's family. */
    set(cli: string, state: { limited: boolean; resetsAt: number | null }, model?: string) {
      const own = windows.get(cli) ?? new Map<string, FakeUsageLimitWindow>()
      windows.set(cli, own)
      const id = model ? `seven_day_${model}` : 'five_hour'
      own.set(id, {
        id,
        status: state.limited ? 'rejected' : 'allowed',
        resetsAt: state.resetsAt,
        ...(model ? { scope: 'model' as const, model } : {}),
      })
      put(cli)
    },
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
