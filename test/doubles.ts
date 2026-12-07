// A stand-in for the plan limit service, which a test drives by hand: a limit
// source whose limits a test sets.

import type { LimitSource, LimitState } from '../extension/src/sources'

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
