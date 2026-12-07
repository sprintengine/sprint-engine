// Readers for what agents and surfaces send. Every field is checked, extra
// fields are refused, and each refusal is a sentence the caller can act on.

import { LANES, type Lane, LIMITS, LINK_KINDS, type LinkKind, normaliseTaskId } from './model'

export type Read<T> = { ok: true; value: T } | { ok: false; message: string }

export class InputError extends Error {}

export type Fields = Record<string, unknown>

/** The object a call sent, with no fields beyond `allowed`. */
export function fields(value: unknown, allowed: readonly string[]): Fields {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new InputError('Send the arguments as an object.')
  const extra = Object.keys(value).filter((key) => !allowed.includes(key))
  if (extra.length > 0) {
    throw new InputError(
      `${extra.map((key) => `"${key}"`).join(', ')} ${extra.length === 1 ? 'is not an argument' : 'are not arguments'} of this call. It takes ${allowed.map((key) => `"${key}"`).join(', ') || 'none'}.`,
    )
  }
  return value as Fields
}

export function text(input: Fields, key: string, options: { max: number; required?: boolean; oneLine?: boolean }): string | undefined {
  const value = input[key]
  if (value === undefined || value === null) {
    if (options.required) throw new InputError(`"${key}" is required.`)
    return undefined
  }
  if (typeof value !== 'string') throw new InputError(`"${key}" must be a string.`)
  const trimmed = options.oneLine ? value.trim() : value
  if (options.required && trimmed.trim().length === 0) throw new InputError(`"${key}" must not be empty.`)
  if (options.oneLine && /[\r\n]/.test(trimmed)) throw new InputError(`"${key}" must be one line.`)
  if (trimmed.length > options.max) throw new InputError(`"${key}" has at most ${options.max} characters.`)
  return trimmed
}

export function taskId(input: Fields, key = 'id', required = true): string | undefined {
  const value = input[key]
  if (value === undefined || value === null) {
    if (required) throw new InputError(`"${key}" is required: the task's id, such as "t12".`)
    return undefined
  }
  const id = normaliseTaskId(value)
  if (!id) throw new InputError(`"${key}" must be a task id, such as "t12".`)
  return id
}

export function lane(input: Fields, key: string, allowed: readonly Lane[] = LANES): Lane | undefined {
  const value = input[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new InputError(`"${key}" must be one of ${allowed.map((name) => `"${name}"`).join(', ')}.`)
  }
  return value as Lane
}

export function bool(input: Fields, key: string): boolean | undefined {
  const value = input[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new InputError(`"${key}" must be true or false.`)
  return value
}

export function integer(input: Fields, key: string, min: number, max: number): number | undefined {
  const value = input[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InputError(`"${key}" must be a whole number from ${min} to ${max}.`)
  }
  return value
}

/**
 * A web address: http or https. The owner may also link a chat by the app's
 * own scheme. An agent may not, because such an address acts inside the app;
 * the chat that holds a task is recorded from the call itself.
 */
export function address(value: unknown, key: string, allowApp = false): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new InputError(`"${key}" must be an address.`)
  const trimmed = value.trim()
  if (trimmed.length > LIMITS.url) throw new InputError(`"${key}" has at most ${LIMITS.url} characters.`)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new InputError(`"${key}" must be a full address, such as https://github.com/owner/repo/pull/12.`)
  }
  const schemes = allowApp ? ['http:', 'https:', 'builddog:'] : ['http:', 'https:']
  if (!schemes.includes(parsed.protocol)) {
    throw new InputError(`"${key}" must be ${allowApp ? 'an http, https or builddog' : 'an http or https'} address.`)
  }
  return trimmed
}

/**
 * Checks a link's address for its kind. A pull request is an https address of
 * at most LIMITS.pullRequestUrl characters, whatever forge it is on, because
 * every task's pull requests are kept in the board's index.
 */
export function linkAddress(kind: LinkKind, value: unknown, key: string, allowApp = false): string {
  const url = address(value, key, allowApp && kind !== 'pull_request')
  if (kind !== 'pull_request') return url
  if (new URL(url).protocol !== 'https:') throw new InputError(`"${key}" must be an https address for a pull request.`)
  if (url.length > LIMITS.pullRequestUrl) throw new InputError(`"${key}" has at most ${LIMITS.pullRequestUrl} characters for a pull request.`)
  return url
}

export function linkKind(value: unknown, key: string): LinkKind {
  if (typeof value !== 'string' || !(LINK_KINDS as readonly string[]).includes(value)) {
    throw new InputError(`"${key}" must be one of ${LINK_KINDS.map((kind) => `"${kind}"`).join(', ')}.`)
  }
  return value as LinkKind
}

export function link(value: unknown, where: string, allowApp = false): { kind: LinkKind; url: string; title?: string } {
  const input = fields(value, ['kind', 'url', 'title'])
  const kind = linkKind(input.kind, `${where}.kind`)
  const result: { kind: LinkKind; url: string; title?: string } = { kind, url: linkAddress(kind, input.url, `${where}.url`, allowApp) }
  const title = text(input, 'title', { max: LIMITS.linkTitle, oneLine: true })
  if (title) result.title = title
  return result
}

/** A runtime or model id, as BuildDog's picker names them. */
export function agentId(input: Fields, key: string): string | null | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/.test(value)) {
    throw new InputError(`"${key}" must be an id such as "claude-code", or null to leave the choice to BuildDog.`)
  }
  return value
}

export function workspaceId(input: Fields): string {
  const value = input.workspaceId
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw new InputError('"workspaceId" is required: the workspace the surface is open in.')
  }
  return value
}
