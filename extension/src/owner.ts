// What the owner does to the board from its panel, each as a named operation
// that reads its input and refuses with a sentence.
//
// The panel's actions come from a client, so what they carry is untrusted:
// every operation checks each field it takes and refuses any other, as an
// agent's tool call is checked. An operation answers `{ ok: true, result }`,
// or `{ ok: false, code, message }` with a sentence that the panel shows.

import type { Engine, FeatureView, Guard } from './engine'
import { OpError } from './errors'
import { type Launcher, RESET_MARGIN_MS } from './launcher'
import { type BoardSettings, type Feature, type Lane, LIMITS, MAX_AGENTS_LIMIT, normaliseUrl, type StartRule, type Task } from './model'
import type { LimitSource, PullRequestSource } from './sources'
import { StoreError } from './store'
import * as read from './validate'

/**
 * One task as the board's drawer shows it: the task in full, with what only
 * the worker knows about it.
 */
export type TaskDetail = {
  task: Task
  /** The task's pull requests that BuildDog last said were closed without a merge, as the task spells them. */
  closed: string[]
  /** The name of the chat that holds the task, when the board started that chat. */
  chatName?: string
}

/**
 * When a Ready task starts: as soon as an agent is free, at a moment, or when
 * the plan limit of its agent resets. A start "now" is a start at the worker's
 * own clock, so a client's clock never decides it. Null clears the start.
 */
export type StartInput = { kind: 'now' } | { kind: 'at'; at: number } | { kind: 'reset' } | null

/** Every operation, with what it answers. */
export type OwnerResults = {
  'task.detail': TaskDetail
  'task.add': Task
  'task.edit': Task
  'task.move': Task
  'task.archive': Task
  'task.delete': { id: string }
  'task.note': Task
  'task.link': Task
  'task.send-back': { task: Task; delivered: boolean; reason?: string }
  'task.set-start': Task
  'task.set-agent': Task
  'feature.list': FeatureView[]
  'feature.add': Feature
  'feature.edit': Feature
  'settings.set': BoardSettings
}

export type OwnerOperation = keyof OwnerResults

export type OwnerAnswer<R> = { ok: true; result: R } | { ok: false; code: string; message: string }

/**
 * What an operation runs for: the project that a new task or feature goes to,
 * the command's id, and a check of the task under the board's lock for a move,
 * an archive, a delete or a send back.
 */
export type OwnerContext = { project?: string; commandId?: string; guard?: Guard }

/** How long a delete waits for the board to stop the chat of the task that it deletes (ms). */
const STOP_WAIT_MS = 5_000

export type OwnerDeps = {
  engine: Engine
  launcher: Launcher
  limits: LimitSource
  pullRequests: PullRequestSource
  now: () => number
  /** Something changed that no task's commit reports: a feature, a setting or a deleted task. */
  changed: () => void
}

type Operation<R> = {
  allowed: readonly string[]
  run: (input: read.Fields, context: OwnerContext) => Promise<R>
}

export type Owner = ReturnType<typeof createOwner>

export function createOwner(deps: OwnerDeps) {
  const { engine, launcher } = deps
  const owner = { kind: 'owner' } as const
  const id = (input: read.Fields) => read.taskId(input) as string

  const projectOf = (context: OwnerContext): string => {
    if (!context.project) throw new OpError('not_allowed', 'Choose a project on the board first, then add to it.')
    return context.project
  }

  const readStart = (value: unknown): StartInput => {
    if (value === null) return null
    const input = read.fields(value, ['kind', 'at'])
    if (input.kind === 'now') return { kind: 'now' }
    if (input.kind === 'reset') return { kind: 'reset' }
    if (input.kind === 'at') {
      if (typeof input.at !== 'number' || !Number.isFinite(input.at)) throw new read.InputError('"start.at" must be a time in milliseconds.')
      return { kind: 'at', at: Math.round(input.at) }
    }
    throw new read.InputError('"start" must be null, { "kind": "now" }, { "kind": "at", "at": <time> } or { "kind": "reset" }.')
  }

  const operations: { [O in OwnerOperation]: Operation<OwnerResults[O]> } = {
    'task.detail': {
      allowed: ['id'],
      async run(input) {
        const task = await engine.get(id(input))
        const closed = task.links
          .filter((link) => link.kind === 'pull_request' && !task.merged?.includes(normaliseUrl(link.url)) && deps.pullRequests.closed(normaliseUrl(link.url)))
          .map((link) => link.url)
        const chatName = task.holder?.ownChat ? await launcher.chatName(task.holder.agentId) : undefined
        return { task, closed, ...(chatName ? { chatName } : {}) }
      },
    },

    'task.add': {
      allowed: ['title', 'body', 'feature', 'lane', 'cli', 'model'],
      async run(input, context) {
        const title = read.text(input, 'title', { max: LIMITS.title, required: true, oneLine: true }) as string
        const body = read.text(input, 'body', { max: LIMITS.body })
        const feature = read.text(input, 'feature', { max: LIMITS.featureName, oneLine: true })
        const lane = read.lane(input, 'lane', ['triage', 'ready', 'in_progress'])
        const cli = read.agentId(input, 'cli')
        const model = read.agentId(input, 'model')
        return engine.add(
          projectOf(context),
          { title, ...(body ? { body } : {}), ...(feature ? { feature } : {}), ...(lane ? { lane } : {}), ...(cli ? { cli } : {}), ...(model ? { model } : {}) },
          owner,
        )
      },
    },

    'task.edit': {
      allowed: ['id', 'title', 'body', 'feature', 'titleWas', 'bodyMark'],
      async run(input) {
        const title = read.text(input, 'title', { max: LIMITS.title, oneLine: true })
        const body = read.text(input, 'body', { max: LIMITS.body })
        if (title !== undefined && title.length === 0) throw new read.InputError('A task needs a title.')
        // The text as the task held it, unchanged: it is compared, never saved.
        const titleWas = read.text(input, 'titleWas', { max: LIMITS.title })
        const bodyMark = read.text(input, 'bodyMark', { max: 40 })
        let feature: string | null | undefined
        if (input.feature === null || input.feature === '') feature = null
        else feature = read.text(input, 'feature', { max: LIMITS.featureName, oneLine: true })
        return engine.edit(
          id(input),
          {
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(feature !== undefined ? { feature } : {}),
            ...(titleWas !== undefined ? { titleWas } : {}),
            ...(bodyMark !== undefined ? { bodyMark } : {}),
          },
          owner,
        )
      },
    },

    // `index` is the place among all of the lane's tasks, and `from` the lane
    // that the owner saw the task in, for a move that only makes sense from
    // there: it is refused when the task has left it.
    'task.move': {
      allowed: ['id', 'lane', 'index', 'before', 'after', 'from'],
      async run(input, context) {
        const lane = read.lane(input, 'lane')
        if (!lane) throw new read.InputError('"lane" is required.')
        const index = read.integer(input, 'index', 0, 100_000)
        const before = read.taskId(input, 'before', false)
        const after = read.taskId(input, 'after', false)
        const from = read.lane(input, 'from')
        // A place that names a card is found under the board's lock, where no other change can move that card first.
        const at = before !== undefined ? { before } : after !== undefined ? { after } : index
        return engine.move(id(input), lane as Lane, at, owner, from, context.guard)
      },
    },

    'task.archive': {
      allowed: ['id', 'archived'],
      async run(input, context) {
        const archived = read.bool(input, 'archived')
        if (archived === undefined) throw new read.InputError('"archived" is required.')
        return engine.archive(id(input), archived, owner, context.guard)
      },
    },

    // A task that is not archived yet is archived first, which stops the chat
    // that the board started for it. The delete waits a little for that stop,
    // because the record is what names the chat to stop. A chat that the
    // board is still starting for the task finds it archived when it is
    // ready, and is stopped then, so the delete waits for that too.
    'task.delete': {
      allowed: ['id'],
      async run(input, context) {
        const taskId = id(input)
        let task = await engine.get(taskId)
        if (!task.archived) task = await engine.archive(taskId, true, owner, context.guard)
        let timer: ReturnType<typeof setTimeout> | undefined
        const deadline = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STOP_WAIT_MS)
        })
        try {
          await Promise.race([launcher.beforeTake(taskId), deadline])
          if (task.stopping?.length) {
            launcher.pump()
            await Promise.race([launcher.settled(), deadline])
          }
        } finally {
          clearTimeout(timer)
        }
        const deleted = await engine.deleteArchived(taskId)
        deps.changed()
        return deleted
      },
    },

    'task.note': {
      allowed: ['id', 'text'],
      async run(input) {
        const text = (read.text(input, 'text', { max: LIMITS.note, required: true }) as string).trim()
        return engine.note(id(input), text, owner)
      },
    },

    // The owner may link a chat by the app's own address; agents may not.
    'task.link': {
      allowed: ['id', 'kind', 'url', 'title'],
      async run(input) {
        const link = read.link({ kind: input.kind, url: input.url, ...(input.title === undefined ? {} : { title: input.title }) }, 'link', true)
        return engine.link(id(input), link, owner)
      },
    },

    'task.send-back': {
      allowed: ['id', 'note'],
      async run(input, context) {
        const note = (read.text(input, 'note', { max: LIMITS.note, required: true }) as string).trim()
        if (!note) throw new read.InputError('Write a note for the agent before you send the task back.')
        return launcher.sendBack(id(input), note, context.commandId, context.guard)
      },
    },

    'task.set-start': {
      allowed: ['id', 'start'],
      async run(input) {
        if (!('start' in input)) throw new read.InputError('"start" is required: null, a time, or the limit’s reset.')
        const taskId = id(input)
        const start = readStart(input.start)
        if (start === null) return engine.setStart(taskId, null)
        const [task, settings] = await Promise.all([engine.get(taskId), engine.settings()])
        const cli = task.cli ?? settings.cli
        const model = task.model ?? settings.model
        // The board starts a task at its time only on a CLI whose limit it can check.
        if (!cli) throw new OpError('invalid', 'Choose a CLI for this task, or a default CLI for the board, before you give it a start.')
        if (start.kind === 'now') return engine.setStart(taskId, { kind: 'at', at: deps.now() })
        if (start.kind === 'at') {
          // A minute's grace, because a moment is chosen on a whole minute.
          if (start.at < deps.now() - 60_000) throw new OpError('invalid', 'Choose a moment that is not in the past.')
          return engine.setStart(taskId, { kind: 'at', at: start.at })
        }
        const state = deps.limits.current(cli, model)
        if (!state.known) {
          throw new OpError('invalid', 'BuildDog does not report a plan limit for this task’s CLI, so it cannot wait for the limit to reset.')
        }
        if (state.resetsAt === null) throw new OpError('invalid', 'BuildDog does not know yet when this CLI’s limit resets. Try again later.')
        const rule: StartRule = { kind: 'reset', after: state.resetsAt + RESET_MARGIN_MS }
        return engine.setStart(taskId, rule)
      },
    },

    'task.set-agent': {
      allowed: ['id', 'cli', 'model'],
      async run(input) {
        const cli = read.agentId(input, 'cli')
        const model = read.agentId(input, 'model')
        return engine.setAgent(id(input), cli ?? null, model ?? null)
      },
    },

    'feature.list': {
      allowed: [],
      async run(_input, context) {
        return engine.features(context.project)
      },
    },

    'feature.add': {
      allowed: ['name', 'body'],
      async run(input, context) {
        const name = read.text(input, 'name', { max: LIMITS.featureName, required: true, oneLine: true }) as string
        const body = read.text(input, 'body', { max: LIMITS.body })
        const feature = await engine.addFeature(projectOf(context), name, body ?? '')
        deps.changed()
        return feature
      },
    },

    'feature.edit': {
      allowed: ['id', 'name', 'body', 'archived'],
      async run(input) {
        const featureId = read.text(input, 'id', { max: 20, required: true, oneLine: true }) as string
        const name = read.text(input, 'name', { max: LIMITS.featureName, oneLine: true })
        const body = read.text(input, 'body', { max: LIMITS.body })
        const archived = read.bool(input, 'archived')
        if (name !== undefined && name.length === 0) throw new read.InputError('"name" must not be empty.')
        const feature = await engine.editFeature(featureId, {
          ...(name === undefined ? {} : { name }),
          ...(body === undefined ? {} : { body }),
          ...(archived === undefined ? {} : { archived }),
        })
        deps.changed()
        return feature
      },
    },

    'settings.set': {
      allowed: ['pickUpReady', 'maxAgents', 'cli', 'model'],
      async run(input) {
        const pickUpReady = read.bool(input, 'pickUpReady')
        const maxAgents = read.integer(input, 'maxAgents', 1, MAX_AGENTS_LIMIT)
        const cli = read.agentId(input, 'cli')
        const model = read.agentId(input, 'model')
        const settings = await engine.setSettings({
          ...(pickUpReady !== undefined ? { pickUpReady } : {}),
          ...(maxAgents !== undefined ? { maxAgents } : {}),
          ...(cli !== undefined ? { cli } : {}),
          ...(model !== undefined ? { model } : {}),
        })
        deps.changed()
        // Turning pick-up on, or allowing more agents, may start waiting tasks.
        launcher.pump()
        return settings
      },
    },
  }

  return {
    /** Runs an operation on input that a client sent, and answers its result or a refusal with a sentence. */
    async run<O extends OwnerOperation>(name: O, params: unknown, context: OwnerContext = {}): Promise<OwnerAnswer<OwnerResults[O]>> {
      const operation = operations[name] as Operation<OwnerResults[O]>
      try {
        const input = read.fields(params, operation.allowed)
        return { ok: true, result: await operation.run(input, context) }
      } catch (error) {
        if (error instanceof OpError) return { ok: false, code: error.code, message: error.message }
        if (error instanceof StoreError) return { ok: false, code: 'storage', message: error.message }
        if (error instanceof read.InputError) return { ok: false, code: 'invalid', message: error.message }
        throw error
      }
    },
  }
}
