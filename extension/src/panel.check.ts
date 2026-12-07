// The states that `npm run check` renders the board panel in, and that
// `builddog-extension shot --scenario` pictures. "empty" reads the real
// worker's empty board; "sample" answers board.get with a board that holds a
// task of every kind, so each kind of card can be seen.

import { defineCheck, hostError } from '@builddog/extension-sdk/testing'

import type { BoardView } from './methods'
import type { Lane, TaskRow } from './model'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** A board with a task of every kind, its times counted back from `now`. */
export function sampleBoard(now = Date.now()): BoardView {
  const row = (id: string, lane: Lane, title: string, more: Partial<TaskRow> = {}): TaskRow => ({
    id,
    title,
    lane,
    order: Number(id.slice(1)) * 1024,
    archived: false,
    pullRequests: [],
    updatedAt: now,
    laneSince: now - 30 * MINUTE,
    ...more,
  })
  const chat = (cliId: string, model: string) => ({ workspaceId: 'ws-app', agentId: `chat-${cliId}`, cliId, model, ownChat: true })
  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(9, 0, 0, 0)
  const tasks: TaskRow[] = [
    row('t1', 'triage', 'Import the roadmap page’s items', { featureId: 'f1', note: 'There are 352 items, each with its notes and pull request numbers.' }),
    row('t2', 'triage', 'Show the board on the phone', { featureId: 'f1', mockup: true, laneSince: now - 3 * 24 * HOUR }),
    row('t3', 'triage', 'Remember the last feature for each project', { featureId: 'f2' }),
    row('t4', 'ready', 'Start agents when a task becomes ready', { featureId: 'f1', cli: 'claude-code', model: 'claude-opus-5-5', mockup: true }),
    row('t5', 'ready', 'Send a task back from review with a note', { featureId: 'f1', start: { kind: 'at', at: tomorrow.getTime() } }),
    row('t6', 'ready', 'Radius tokens in the theme contract', {
      featureId: 'f2',
      cli: 'codex',
      model: 'gpt-6.1-sol',
      limitWait: { cli: 'codex', model: 'gpt-6.1-sol', until: now + 2 * HOUR, since: now },
    }),
    row('t7', 'ready', 'Export a board as a file', {
      featureId: 'f2',
      launch: { at: now, commandId: '', failed: 'The chat for this task could not be started: its worktree could not be made.' },
    }),
    row('t8', 'in_progress', 'Task tools that agents call', {
      featureId: 'f1',
      holder: chat('claude-code', 'claude-opus-5-5'),
      note: 'Wrote sprint_take and sprint_note. Now testing two agents taking the same task.',
      laneSince: now - 24 * MINUTE,
    }),
    row('t9', 'in_progress', 'Tasks stored per project', {
      featureId: 'f1',
      holder: chat('codex', 'gpt-6.1-sol'),
      note: 'The pull request is open and its checks are running.',
      pullRequests: ['https://github.com/example/app/pull/843'],
      laneSince: now - 2 * HOUR,
    }),
    row('t10', 'in_review', 'Empty lanes say what empty means', {
      featureId: 'f1',
      holder: chat('claude-code', 'claude-opus-5-5'),
      review: 'Is “Nothing is waiting on you” the right wording for an empty In review lane?',
      pullRequests: ['https://github.com/example/app/pull/846'],
      mockup: true,
      laneSince: now - 20 * MINUTE,
    }),
    row('t11', 'done', 'One environment list in the interface', {
      featureId: 'f2',
      pullRequests: ['https://github.com/example/app/pull/785'],
      merged: ['https://github.com/example/app/pull/785'],
      laneSince: now - 4 * 24 * HOUR,
    }),
  ]
  const lanes: Array<[Lane, string]> = [
    ['triage', 'Triage'],
    ['ready', 'Ready'],
    ['in_progress', 'In progress'],
    ['in_review', 'In review'],
    ['done', 'Done'],
  ]
  const feature = (id: string, name: string) => {
    const mine = tasks.filter((task) => task.featureId === id)
    const counts = Object.fromEntries(lanes.map(([lane]) => [lane, mine.filter((task) => task.lane === lane).length])) as Record<Lane, number>
    return { id, name, body: '', archived: false, createdAt: now, updatedAt: now, counts, total: mine.length }
  }
  return {
    board: 'sample',
    project: 'app',
    lanes: lanes.map(([lane, title]) => ({ lane, title, tasks: tasks.filter((task) => task.lane === lane) })),
    features: [feature('f1', 'Sprint Engine extension'), feature('f2', 'Extension system')],
    settings: { pickUpReady: true, maxAgents: 3, cli: 'claude-code' },
    running: 1,
    working: ['t8'],
    limitClis: ['claude-code', 'codex'],
  }
}

const sample = (params: unknown) => {
  const { method } = params as { method: string }
  if (method === 'board.get') return { ok: true, result: sampleBoard() }
  throw hostError('unavailable')
}

export default defineCheck({
  empty: {},
  sample: { results: { 'worker.read': sample } },
  'sample, dark': { results: { 'worker.read': sample }, theme: 'dark' },
  'no project': { workspaceId: null },
  'worker down': {
    results: {
      'worker.read': () => {
        throw hostError('unavailable')
      },
    },
  },
})
