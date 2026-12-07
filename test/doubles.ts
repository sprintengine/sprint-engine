// Stand-ins for the services the SDK does not have yet, which a test drives
// by hand: a pull request source that merges on request, and a limit source
// whose limits a test sets.

import { normaliseUrl } from '../extension/src/model'
import type { LimitSource, LimitState, MergedPullRequest, PullRequestSource } from '../extension/src/sources'

export type FakePullRequests = PullRequestSource & {
  watched: Array<{ url: string; workspaceId: string | undefined }>
  /** Merges a pull request, and tells whoever listens. */
  merge(url: string): void
}

/** Pull requests; those named in `merged` merged before the test began. */
export function fakePullRequests(merged: readonly string[] = []): FakePullRequests {
  const listeners = new Set<(merged: MergedPullRequest) => void>()
  const watched: FakePullRequests['watched'] = []
  const done = new Set(merged.map(normaliseUrl))
  return {
    watched,
    watch(url, workspaceId) {
      watched.push({ url, workspaceId })
    },
    onMerged(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async state(url) {
      return done.has(normaliseUrl(url)) ? 'merged' : 'open'
    },
    merge(url) {
      done.add(normaliseUrl(url))
      for (const listener of listeners) listener({ url })
    },
  }
}

export type FakeLimits = LimitSource & {
  /** Sets where a CLI's limit stands (for every model, or for one). */
  set(cli: string, state: Omit<LimitState, 'known'>, model?: string): void
}

/** Limits for the CLIs named; any other CLI is unknown, as the app reports only some. */
export function fakeLimits(clis: readonly string[] = ['claude-code', 'codex']): FakeLimits {
  const states = new Map<string, LimitState>()
  const listeners = new Set<() => void>()
  return {
    current(cli, model) {
      if (!clis.includes(cli)) return { limited: false, resetsAt: null, known: false }
      return states.get(`${cli}\n${model ?? ''}`) ?? states.get(`${cli}\n`) ?? { limited: false, resetsAt: null, known: true }
    },
    supported: () => [...clis],
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(cli, state, model) {
      states.set(`${cli}\n${model ?? ''}`, { ...state, known: true })
      for (const listener of listeners) listener()
    },
  }
}
