// The seven tools agents use to record their own work on the board.
//
// extension.json declares each tool with the same name, description, access
// and schema as `TOOL_SPECS` below; a test keeps the two equal, because the
// declaration is what agents see and the registration must take no more.
//
// The board is one for the server and holds every project's tasks. A call
// names its project through the calling chat (the call's metadata carries the
// chat's workspace, agent and CLI), so an agent never has to say which project
// it means, and the chat that takes a task is linked to it. A task id is
// unique on the board, so a call that names one needs no project.

import type { McpConnectionContext, McpToolRegistration, McpToolResult } from '@builddog/extension-sdk'

import type { Caller, Engine } from './engine'
import { OpError } from './errors'
import { describeWho, LANE_TITLES, LIMITS, type Task, type TaskRow } from './model'
import type { Projects } from './projects'
import { fenced } from './prompt'
import { StoreError } from './store'
import * as read from './validate'

export type ToolSpec = {
  name: string
  description: string
  access: 'read' | 'operate'
  inputSchema: Record<string, unknown>
}

const idSchema = { type: 'string', description: 'The task id, such as "t12".' }

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'sprint_list',
    description:
      "List this project's tasks on the board as short rows: id, title, lane, feature, who holds it and any review request. Use it to see what is already on the board before you add a task, or to find the id of a task you were told about. It never returns task bodies, so it is cheap; call sprint_get to read one task. Done and archived tasks are left out unless you ask for the done lane or set includeDone.",
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        lane: { type: 'string', enum: ['triage', 'ready', 'in_progress', 'in_review', 'done'], description: 'Only the tasks in this lane.' },
        feature: { type: 'string', description: 'Only the tasks of this feature, by id or name.' },
        text: { type: 'string', description: 'Only the tasks whose title contains this text.' },
        includeDone: { type: 'boolean', description: 'Also list the tasks in Done.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sprint_get',
    description:
      'Read one task in full: its Markdown body, its links, the log of notes, the chat that holds it and any review request. Read it before you start work on a task, and again when you come back to one, because the owner may have left you a note in the log.',
    access: 'read',
    inputSchema: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'sprint_add',
    description:
      'Record a task on the board. Use it when you notice work worth doing later, which goes to Triage for the owner to decide on, or when you start work that is not on the board yet: set lane to in_progress and this chat holds the new task. Only the title is required. Call sprint_list first so that you do not add a task that is already there.',
    access: 'operate',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A short title that says what the work is.' },
        body: { type: 'string', description: 'What the work is and why, in Markdown.' },
        feature: { type: 'string', description: 'The feature this task belongs to, by id or name. A new name makes a new feature.' },
        lane: { type: 'string', enum: ['triage', 'in_progress'], description: 'triage (the default) for an idea, or in_progress for work this chat is doing now.' },
        links: {
          type: 'array',
          description: 'Links to attach at once.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['pull_request', 'mockup', 'chat', 'other'] },
              url: { type: 'string' },
              title: { type: 'string' },
            },
            required: ['kind', 'url'],
            additionalProperties: false,
          },
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'sprint_take',
    description:
      "Take a Ready task, so that this chat holds it and it moves to In progress. Name the task with id, or leave id out to take this project's next Ready task in the owner's order. Taking is atomic: when another agent took the task first you are told so, and you should not work on it. Call this before you start work on a task from the board. It answers with the task in full.",
    access: 'operate',
    inputSchema: { type: 'object', properties: { id: idSchema }, additionalProperties: false },
  },
  {
    name: 'sprint_note',
    description:
      "Add a note to a task's log. Use it for what a later reader should know: a decision and why you made it, something you found, what is left to do, or why you stopped. The log keeps only its 200 most recent notes, so keep each note short. Only a task of this chat's own project takes a note.",
    access: 'operate',
    inputSchema: {
      type: 'object',
      properties: { id: idSchema, text: { type: 'string', description: 'The note, in a few plain sentences.' } },
      required: ['id', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'sprint_link',
    description:
      'Attach a link to a task: the pull request you opened (kind pull_request), a mock-up (mockup), a chat (chat) or anything else (other). Attach your pull request as soon as you open it, because the task moves to Done by itself when that pull request merges. Only a task of this chat\'s own project takes a link.',
    access: 'operate',
    inputSchema: {
      type: 'object',
      properties: {
        id: idSchema,
        kind: { type: 'string', enum: ['pull_request', 'mockup', 'chat', 'other'] },
        url: { type: 'string', description: 'The full address.' },
        title: { type: 'string', description: 'A short title for the link.' },
      },
      required: ['id', 'kind', 'url'],
      additionalProperties: false,
    },
  },
  {
    name: 'sprint_review',
    description:
      'Move a task to In review and ask the owner one thing about it, in one line. Use it only when the owner must look at something or decide something before the work can go on: a design choice, an unclear requirement, a result to approve. Do not use it for a pull request that only needs the usual review; a task whose pull request is open stays In progress.',
    access: 'operate',
    inputSchema: {
      type: 'object',
      properties: {
        id: idSchema,
        request: { type: 'string', description: 'One line that says what you ask the owner.' },
      },
      required: ['id', 'request'],
      additionalProperties: false,
    },
  },
]

export type ToolDeps = {
  engine: Engine
  projects: Projects
  /** Whether the extension started this chat, and the model it runs on when known. */
  chatInfo(agentId: string | undefined): Promise<{ ownChat: boolean; model?: string }>
  /** Waits for a chat the board is starting for this task, so that its take is decided after the chat is recorded. */
  beforeTake(id: string): Promise<void>
}

const ok = (text: string, structured?: Record<string, unknown>): McpToolResult => ({
  content: [{ type: 'text', text }],
  ...(structured ? { structuredContent: structured } : {}),
})
const refuse = (text: string): McpToolResult => ({ content: [{ type: 'text', text }], isError: true })

// A chat that BuildDog started connects with its launch token, so its calls
// arrive as a verified `studio-agent`. Anything else only claims its ids: its
// workspace still picks the board, which any local caller could reach anyway,
// but it holds no task and passes no holder check.
function callerOf(context: McpConnectionContext | undefined): Caller {
  const metadata = context?.metadata
  const verified = metadata?.kind === 'studio-agent' && metadata.verified === true
  const caller: Caller = { verified }
  if (metadata?.workspaceId) caller.workspaceId = metadata.workspaceId
  if (!verified) return caller
  if (metadata.agentId) caller.agentId = metadata.agentId
  if (metadata.cliId) caller.cliId = metadata.cliId
  if (metadata.agentName) caller.name = metadata.agentName
  return caller
}

const when = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

function holderWords(holder: TaskRow['holder'] | Task['holder'], caller: Caller): string {
  if (!holder) return ''
  if (caller.agentId && holder.agentId === caller.agentId) return 'held by this chat'
  return holder.cliId ? `held by a ${holder.cliId} chat` : 'held by a chat'
}

export function rowLine(row: TaskRow, caller: Caller, featureName?: string): string {
  const parts = [`${row.id} [${LANE_TITLES[row.lane]}] ${row.title}`]
  if (featureName) parts.push(`feature ${featureName}`)
  const held = holderWords(row.holder, caller)
  if (held) parts.push(held)
  if (row.review) parts.push(`asks: ${row.review}`)
  return parts.join('; ')
}

export function renderTask(task: Task, caller: Caller, featureName?: string): string {
  const facts = [`${LANE_TITLES[task.lane]}.`]
  if (featureName) facts.push(`Feature ${featureName}.`)
  const held = holderWords(task.holder, caller)
  if (held) facts.push(`${held.charAt(0).toUpperCase()}${held.slice(1)}.`)
  if (task.archived) facts.push('Archived.')
  const lines = [`# ${task.id} ${task.title}`, '', facts.join(' ')]
  if (task.review) lines.push('', `The owner is asked: ${task.review}`)
  // The body and each note are fenced when they span lines, so that nothing
  // an agent writes can look like a heading or a log entry of the board's own.
  const body = task.body.trim()
  lines.push('', '## Body', '', ...(body ? fenced(body, 'markdown') : ['The task has no body beyond its title.']))
  if (task.links.length > 0) {
    lines.push('', '## Links', '')
    for (const link of task.links) lines.push(`- ${link.kind}: ${link.url}${link.title ? ` (${link.title})` : ''}`)
  }
  lines.push('', '## Log, oldest first', '')
  if (task.logDropped) lines.push(`${task.logDropped} older ${task.logDropped === 1 ? 'note was' : 'notes were'} dropped to keep the task small.`, '')
  for (const note of task.log) {
    const head = `- ${when(note.at)}, ${describeWho(note.who)}:`
    if (/[\r\n\u2028\u2029]/.test(note.text)) lines.push(head, ...fenced(note.text).map((line) => `  ${line}`))
    else lines.push(`${head} ${note.text}`)
  }
  return lines.join('\n')
}

/** The handlers for every tool in `TOOL_SPECS`. */
export function createTools(deps: ToolDeps): McpToolRegistration[] {
  const { engine, projects } = deps

  /**
   * Refuses a change to a task of another project. A chat reads any task by
   * its id, but notes and links only on its own project's tasks, so a chat
   * that names the wrong id does not write into another project's work.
   */
  const ownProject = async (id: string, caller: Caller, what: string): Promise<void> => {
    const task = await engine.get(id)
    const project = await projects.projectForCall(caller.workspaceId)
    if (task.project === project) return
    throw new OpError('not_allowed', `Task ${task.id} belongs to another project, so this chat may not ${what} it. sprint_get still reads it.`)
  }

  const featureNames = async (project?: string): Promise<Map<string, string>> => {
    const index = await engine.readIndex()
    return new Map(index.features.filter((feature) => project === undefined || feature.project === project).map((feature) => [feature.id, feature.name]))
  }

  const handlers: Record<string, (args: Record<string, unknown>, caller: Caller) => Promise<McpToolResult>> = {
    async sprint_list(args, caller) {
      const input = read.fields(args, ['lane', 'feature', 'text', 'includeDone'])
      const lane = read.lane(input, 'lane')
      const feature = read.text(input, 'feature', { max: LIMITS.featureName, oneLine: true })
      const text = read.text(input, 'text', { max: LIMITS.title, oneLine: true })
      const includeDone = read.bool(input, 'includeDone') ?? false
      const project = await projects.projectForCall(caller.workspaceId)
      const names = await featureNames(project)
      let featureId: string | undefined
      if (feature) {
        featureId = [...names].find(([id, name]) => id === feature || name.toLowerCase() === feature.toLowerCase())?.[0]
        if (!featureId) return ok(`There is no feature named ${feature} in this project.`, { tasks: [] })
      }
      const rows = (await engine.list({ project, ...(lane ? { lane } : {}), ...(featureId ? { featureId } : {}), ...(text ? { text } : {}) }))
        .filter((row) => lane === 'done' || includeDone || row.lane !== 'done')
      if (rows.length === 0) return ok('No tasks match.', { tasks: [] })
      const shown = rows.slice(0, 200)
      const lines = shown.map((row) => rowLine(row, caller, row.featureId ? names.get(row.featureId) : undefined))
      if (rows.length > shown.length) lines.push(`…and ${rows.length - shown.length} more. Narrow the list with lane, feature or text.`)
      return ok(lines.join('\n'), {
        tasks: shown.map((row) => ({
          id: row.id,
          title: row.title,
          lane: row.lane,
          ...(row.featureId ? { feature: names.get(row.featureId) ?? row.featureId } : {}),
          ...(row.holder ? { heldByThisChat: row.holder.agentId === caller.agentId } : {}),
          ...(row.review ? { review: row.review } : {}),
        })),
      })
    },

    async sprint_get(args, caller) {
      const input = read.fields(args, ['id'])
      const id = read.taskId(input) as string
      const task = await engine.get(id)
      const names = await featureNames()
      return ok(renderTask(task, caller, task.featureId ? names.get(task.featureId) : undefined), { task })
    },

    async sprint_add(args, caller) {
      const input = read.fields(args, ['title', 'body', 'feature', 'lane', 'links'])
      const title = read.text(input, 'title', { max: LIMITS.title, required: true, oneLine: true }) as string
      const body = read.text(input, 'body', { max: LIMITS.body })
      const feature = read.text(input, 'feature', { max: LIMITS.featureName, oneLine: true })
      const lane = read.lane(input, 'lane', ['triage', 'in_progress'])
      let links: ReturnType<typeof read.link>[] | undefined
      if (input.links !== undefined) {
        if (!Array.isArray(input.links)) throw new read.InputError('"links" must be a list.')
        if (input.links.length > LIMITS.links) throw new read.InputError(`A task keeps at most ${LIMITS.links} links.`)
        links = input.links.map((link, i) => read.link(link, `links[${i}]`))
      }
      const project = await projects.projectForCall(caller.workspaceId)
      const info = await deps.chatInfo(caller.agentId)
      const task = await engine.add(
        project,
        { title, ...(body ? { body } : {}), ...(feature ? { feature } : {}), ...(lane ? { lane } : {}), ...(links ? { links } : {}) },
        { kind: 'agent', caller },
        info,
      )
      const where = task.lane === 'in_progress' ? 'In progress, held by this chat' : 'Triage'
      return ok(`Added ${task.id} to ${where}.`, { id: task.id, lane: task.lane })
    },

    async sprint_take(args, caller) {
      const input = read.fields(args, ['id'])
      const id = read.taskId(input, 'id', false)
      const project = await projects.projectForCall(caller.workspaceId)
      if (id) await deps.beforeTake(id)
      const info = await deps.chatInfo(caller.agentId)
      const taken = await engine.take(project, id, caller, info)
      if (!taken) return ok('No task of this project is Ready to take. Ask the owner, or call sprint_list to see the board.', { task: null })
      const names = await featureNames()
      const lead = taken.already ? `This chat already holds ${taken.task.id}.` : `This chat now holds ${taken.task.id}.`
      return ok(`${lead}\n\n${renderTask(taken.task, caller, taken.task.featureId ? names.get(taken.task.featureId) : undefined)}`, {
        task: taken.task,
      })
    },

    async sprint_note(args, caller) {
      const input = read.fields(args, ['id', 'text'])
      const id = read.taskId(input) as string
      const text = read.text(input, 'text', { max: LIMITS.note, required: true }) as string
      await ownProject(id, caller, 'add a note to')
      const task = await engine.note(id, text.trim(), { kind: 'agent', caller })
      return ok(`Noted on ${task.id}.`, { id: task.id, notes: task.log.length })
    },

    async sprint_link(args, caller) {
      const input = read.fields(args, ['id', 'kind', 'url', 'title'])
      const id = read.taskId(input) as string
      const kind = read.linkKind(input.kind, 'kind')
      const url = read.linkAddress(kind, input.url, 'url')
      const title = read.text(input, 'title', { max: LIMITS.linkTitle, oneLine: true })
      await ownProject(id, caller, 'add a link to')
      const task = await engine.link(id, { kind, url, ...(title ? { title } : {}) }, { kind: 'agent', caller })
      const after = kind === 'pull_request' ? ' The task moves to Done by itself when it merges.' : ''
      return ok(`Linked to ${task.id}.${after}`, { id: task.id, links: task.links.length })
    },

    async sprint_review(args, caller) {
      const input = read.fields(args, ['id', 'request'])
      const id = read.taskId(input) as string
      const request = read.text(input, 'request', { max: LIMITS.review, required: true, oneLine: true }) as string
      const task = await engine.review(id, request, { kind: 'agent', caller })
      return ok(`${task.id} is In review. The owner will answer, and a note from them comes back to this chat or into the task's log.`, {
        id: task.id,
        lane: task.lane,
      })
    },
  }

  return TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    mutates: spec.access === 'operate',
    handler: async (args, context) => {
      const caller = callerOf(context)
      try {
        return await (handlers[spec.name] as (typeof handlers)[string])(args ?? {}, caller)
      } catch (error) {
        if (error instanceof read.InputError || error instanceof OpError || error instanceof StoreError) return refuse(error.message)
        throw error
      }
    },
  }))
}

