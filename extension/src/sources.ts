// Two things the app tells the extension through its SDK services: that a
// pull request merged, and where the owner's plan limits stand. Each sits
// behind a small interface of the extension's own, so the board's logic does
// not depend on the shape of the services, and an older BuildDog without them
// gets a stand-in that reports nothing.

import {
  getPullRequestService,
  getUsageLimitsService,
  type MainHost,
  type ModulePullRequest,
  type ModulePullRequestService,
  type ModuleUsageLimitsService,
  type UsageLimits,
  usageLimitFor,
} from '@builddog/extension-sdk'

/** A pull request the app saw merge, as the board spelled it when it asked to watch it. */
export type MergedPullRequest = { url: string }

export type PullRequestSource = {
  /**
   * Holds the app's watch on these pull requests and lets go of every other
   * one that it holds. The list is in order of preference: when the app's
   * limits do not let the board watch them all, the first ones are watched,
   * and the rest are tried again at the next call. A refusal never throws.
   */
  hold(urls: readonly string[]): void
  /** Hears each merge of a watched pull request. Returns the unsubscriber. */
  onMerged(listener: (merged: MergedPullRequest) => void): () => void
  /**
   * Hears a watched pull request close without a merge, or open again after
   * it closed, by the address the board asked for, so that a task's detail
   * can be read again. Returns the unsubscriber.
   */
  onClosedChanged(listener: (url: string) => void): () => void
  /** A task linked this pull request anew: one that closed is asked about again at the next call to `hold`. */
  relinked(url: string): void
  /** Whether BuildDog last said that this pull request closed without a merge, for the task's detail. */
  closed(url: string): boolean
  /** Lets go of every watch, when the worker stops. */
  close(): void
}

/** Where a plan limit stands for one CLI and model. */
export type LimitState = {
  /** True while the limit is reached and new work would be refused. */
  limited: boolean
  /** When the current window resets (epoch ms), or null when the app does not know. */
  resetsAt: number | null
  /** False when the app reports no limits for this CLI at all. */
  known: boolean
  /** When the app last heard where this CLI's plan stands (epoch ms), or null when it never has. */
  observedAt: number | null
}

export type LimitSource = {
  current(cli: string, model: string | undefined): LimitState
  /** The CLIs the app reports limits for, so a surface offers "when the limit resets" only for them. */
  supported(): string[]
  /** Hears that some limit changed. Returns the unsubscriber. */
  onChange(listener: () => void): () => void
  /**
   * Resolves once the first reading is in, so that the board never starts a
   * chat on a limit it has not read yet. It resolves even when the reading
   * failed or takes too long, and the board then knows no limits until a
   * reading arrives.
   */
  ready(): Promise<void>
  /**
   * Reads the limits again. BuildDog tells a listener only of a change that
   * it would act on, never of a newer reading that says the same, so the
   * board reads again at each check to learn that a limit is still lifted.
   */
  refresh(): Promise<void>
  /** Stops listening, when the worker stops. */
  close(): void
}

export const UNKNOWN_LIMIT: LimitState = { limited: false, resetsAt: null, known: false, observedAt: null }

/** A pull request source that never reports a merge, for a BuildDog without the service. */
export function silentPullRequests(): PullRequestSource {
  return { hold: () => {}, onMerged: () => () => {}, onClosedChanged: () => () => {}, relinked: () => {}, closed: () => false, close: () => {} }
}

/** A limit source that knows no limits, for a BuildDog without the service. */
export function unknownLimits(): LimitSource {
  return {
    current: () => UNKNOWN_LIMIT,
    supported: () => [],
    onChange: () => () => {},
    ready: async () => {},
    refresh: async () => {},
    close: () => {},
  }
}

/**
 * How many different pull requests the app lets one extension watch at once.
 * The app also counts every watch of the same pull request against 100, so
 * the board watches each address once, however many tasks link it.
 */
export const PULL_REQUEST_WATCHES = 50

/**
 * How often a pull request that closed is asked about again, and how many
 * of them at most at each call to `hold`. A pull request can be reopened and
 * then merge. BuildDog does not read one again from GitHub after it closed,
 * so asking costs none of the extension's reads of GitHub, but it may have
 * learnt otherwise since, for instance when one of its own chats opened it.
 */
export const CLOSED_RECHECK_MS = 60 * 60_000
export const CLOSED_RECHECKS_PER_ROUND = 3
/** A round of rechecks lasts a minute, the time between two of the board's checks, however often `hold` is called in it. */
const RECHECK_ROUND_MS = 60_000

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * A pull request source backed by the app's pull request service.
 *
 * The board watches each pull request that a task links while the task is
 * not Done, and nothing else. A watch's first answer says where the pull
 * request stands, so a merge while the app was closed is heard at once when
 * the worker watches again after it starts, and no separate read is needed.
 * A pull request that merged or closed is let go at once, because the app
 * stops reading it then. A merge is remembered for good. A pull request that
 * closed is asked about again when a task links it anew, and otherwise at
 * most once an hour, a few at a time.
 *
 * The app refuses a watch past its limits: 50 pull requests at once, and a
 * first read that would go past the extension's reads of GitHub for the last
 * ten minutes. A refused watch is not an error. The board stops asking for
 * this round and asks again at its next check, which comes every minute.
 */
export function pullRequestsFrom(
  service: ModulePullRequestService,
  log: (message: string) => void,
  options: { now?: () => number; max?: number } = {},
): PullRequestSource {
  const now = options.now ?? (() => Date.now())
  const max = options.max ?? PULL_REQUEST_WATCHES
  // What stops each watch, by the address the board asked for.
  const held = new Map<string, () => void>()
  const merged = new Set<string>()
  // When each pull request that closed was last heard to be closed.
  const closed = new Map<string, number>()
  let roundStart = Number.NEGATIVE_INFINITY
  let rechecks = 0
  // Addresses that the app can never watch: not a pull request's, or not on GitHub.
  const unwatchable = new Set<string>()
  const said = new Set<string>()
  const listeners = new Set<(merged: MergedPullRequest) => void>()
  const closedListeners = new Set<(url: string) => void>()

  const sayOnce = (message: string): void => {
    if (said.has(message)) return
    said.add(message)
    log(message)
  }
  const tell = (url: string): void => {
    for (const listener of [...listeners]) listener({ url })
  }
  const release = (url: string): void => {
    const stop = held.get(url)
    held.delete(url)
    try {
      stop?.()
    } catch (error) {
      sayOnce(`Sprint Engine could not stop watching a pull request: ${messageOf(error)}`)
    }
  }
  const tellClosed = (url: string): void => {
    for (const listener of [...closedListeners]) listener(url)
  }
  const heard = (url: string, pullRequest: ModulePullRequest): void => {
    if (!held.has(url)) return
    const wasClosed = closed.has(url)
    if (pullRequest.state === 'open') {
      closed.delete(url)
      if (wasClosed) tellClosed(url)
      return
    }
    if (pullRequest.state === 'merged') {
      merged.add(url)
      closed.delete(url)
    } else {
      closed.set(url, now())
    }
    release(url)
    if (pullRequest.state === 'merged') tell(url)
    else if (!wasClosed) tellClosed(url)
  }
  const noop = (): void => {}

  return {
    hold(urls) {
      const wanted = [...new Set(urls)]
      for (const url of wanted) {
        // A task still waits for this merge, for instance one that linked the
        // pull request after it merged: say it again.
        if (merged.has(url)) tell(url)
      }
      // A few pull requests that closed an hour ago or more are asked about again.
      if (now() - roundStart >= RECHECK_ROUND_MS) {
        roundStart = now()
        rechecks = CLOSED_RECHECKS_PER_ROUND
      }
      const askAgain = (url: string): boolean => {
        const at = closed.get(url)
        if (at === undefined) return true
        if (held.has(url)) return true
        if (rechecks <= 0 || now() - at < CLOSED_RECHECK_MS) return false
        rechecks -= 1
        return true
      }
      // The first ones that can be watched are the ones to hold. One held
      // further down gives way, so that a task in progress is watched before
      // an idea in Triage. The app has read it already, so watching it again
      // later costs no read of GitHub.
      const keep = new Set(wanted.filter((url) => !unwatchable.has(url) && !merged.has(url) && askAgain(url)).slice(0, max))
      for (const url of [...held.keys()]) if (!keep.has(url)) release(url)
      for (const url of keep) {
        if (held.has(url)) continue
        // Held before the call, so that an answer that comes during the call
        // finds it; the real stop replaces the placeholder afterwards.
        held.set(url, noop)
        let stop: () => void
        try {
          stop = service.watch({ url }, (pullRequest) => heard(url, pullRequest))
        } catch (error) {
          held.delete(url)
          const code = codeOf(error)
          if (code === 'invalid_input' || code === 'not_github') {
            unwatchable.add(url)
            sayOnce(`Sprint Engine cannot watch ${url}, so a merge there does not move its task: ${messageOf(error)}`)
            continue
          }
          sayOnce(`Sprint Engine could not watch every pull request yet, and tries again in a minute: ${messageOf(error)}`)
          break
        }
        if (held.get(url) === noop) held.set(url, stop)
        else stop()
      }
    },
    onMerged(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onClosedChanged(listener) {
      closedListeners.add(listener)
      return () => closedListeners.delete(listener)
    },
    relinked(url) {
      closed.delete(url)
    },
    closed(url) {
      return closed.has(url)
    },
    close() {
      for (const url of [...held.keys()]) release(url)
      listeners.clear()
      closedListeners.clear()
    },
  }
}

/**
 * A limit source backed by the app's usage limits service.
 *
 * It keeps the latest reading, which `get` answers when the worker starts and
 * `onChanged` replaces whenever a reading changes it, so the launcher can ask
 * about a CLI and model at once. A CLI with no snapshot is one that the app
 * reports no limits for: any CLI but Claude Code and Codex, and those two on
 * an API key.
 *
 * While a CLI and model are held back, `usageLimitFor` answers until when.
 * When they are not, the time that a start waiting for "the limit's reset"
 * waits for is the soonest reset among the plan's own windows, which hold
 * back every chat on the CLI: the session window, as a rule. Nothing is sent
 * when a reset time passes, so each question compares it with the clock.
 */
/** How long the board waits for the app's first reading of the limits before it treats them as unknown. */
export const LIMITS_READY_TIMEOUT_MS = 5_000

export function limitsFrom(
  service: ModuleUsageLimitsService,
  now: () => number,
  log: (message: string) => void,
  options: { readyTimeout?: number } = {},
): LimitSource {
  let latest: UsageLimits = { snapshots: [] }
  let changedSince = false
  const listeners = new Set<() => void>()
  const tell = (): void => {
    for (const listener of [...listeners]) listener()
  }
  let stop = (): void => {}
  try {
    stop = service.onChanged((limits) => {
      latest = limits
      changedSince = true
      tell()
    })
  } catch (error) {
    log(`Sprint Engine cannot hear changes to the plan limits: ${messageOf(error)}`)
  }
  const first = service.get().then(
    (limits) => {
      // A change heard while the first reading was on its way is newer.
      if (changedSince) return
      latest = limits
      tell()
    },
    (error: unknown) => log(`Sprint Engine cannot read the plan limits, so nothing waits for one: ${messageOf(error)}`),
  )
  // Every check of the board waits for this, and the checks run one at a
  // time, so a reading that never comes must not hold them up for long.
  const timeout = options.readyTimeout ?? LIMITS_READY_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  const ready = Promise.race([
    first.then(() => clearTimeout(timer)),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log(`Sprint Engine did not hear the plan limits from BuildDog within ${timeout / 1000} seconds, so it treats them as unknown until they arrive.`)
        resolve()
      }, timeout)
      timer.unref?.()
    }),
  ])
  return {
    current(cli, model) {
      const snapshot = latest.snapshots.find((candidate) => candidate.cli === cli)
      if (!snapshot) return UNKNOWN_LIMIT
      const at = now()
      const answer = usageLimitFor(latest, { cli, ...(model ? { model } : {}), now: at })
      if (answer.limited) return { limited: true, resetsAt: answer.resetsAt, known: true, observedAt: snapshot.observedAt }
      const resets = snapshot.windows
        .filter((window) => window.scope === undefined && window.resetsAt !== null && window.resetsAt > at)
        .map((window) => window.resetsAt as number)
      return { limited: false, resetsAt: resets.length > 0 ? Math.min(...resets) : null, known: true, observedAt: snapshot.observedAt }
    },
    supported: () => latest.snapshots.map((snapshot) => snapshot.cli),
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    ready: () => ready,
    async refresh() {
      let read: UsageLimits
      try {
        read = await service.get()
      } catch {
        // The last reading stands until a later one comes.
        return
      }
      const before = JSON.stringify(latest)
      latest = read
      if (JSON.stringify(read) !== before) tell()
    },
    close() {
      listeners.clear()
      try {
        stop()
      } catch {
        // The app has already let go of it.
      }
    },
  }
}

export type Sources = { pullRequests: PullRequestSource; limits: LimitSource }

/**
 * The sources the worker uses on this host: the app's services where the
 * host has them, and the stand-ins on an older BuildDog. A source in
 * `supplied` is used as it is, and the app's service for it is not reached
 * at all, so that nothing subscribes to a service that nobody reads.
 */
export function createSources(
  studio: MainHost,
  options: { now: () => number; log: (message: string) => void; supplied?: Partial<Sources> },
): Sources {
  return {
    pullRequests: options.supplied?.pullRequests ?? createPullRequests(studio, options),
    limits: options.supplied?.limits ?? createLimits(studio, options),
  }
}

function createPullRequests(studio: MainHost, options: { now: () => number; log: (message: string) => void }): PullRequestSource {
  let pullRequests = silentPullRequests()
  if (studio.supports('pull-requests')) {
    try {
      pullRequests = pullRequestsFrom(getPullRequestService(studio), options.log, { now: options.now })
    } catch (error) {
      options.log(`Sprint Engine cannot reach BuildDog's pull requests, so merges do not move tasks: ${messageOf(error)}`)
    }
  }
  return pullRequests
}

function createLimits(studio: MainHost, options: { now: () => number; log: (message: string) => void }): LimitSource {
  let limits = unknownLimits()
  if (studio.supports('usage-limits')) {
    try {
      limits = limitsFrom(getUsageLimitsService(studio), options.now, options.log)
    } catch (error) {
      options.log(`Sprint Engine cannot reach BuildDog's plan limits, so nothing waits for one: ${messageOf(error)}`)
    }
  }
  return limits
}
