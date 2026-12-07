// Two things the app will tell the extension through SDK services that do not
// exist yet: that a pull request merged, and where the owner's plan limits
// stand. Each sits behind a small interface of the extension's own, so the
// board's logic is written and tested now, and the real service is wired in
// one place (`createSources` below) when the SDK has it.

import type { MainHost } from '@builddog/extension-sdk'

/** A pull request the app saw merge. */
export type MergedPullRequest = { url: string; mergedAt?: number }

/** Where a pull request stands, as far as the app knows. */
export type PullRequestState = 'open' | 'merged' | 'closed' | 'unknown'

export type PullRequestSource = {
  /** Asks the app to watch a pull request that a task links, so its merge is reported. */
  watch(url: string, workspaceId: string | undefined): void
  /** Hears each merge of a watched pull request. Returns the unsubscriber. */
  onMerged(listener: (merged: MergedPullRequest) => void): () => void
  /** Where a pull request stands now, so that a merge while the app was closed is caught at start. */
  state(url: string): Promise<PullRequestState>
}

/** Where a plan limit stands for one CLI and model. */
export type LimitState = {
  /** True while the limit is reached and new work would be refused. */
  limited: boolean
  /** When the current window resets (epoch ms), or null when the app does not know. */
  resetsAt: number | null
  /** False when the app reports no limits for this CLI at all. */
  known: boolean
}

export type LimitSource = {
  current(cli: string, model: string | undefined): LimitState
  /** The CLIs the app reports limits for, so a surface offers "when the limit resets" only for them. */
  supported(): string[]
  /** Hears that some limit changed. Returns the unsubscriber. */
  onChange(listener: () => void): () => void
}

export const UNKNOWN_LIMIT: LimitState = { limited: false, resetsAt: null, known: false }

/** A pull request source that never reports a merge: the stand-in until the SDK has the service. */
export function silentPullRequests(): PullRequestSource {
  return { watch: () => {}, onMerged: () => () => {}, state: async () => 'unknown' }
}

/** A limit source that knows no limits: the stand-in until the SDK has the service. */
export function unknownLimits(): LimitSource {
  return { current: () => UNKNOWN_LIMIT, supported: () => [], onChange: () => () => {} }
}

/**
 * The sources the worker uses on this host.
 *
 * WIRING POINT. When the SDK ships its pull request service and its plan
 * limit service, adapt them here, behind `studio.supports(...)` so an older
 * BuildDog keeps working with the stand-ins:
 *
 *   - pull requests: `watch` asks the service to follow the address,
 *     `onMerged` forwards its merge events, and `state` answers where a pull
 *     request stands now;
 *   - limits: `current` answers from the service's latest report for the CLI
 *     and model, `supported` lists the CLIs it reports (Claude Code and Codex
 *     today), and `onChange` forwards its change events.
 *
 * Nothing else in the extension needs to change.
 */
export function createSources(_studio: MainHost): { pullRequests: PullRequestSource; limits: LimitSource } {
  return { pullRequests: silentPullRequests(), limits: unknownLimits() }
}
