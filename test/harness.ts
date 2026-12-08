// One worker against the SDK's fake host, with a clock the test moves and the
// stand-in sources the test drives, for the tests of what the board does by
// itself.

import { AsyncLocalStorage } from 'node:async_hooks'

import {
  getPullRequestService,
  getUsageLimitsService,
  type MainHost,
  type McpConnectionMetadata,
  type McpToolResult,
  type ModulePullRequestService,
  type ModuleUsageLimitsService,
} from '@builddog/extension-sdk'
import { createFakeMainHost, type FakeUsageLimitWindow } from '@builddog/extension-sdk/testing'

import { createWorker } from '../extension/src/main'
import type { OwnerOperation } from '../extension/src/owner'
import { limitsFrom, pullRequestsFrom } from '../extension/src/sources'
import { manifest } from './manifest'

export const ROOT = '/Users/dev/projects/app'

/**
 * BuildDog ends a call when it answers, and refuses what work set going by
 * that call asks of it afterwards. The fake host does not, so the harness
 * does: the worker starts as its own work, which never ends; each tool call,
 * each viewer's subscribe and action, and each delivery to a listener that a
 * call handed over is a call of its own; and a service that is called for a
 * call that has ended rejects, as BuildDog's does.
 */
const OWN = 'own work'

export function gated(host: MainHost) {
  const calls = new AsyncLocalStorage<string>()
  const ended = new Set<string>()
  const late: string[] = []
  let made = 0
  const refusal = (what: string): Error | null => {
    const id = calls.getStore()
    if (id === undefined || !ended.has(id)) return null
    late.push(what)
    return new Error('The extension called BuildDog for a call that has already ended, so BuildDog refused it.')
  }
  const call = <T>(work: () => T): T => {
    const id = `call ${++made}`
    let answer: T
    try {
      answer = calls.run(id, work)
    } catch (error) {
      ended.add(id)
      throw error
    }
    if (answer instanceof Promise) void answer.finally(() => ended.add(id)).catch(() => undefined)
    else ended.add(id)
    return answer
  }
  // A listener that the worker's own work handed over hears as its own work; one that a call handed over hears as a call of its own.
  const delivered = (arg: unknown): unknown => {
    if (typeof arg !== 'function') return arg
    const own = calls.getStore() === OWN
    return (...args: unknown[]) => (own ? calls.run(OWN, () => arg(...args)) : call(() => arg(...args)))
  }
  const gate = <T>(service: T, name: string): T =>
    service && typeof service === 'object'
      ? (new Proxy(service as object, {
          get(target, key) {
            const value = Reflect.get(target, key)
            if (typeof value !== 'function') return value
            return (...args: unknown[]) => {
              const refused = refusal(`${name}.${String(key)}`)
              if (refused) return Promise.reject(refused)
              return value.apply(target, args.map(delivered))
            }
          },
        }) as T)
      : service
  const gatedHost = new Proxy(host, {
    get(target, key) {
      const value = Reflect.get(target, key)
      if (key === 'getService' || key === 'requireService') {
        return (token: { key: string }) => gate(value.call(target, token), token.key)
      }
      if (key === 'registerPanels') {
        // A viewer's subscribe and each of its actions are calls of their own.
        return (panels: ReadonlyArray<{ id: string; server: Record<'subscribe' | 'receive' | 'reopen', (...args: unknown[]) => unknown> }>) => {
          for (const panel of panels) {
            const server = panel.server
            for (const method of ['subscribe', 'receive', 'reopen'] as const) {
              const inner = server[method].bind(server)
              server[method] = (...args: unknown[]) => call(() => inner(...args))
            }
          }
          return value.call(target, panels)
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return {
    host: gatedHost,
    /** Runs the worker's start as its own work. */
    own: <T>(work: () => T): T => calls.run(OWN, work),
    /** Runs one call, which ends when it answers. */
    call,
    /** What the worker asked of BuildDog for a call that had ended: empty, or BuildDog would have refused it. */
    late,
  }
}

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
  /** More workspaces than the project's own, such as one of a second project. */
  workspaces?: Array<{ id: string; name: string; folderPath: string; mode: 'standard' }>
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
    workspaces: [{ id: 'ws-app', name: 'App', folderPath: ROOT, mode: 'standard' }, ...(options.workspaces ?? [])],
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
  const calls = gated(fake.host)
  const tools = fake.tools.call.bind(fake.tools)
  fake.tools.call = ((...args: Parameters<typeof tools>) => calls.call(() => tools(...args))) as typeof fake.tools.call
  const worker = calls.own(() => createWorker(calls.host, {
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
  }))
  // The board was opened once from the project, which remembers the project.
  await worker.projects.projectFor('ws-app')
  await worker.engine.rememberHome(ROOT, 'ws-app', true)
  const boardCli = options.boardCli === undefined ? 'claude-code' : options.boardCli
  if (boardCli) await worker.engine.setSettings({ cli: boardCli })
  return {
    fake,
    worker,
    /** What the worker asked of BuildDog for a call that had already answered; BuildDog refuses each of these. */
    late: calls.late,
    /** Runs an owner's operation in the test's project, as the board's panel does for a viewer of it. */
    run: (name: OwnerOperation, params: Record<string, unknown>) => worker.owner.run(name, params, { project: ROOT }),
    engine: worker.engine,
    owner: { kind: 'owner' } as const,
    /** Waits until the queue is idle and every message that the worker sent has been answered. */
    settled: async () => {
      for (;;) {
        await worker.launcher.settled()
        if (!(await worker.launcher.sendsSettled())) break
      }
      await worker.panel?.settled()
      if (calls.late.length > 0) throw new Error(`BuildDog would have refused these calls, made after their call had answered: ${calls.late.join(', ')}`)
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
  return setup({ ...options, clock: first.now() + closedFor, storage: { global: copy() } })
}
