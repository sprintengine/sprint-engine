// The worker's methods, which the board's surfaces call with
// `studio.methods<SprintMethods>()`. Each one names the workspace the surface
// is open in; the worker finds the board of that workspace's project.
//
// A surface stays live by listening for the worker's `board.changed` event
// (`studio.on('push', ...)`), whose payload names the board, and reading the
// board again. Events are not replayed, so a surface reads the board once when
// it opens and again on every event.

import type { MainHost, ModuleMethodAnswer, ModuleMethodContract, ModuleMethodRegistration } from '@builddog/extension-sdk'

import type { Boards } from './boards'
import type { Engine, FeatureView } from './engine'
import { OpError } from './errors'
import { boardKey, type Launcher, RESET_MARGIN_MS } from './launcher'
import {
  type BoardSettings,
  type Feature,
  LANE_TITLES,
  LANES,
  type Lane,
  LIMITS,
  MAX_AGENTS_LIMIT,
  normaliseUrl,
  type StartRule,
  type Task,
  type TaskRow,
} from './model'
import type { LimitSource, PullRequestSource } from './sources'
import { StoreError } from './store'
import * as read from './validate'

export type BoardView = {
  /** A short name for the board; `board.changed` events carry the same one. */
  board: string
  /** The name of the project's folder, which the board belongs to. */
  project: string
  lanes: Array<{ lane: Lane; title: string; tasks: TaskRow[] }>
  features: FeatureView[]
  settings: BoardSettings
  /** How many of the board's chats are working now. */
  running: number
  /** The tasks that one of the board's chats is working on or starting now. */
  working: string[]
  /** The CLIs whose plan limit the app reports, which may wait for a limit to reset. */
  limitClis: string[]
}

/**
 * One task as the board's drawer shows it: the task in full, as `task.get`
 * answers it, with what only the worker knows about it. The board's rows stay
 * as small as they are, so the drawer reads its task when it opens.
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
 * own clock, so the panel's clock never decides it. Null clears the start.
 */
export type StartInput = { kind: 'now' } | { kind: 'at'; at: number } | { kind: 'reset' } | null

type Ws = { workspaceId: string }
type Op<P, R> = { access: 'operate'; params: Ws & P; result: R; errors: string }
type Rd<P, R> = { access: 'read'; params: Ws & P; result: R; errors: string }

/** Every method a surface can call, with its params and its result. */
export type SprintMethods = {
  'board.get': Rd<{ includeArchived?: boolean }, BoardView>
  /** The rows of the archived tasks, the most recently changed first. */
  'board.archived': Rd<object, TaskRow[]>
  'task.get': Rd<{ id: string }, Task>
  'task.detail': Rd<{ id: string }, TaskDetail>
  /** `token` names the add, so the surface can match the saved task's row to the card it drew meanwhile. */
  'task.add': Op<{ title: string; body?: string; feature?: string; lane?: Lane; cli?: string; model?: string; token?: string }, Task>
  /** `titleWas` is the title, and `bodyMark` the `textMark` of the body, that the owner started editing from; a field that changed since is not overwritten. */
  'task.edit': Op<{ id: string; title?: string; body?: string; feature?: string | null; titleWas?: string; bodyMark?: string }, Task>
  /** `from` is the lane that the owner saw the task in, for a move that only makes sense from there; the move is refused when the task has left it. */
  'task.move': Op<{ id: string; lane: Lane; index?: number; from?: Lane }, Task>
  'task.archive': Op<{ id: string; archived: boolean }, Task>
  /** Deletes a task for good, archiving it first. Only the owner's surfaces call methods. */
  'task.delete': Op<{ id: string }, { id: string }>
  'task.note': Op<{ id: string; text: string }, Task>
  'task.link': Op<{ id: string; kind: string; url: string; title?: string }, Task>
  'task.send-back': Op<{ id: string; note: string }, { task: Task; delivered: boolean; reason?: string }>
  'task.set-start': Op<{ id: string; start: StartInput }, Task>
  'task.set-agent': Op<{ id: string; cli: string | null; model: string | null }, Task>
  'feature.list': Rd<object, FeatureView[]>
  'feature.add': Op<{ name: string; body?: string }, Feature>
  'feature.edit': Op<{ id: string; name?: string; body?: string; archived?: boolean }, Feature>
  'settings.get': Rd<object, BoardSettings>
  'settings.set': Op<{ pickUpReady?: boolean; maxAgents?: number; cli?: string | null; model?: string | null }, BoardSettings>
}

/** How long a delete waits for the board to stop the chat of the task that it deletes (ms). */
const STOP_WAIT_MS = 5_000

export type MethodDeps = {
  engine: Engine
  boards: Boards
  launcher: Launcher
  limits: LimitSource
  pullRequests: PullRequestSource
  now: () => number
  emit: MainHost['emit']
}

export function createMethods(deps: MethodDeps) {
  const { engine, boards, launcher } = deps

  // Wraps a reader that throws InputError into the validator BuildDog wants,
  // and a handler that throws OpError into a refusal.
  function method<C extends ModuleMethodContract>(
    access: C['access'],
    allowed: readonly string[],
    reader: (input: read.Fields) => Omit<C['params'], 'workspaceId'>,
    handler: (root: string, params: C['params'], commandId: string | undefined) => Promise<C['result']>,
  ): ModuleMethodRegistration<C> {
    return {
      access,
      params: (value) => {
        try {
          const input = read.fields(value, ['workspaceId', ...allowed])
          return { ok: true, params: { ...reader(input), workspaceId: read.workspaceId(input) } as C['params'] }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },
      handler: async (params, context): Promise<ModuleMethodAnswer<C>> => {
        try {
          const workspaceId = (params as Ws).workspaceId
          const root = await boards.rootFor(workspaceId)
          await engine.rememberHome(root, workspaceId, true)
          return { ok: true, result: await handler(root, params, context.commandId) }
        } catch (error) {
          if (error instanceof OpError) return { ok: false, code: error.code, message: error.message } as ModuleMethodAnswer<C>
          if (error instanceof StoreError) return { ok: false, code: 'storage', message: error.message } as ModuleMethodAnswer<C>
          if (error instanceof read.InputError) return { ok: false, code: 'invalid', message: error.message } as ModuleMethodAnswer<C>
          throw error
        }
      },
    }
  }

  const id = (input: read.Fields) => read.taskId(input) as string
  const changed = (root: string) => deps.emit('board.changed', { board: boardKey(root) })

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

  const methods: { [M in keyof SprintMethods]: ModuleMethodRegistration<SprintMethods[M]> } = {
    'board.get': method<SprintMethods['board.get']>('read', ['includeArchived'], (input) => {
      const includeArchived = read.bool(input, 'includeArchived')
      return includeArchived === undefined ? {} : { includeArchived }
    }, async (root, params) => {
      const [rows, features, settings, activity] = await Promise.all([
        engine.list(root, { includeArchived: params.includeArchived ?? false }),
        engine.features(root),
        engine.settings(root),
        launcher.activity(root),
      ])
      return {
        board: boardKey(root),
        project: root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || root,
        lanes: LANES.map((lane) => ({ lane, title: LANE_TITLES[lane], tasks: rows.filter((row) => row.lane === lane) })),
        features,
        settings,
        running: activity.running,
        working: activity.working,
        limitClis: deps.limits.supported(),
      }
    }),

    'board.archived': method<SprintMethods['board.archived']>('read', [], () => ({}), async (root) =>
      (await engine.list(root, { includeArchived: true })).filter((row) => row.archived).sort((a, b) => b.updatedAt - a.updatedAt),
    ),

    'task.get': method<SprintMethods['task.get']>('read', ['id'], (input) => ({ id: id(input) }), (root, params) =>
      engine.get(root, params.id),
    ),

    'task.detail': method<SprintMethods['task.detail']>('read', ['id'], (input) => ({ id: id(input) }), async (root, params) => {
      const task = await engine.get(root, params.id)
      const closed = task.links
        .filter((link) => link.kind === 'pull_request' && !task.merged?.includes(normaliseUrl(link.url)) && deps.pullRequests.closed(normaliseUrl(link.url)))
        .map((link) => link.url)
      const chatName = task.holder?.ownChat ? await launcher.chatName(task.holder.agentId) : undefined
      return { task, closed, ...(chatName ? { chatName } : {}) }
    }),

    'task.add': method<SprintMethods['task.add']>('operate', ['title', 'body', 'feature', 'lane', 'cli', 'model', 'token'], (input) => {
      const result: Omit<SprintMethods['task.add']['params'], 'workspaceId'> = {
        title: read.text(input, 'title', { max: LIMITS.title, required: true, oneLine: true }) as string,
      }
      const body = read.text(input, 'body', { max: LIMITS.body })
      const feature = read.text(input, 'feature', { max: LIMITS.featureName, oneLine: true })
      const lane = read.lane(input, 'lane', ['triage', 'ready', 'in_progress'])
      const cli = read.agentId(input, 'cli')
      const model = read.agentId(input, 'model')
      if (body) result.body = body
      if (feature) result.feature = feature
      if (lane) result.lane = lane
      if (cli) result.cli = cli
      if (model) result.model = model
      if (input.token !== undefined) {
        if (typeof input.token !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(input.token)) {
          throw new read.InputError('"token" must be 1 to 40 letters, digits, "_" or "-".')
        }
        result.token = input.token
      }
      return result
    }, (root, params) => {
      const { workspaceId: _ws, ...input } = params
      return engine.add(root, input, { kind: 'owner' })
    }),

    'task.edit': method<SprintMethods['task.edit']>('operate', ['id', 'title', 'body', 'feature', 'titleWas', 'bodyMark'], (input) => {
      const result: Omit<SprintMethods['task.edit']['params'], 'workspaceId'> = { id: id(input) }
      const title = read.text(input, 'title', { max: LIMITS.title, oneLine: true })
      const body = read.text(input, 'body', { max: LIMITS.body })
      if (title !== undefined) {
        if (title.length === 0) throw new read.InputError('"title" must not be empty.')
        result.title = title
      }
      if (body !== undefined) result.body = body
      // The text as the task held it, unchanged: it is compared, never saved.
      const titleWas = read.text(input, 'titleWas', { max: LIMITS.title })
      const bodyMark = read.text(input, 'bodyMark', { max: 40 })
      if (titleWas !== undefined) result.titleWas = titleWas
      if (bodyMark !== undefined) result.bodyMark = bodyMark
      if (input.feature === null || input.feature === '') result.feature = null
      else {
        const feature = read.text(input, 'feature', { max: LIMITS.featureName, oneLine: true })
        if (feature !== undefined) result.feature = feature
      }
      return result
    }, (root, params) => {
      const { workspaceId: _ws, id: taskId, ...input } = params
      return engine.edit(root, taskId, input, { kind: 'owner' })
    }),

    'task.move': method<SprintMethods['task.move']>('operate', ['id', 'lane', 'index', 'from'], (input) => {
      const lane = read.lane(input, 'lane')
      if (!lane) throw new read.InputError('"lane" is required.')
      const index = read.integer(input, 'index', 0, 100_000)
      const from = read.lane(input, 'from')
      return { id: id(input), lane, ...(index === undefined ? {} : { index }), ...(from ? { from } : {}) }
    }, (root, params) => engine.move(root, params.id, params.lane, params.index, { kind: 'owner' }, params.from)),

    'task.archive': method<SprintMethods['task.archive']>('operate', ['id', 'archived'], (input) => {
      const archived = read.bool(input, 'archived')
      if (archived === undefined) throw new read.InputError('"archived" is required.')
      return { id: id(input), archived }
    }, (root, params) => engine.archive(root, params.id, params.archived, { kind: 'owner' })),

    'task.delete': method<SprintMethods['task.delete']>('operate', ['id'], (input) => ({ id: id(input) }), async (root, params) => {
      // A task that is not archived yet is archived first, which stops the
      // chat that the board started for it. The delete waits a little for
      // that stop, because the record is what names the chat to stop. A chat
      // that the board is still starting for the task finds it archived when
      // it is ready, and is stopped then, so the delete waits for that too.
      let task = await engine.get(root, params.id)
      if (!task.archived) task = await engine.archive(root, params.id, true, { kind: 'owner' })
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)))
      await Promise.race([launcher.beforeTake(root, params.id), deadline])
      if (task.stopping?.length) {
        launcher.pump(root)
        await Promise.race([launcher.settled(), deadline])
      }
      clearTimeout(timer)
      const deleted = await engine.deleteArchived(root, params.id)
      changed(root)
      return deleted
    }),

    'task.note': method<SprintMethods['task.note']>('operate', ['id', 'text'], (input) => ({
      id: id(input),
      text: (read.text(input, 'text', { max: LIMITS.note, required: true }) as string).trim(),
    }), (root, params) => engine.note(root, params.id, params.text, { kind: 'owner' })),

    'task.link': method<SprintMethods['task.link']>('operate', ['id', 'kind', 'url', 'title'], (input) => {
      // The owner may link a chat by the app's own address; agents may not.
      const link = read.link({ kind: input.kind, url: input.url, ...(input.title === undefined ? {} : { title: input.title }) }, 'link', true)
      return { id: id(input), ...link }
    }, (root, params) =>
      engine.link(root, params.id, { kind: read.linkKind(params.kind, 'kind'), url: params.url, ...(params.title ? { title: params.title } : {}) }, { kind: 'owner' }),
    ),

    'task.send-back': method<SprintMethods['task.send-back']>('operate', ['id', 'note'], (input) => ({
      id: id(input),
      note: (read.text(input, 'note', { max: LIMITS.note, required: true }) as string).trim(),
    }), (root, params, commandId) => launcher.sendBack(root, params.id, params.note, commandId)),

    'task.set-start': method<SprintMethods['task.set-start']>('operate', ['id', 'start'], (input) => {
      if (!('start' in input)) throw new read.InputError('"start" is required: null, a time, or the limit’s reset.')
      return { id: id(input), start: readStart(input.start) }
    }, async (root, params) => {
      const start = params.start
      if (start === null) return engine.setStart(root, params.id, null)
      const [task, settings] = await Promise.all([engine.get(root, params.id), engine.settings(root)])
      const cli = task.cli ?? settings.cli
      const model = task.model ?? settings.model
      // The board starts a task at its time only on a CLI whose limit it can check.
      if (!cli) throw new OpError('invalid', 'Choose a CLI for this task, or a default CLI for the board, before you give it a start.')
      if (start.kind === 'now') return engine.setStart(root, params.id, { kind: 'at', at: deps.now() })
      if (start.kind === 'at') {
        // A minute's grace, because a moment is chosen on a whole minute.
        if (start.at < deps.now() - 60_000) throw new OpError('invalid', 'Choose a moment that is not in the past.')
        return engine.setStart(root, params.id, { kind: 'at', at: start.at })
      }
      if (!deps.limits.current(cli, model).known) {
        throw new OpError('invalid', 'BuildDog does not report a plan limit for this task’s CLI, so it cannot wait for the limit to reset.')
      }
      const resetsAt = deps.limits.current(cli, model).resetsAt
      if (resetsAt === null) throw new OpError('invalid', 'BuildDog does not know yet when this CLI’s limit resets. Try again later.')
      const rule: StartRule = { kind: 'reset', after: resetsAt + RESET_MARGIN_MS }
      return engine.setStart(root, params.id, rule)
    }),

    'task.set-agent': method<SprintMethods['task.set-agent']>('operate', ['id', 'cli', 'model'], (input) => {
      const cli = read.agentId(input, 'cli')
      const model = read.agentId(input, 'model')
      return { id: id(input), cli: cli ?? null, model: model ?? null }
    }, (root, params) => engine.setAgent(root, params.id, params.cli, params.model)),

    'feature.list': method<SprintMethods['feature.list']>('read', [], () => ({}), (root) => engine.features(root)),

    'feature.add': method<SprintMethods['feature.add']>('operate', ['name', 'body'], (input) => {
      const name = read.text(input, 'name', { max: LIMITS.featureName, required: true, oneLine: true }) as string
      const body = read.text(input, 'body', { max: LIMITS.body })
      return { name, ...(body ? { body } : {}) }
    }, async (root, params) => {
      const feature = await engine.addFeature(root, params.name, params.body ?? '')
      changed(root)
      return feature
    }),

    'feature.edit': method<SprintMethods['feature.edit']>('operate', ['id', 'name', 'body', 'archived'], (input) => {
      const featureId = read.text(input, 'id', { max: 20, required: true, oneLine: true }) as string
      const name = read.text(input, 'name', { max: LIMITS.featureName, oneLine: true })
      const body = read.text(input, 'body', { max: LIMITS.body })
      const archived = read.bool(input, 'archived')
      if (name !== undefined && name.length === 0) throw new read.InputError('"name" must not be empty.')
      return { id: featureId, ...(name === undefined ? {} : { name }), ...(body === undefined ? {} : { body }), ...(archived === undefined ? {} : { archived }) }
    }, async (root, params) => {
      const { workspaceId: _ws, id: featureId, ...input } = params
      const feature = await engine.editFeature(root, featureId, input)
      changed(root)
      return feature
    }),

    'settings.get': method<SprintMethods['settings.get']>('read', [], () => ({}), (root) => engine.settings(root)),

    'settings.set': method<SprintMethods['settings.set']>('operate', ['pickUpReady', 'maxAgents', 'cli', 'model'], (input) => {
      const result: Omit<SprintMethods['settings.set']['params'], 'workspaceId'> = {}
      const pickUpReady = read.bool(input, 'pickUpReady')
      const maxAgents = read.integer(input, 'maxAgents', 1, MAX_AGENTS_LIMIT)
      const cli = read.agentId(input, 'cli')
      const model = read.agentId(input, 'model')
      if (pickUpReady !== undefined) result.pickUpReady = pickUpReady
      if (maxAgents !== undefined) result.maxAgents = maxAgents
      if (cli !== undefined) result.cli = cli
      if (model !== undefined) result.model = model
      return result
    }, async (root, params) => {
      const { workspaceId: _ws, ...patch } = params
      const settings = await engine.setSettings(root, patch)
      changed(root)
      // Turning pick-up on, or allowing more agents, may start waiting tasks.
      launcher.pump(root)
      return settings
    }),
  }
  return methods
}
