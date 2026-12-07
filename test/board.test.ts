// The board panel, booted as BuildDog boots it and used as the person would,
// against the real worker on the SDK's fake host.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { type MountedPanel, mountPanel, type PanelTreeNode } from '@builddog/extension-sdk/testing'

import { BODY_SHOWN, bodyToDraw } from '../extension/src/board/detail'
import { moveCard } from '../extension/src/board/state'
import { askDelete, closeDelete, closeDrawer, closeTask, openArchive, openTaskDrawer, writeReply } from '../extension/src/board/task-state'
import {
  ARCHIVED_SHOWN,
  type CardContext,
  DONE_SHOWN,
  FEATURE_NAME_MAX,
  FEATURES_SHOWN,
  featuresToDraw,
  footerOf,
  LANE_SHOWN,
  momentWords,
  supportingLine,
} from '../extension/src/board/view'
import type { BoardView, TaskDetail } from '../extension/src/methods'
import { type Lane, LIMITS, type Note, oneLine, type TaskRow } from '../extension/src/model'
import { NO_BOARD_AGENT } from '../extension/src/board/header'
import * as panel from '../extension/src/panel'
import { sampleBoard } from '../extension/src/panel.check'
import { ROOT, setup } from './harness'
import { manifest } from './manifest'

const ws = { workspaceId: 'ws-app' }

/** The chat runtimes that BuildDog's agent picker lists on this machine. */
const RUNTIMES = [
  { id: 'claude-code', label: 'Claude Code', available: true, models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }], lastSelected: true },
  { id: 'codex', label: 'Codex', available: true, models: [{ id: 'gpt-5.5', label: 'GPT 5.5' }], lastSelected: false },
]

async function open(options: Parameters<typeof setup>[0] = {}) {
  const board = await setup(options)
  const view = await mountPanel(panel, { manifest, main: board.fake, panelId: 'board', workspaceId: 'ws-app', chatRuntimes: RUNTIMES })
  await view.settled()
  return { ...board, view }
}

function nodes(tree: PanelTreeNode | null, type: string): PanelTreeNode[] {
  if (!tree) return []
  const found = tree.type === type ? [tree] : []
  for (const child of tree.children) if (typeof child !== 'string') found.push(...nodes(child, type))
  return found
}

/** The titles of the cards that a lane draws, in order. */
function cardsIn(view: MountedPanel, lane: Lane): string[] {
  const node = nodes(view.tree(), 'Lane').find((each) => each.props.id === lane)
  assert.ok(node, `the board draws the ${lane} lane`)
  return nodes(node, 'BoardCard').map((card) => String(card.props.title))
}

const moveCalls = (view: MountedPanel) =>
  view.studio.calls
    .filter((call) => call.method === 'worker.operate' && (call.params as { method: string }).method === 'task.move')
    .map((call) => {
      const { id, lane, index } = (call.params as { params: { id: string; lane: Lane; index?: number } }).params
      return { id, lane, index }
    })

test('the board draws five lanes with their glyphs, counts and empty words', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  await view.post('board.changed', { board: 'any' })
  await view.settled()
  const lanes = nodes(view.tree(), 'Lane')
  assert.deepEqual(
    lanes.map((lane) => [lane.props.id, lane.props.title, lane.props.icon]),
    [
      ['triage', 'Triage', 'lifecycle-idea'],
      ['ready', 'Ready', 'lifecycle-ready'],
      ['in_progress', 'In progress', 'lifecycle-in-progress'],
      ['in_review', 'In review', 'lifecycle-needs-input'],
      ['done', 'Done', 'lifecycle-done'],
    ],
  )
  assert.deepEqual(cardsIn(view, 'triage'), ['A'])
  assert.deepEqual(cardsIn(view, 'ready'), ['B'])
  assert.equal(lanes[3]?.props.emptyText, 'Nothing is waiting on you.')
  // The owner may move a task anywhere, so no lane refuses a drop.
  assert.ok(lanes.every((lane) => lane.props.acceptsDrop === undefined))
  assert.ok(view.find({ type: 'Heading', text: 'Sprint Engine' }))
  assert.ok(view.find({ type: 'Text', text: 'app' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('a drag to another lane and a keyboard move within a lane call task.move with the lane and the place', async () => {
  const { engine, owner, view } = await open()
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title }, owner)
  await view.post('board.changed', {})
  await view.settled()

  await view.move({ label: 'B' }, { toLaneId: 'ready', index: 0 })
  assert.deepEqual(cardsIn(view, 'ready'), ['B'], 'the card is drawn where it was dropped at once')
  await view.settled()
  // Option and the up arrow: C moves one step up its lane, above A.
  await view.move({ label: 'C' }, { index: 0 })
  await view.settled()

  assert.deepEqual(moveCalls(view), [
    { id: 't2', lane: 'ready', index: 0 },
    { id: 't3', lane: 'triage', index: 0 },
  ])
  assert.deepEqual(cardsIn(view, 'triage'), ['C', 'A'])
  assert.deepEqual(
    (await engine.list(ROOT)).map((row) => [row.title, row.lane]),
    [
      ['C', 'triage'],
      ['A', 'triage'],
      ['B', 'ready'],
    ],
  )
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('two moves of one card before the panel draws again leave it in one lane', async () => {
  const { engine, owner, view } = await open()
  for (const title of ['A', 'B']) await engine.add(ROOT, { title }, owner)
  await view.post('board.changed', {})
  await view.settled()

  // Both moves name Triage as where the person saw the card; the second is wrong by then.
  moveCard({ cardId: 't1', fromLaneId: 'triage', toLaneId: 'ready', index: 0 })
  moveCard({ cardId: 't1', fromLaneId: 'triage', toLaneId: 'in_progress', index: 0 })
  await view.settled()

  assert.deepEqual(cardsIn(view, 'triage'), ['B'])
  assert.deepEqual(cardsIn(view, 'ready'), [])
  assert.deepEqual(cardsIn(view, 'in_progress'), ['A'])
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_progress')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a refused move puts the card back and says why', async () => {
  const board = await setup()
  const refusal = 'The board could not save task.t1: the disk is full.'
  const view = await mountPanel(panel, {
    manifest,
    main: board.fake,
    panelId: 'board',
    workspaceId: 'ws-app',
    results: {
      'worker.operate': (params: unknown) => {
        const { method, params: inner } = params as { method: string; params: unknown }
        return method === 'task.move' ? { ok: false, code: 'storage', message: refusal } : board.fake.methods.operate(method, inner)
      },
    },
  })
  await board.fake.methods.operate('task.add', { ...ws, title: 'A' })
  await view.post('board.changed', {})
  await view.settled()
  await view.move({ label: 'A' }, { toLaneId: 'ready', index: 0 })
  await view.settled()
  assert.deepEqual(cardsIn(view, 'ready'), [])
  assert.deepEqual(cardsIn(view, 'triage'), ['A'])
  assert.deepEqual(view.studio.toasts.map((toast) => [toast.tone, toast.message]), [['error', refusal]])
  await view.unmount()
})

test('when a move is refused, the moves queued behind it are dropped, the board is read again, and one toast says why', async () => {
  const board = await setup()
  const refusal = 'The board could not save task.t1: the disk is full.'
  let moves = 0
  const view = await mountPanel(panel, {
    manifest,
    main: board.fake,
    panelId: 'board',
    workspaceId: 'ws-app',
    results: {
      'worker.operate': (params: unknown) => {
        const { method, params: inner } = params as { method: string; params: unknown }
        if (method === 'task.move' && ++moves === 1) return { ok: false, code: 'storage', message: refusal }
        return board.fake.methods.operate(method, inner)
      },
    },
  })
  for (const title of ['A', 'B']) await board.fake.methods.operate('task.add', { ...ws, title })
  await view.post('board.changed', {})
  await view.settled()
  // Three moves before the first is answered; the last names A's lane outright.
  moveCard({ cardId: 't1', fromLaneId: 'triage', toLaneId: 'ready', index: 0 })
  moveCard({ cardId: 't2', fromLaneId: 'triage', toLaneId: 'ready', index: 1 })
  moveCard({ cardId: 't1', fromLaneId: 'ready', toLaneId: 'in_progress', index: 0 })
  await view.settled()
  assert.equal(moves, 1, 'only the refused move reached the worker')
  assert.deepEqual(cardsIn(view, 'triage'), ['A', 'B'])
  assert.deepEqual(cardsIn(view, 'ready'), [])
  assert.deepEqual(cardsIn(view, 'in_progress'), [])
  assert.deepEqual((await board.engine.list(ROOT)).map((row) => row.lane), ['triage', 'triage'])
  assert.deepEqual(view.studio.toasts.map((toast) => toast.message), [refusal])
  await view.unmount()
})

test('a task typed in Triage’s foot is drawn at once and saved by the worker', async () => {
  const { engine, view } = await open()
  await view.type({ label: 'Add a task to Triage' }, 'Write the tests', { submit: true })
  assert.deepEqual(cardsIn(view, 'triage'), ['Write the tests'])
  assert.equal(view.valueOf({ label: 'Add a task to Triage' }), '')
  await view.settled()
  assert.deepEqual(cardsIn(view, 'triage'), ['Write the tests'])
  const [row] = await engine.list(ROOT)
  assert.equal(row?.title, 'Write the tests')
  const card = nodes(view.tree(), 'BoardCard')[0]
  assert.equal(card?.props.id, row?.id, 'the card takes the id that the worker gave the task')
  assert.equal(card?.props.draggable, true)
  await view.unmount()
})

test('a quick add draws one card when the board is read before the add answers, even for two adds with one title', async () => {
  const board = await setup()
  let view: MountedPanel | null = null
  const seen: string[][] = []
  view = await mountPanel(panel, {
    manifest,
    main: board.fake,
    panelId: 'board',
    workspaceId: 'ws-app',
    results: {
      'worker.operate': async (params: unknown) => {
        const { method, params: inner } = params as { method: string; params: unknown }
        // The worker saves the task and pushes board.changed; the panel reads the
        // board before the add's answer reaches it.
        const answer = await board.fake.methods.operate(method, inner)
        if (method === 'task.add' && view) {
          await new Promise((resolve) => setTimeout(resolve, 30))
          seen.push(cardsIn(view, 'triage'))
        }
        return answer
      },
    },
  })
  await view.type({ label: 'Add a task to Triage' }, 'Same', { submit: true })
  await view.type({ label: 'Add a task to Triage' }, 'Same', { submit: true })
  await view.settled()
  // While each add waited for its answer, its task showed once. Before the
  // fix, the read's row and the pending card both showed.
  assert.deepEqual(seen, [['Same'], ['Same', 'Same']])
  assert.equal((await board.engine.list(ROOT)).length, 2)
  assert.deepEqual(nodes(view.tree(), 'BoardCard').map((card) => card.props.id), ['t1', 't2'])
  assert.equal(view.find({ type: 'ListItem', label: 'Everything' })?.props.description, '0 of 2 done')
  await view.unmount()
})

test('a pending add with the same title as a saved task is still drawn until its own task arrives', async () => {
  const { drawnLanes } = await import('../extension/src/board/view')
  const view = sampleBoard(NOW)
  const triage = view.lanes[0]
  assert.ok(triage)
  triage.tasks.push({ ...rowOf('t3'), id: 't20', title: 'Same', addToken: 'run-1' })
  const lanes = drawnLanes(view, [], [
    { id: 'adding-run-1', token: 'run-1', title: 'Same' },
    { id: 'adding-run-2', token: 'run-2', title: 'Same' },
  ])
  assert.deepEqual(lanes.triage.filter((row) => row.title === 'Same').map((row) => row.id), ['t20', 'adding-run-2'])
})

test('choosing a feature shows only its tasks, and adds and moves keep to it', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Search one', feature: 'Search' }, owner)
  await engine.add(ROOT, { title: 'Billing one', feature: 'Billing' }, owner)
  await engine.add(ROOT, { title: 'Search two', feature: 'Search' }, owner)
  await view.post('board.changed', {})
  await view.settled()

  const search = view.find({ type: 'ListItem', label: 'Search' })
  assert.equal(search?.props.description, '0 of 2 done')
  assert.equal(view.find({ type: 'ListItem', label: 'Everything' })?.props.current, true)
  await view.press({ type: 'ListItem', label: 'Search' })
  assert.deepEqual(cardsIn(view, 'triage'), ['Search one', 'Search two'])
  assert.equal(view.find({ type: 'ListItem', label: 'Search' })?.props.current, true)

  // Below "Search two" on screen is below it among all of Triage's tasks too,
  // past "Billing one", which the board does not show.
  await view.move({ label: 'Search one' }, { index: 1 })
  await view.settled()
  assert.deepEqual(moveCalls(view), [{ id: 't1', lane: 'triage', index: 2 }])
  assert.deepEqual(
    (await engine.list(ROOT)).map((row) => row.title),
    ['Billing one', 'Search two', 'Search one'],
  )
  // And above "Search two" is just above it, not at the top of the lane.
  await view.move({ label: 'Search one' }, { index: 0 })
  await view.settled()
  assert.deepEqual(moveCalls(view)[1], { id: 't1', lane: 'triage', index: 1 })
  assert.deepEqual(
    (await engine.list(ROOT)).map((row) => row.title),
    ['Billing one', 'Search one', 'Search two'],
  )

  await view.type({ label: 'Add a task to Triage' }, 'Search three', { submit: true })
  await view.settled()
  const added = (await engine.list(ROOT)).find((row) => row.title === 'Search three')
  const features = await engine.features(ROOT)
  assert.equal(added?.featureId, features.find((feature) => feature.name === 'Search')?.id)

  await view.press({ type: 'ListItem', label: 'Everything' })
  assert.equal(cardsIn(view, 'triage').length, 4)
  await view.unmount()
})

test('a feature typed under the list is added and shown', async () => {
  const { engine, view } = await open()
  await view.type({ label: 'Add a feature' }, 'Onboarding', { submit: true })
  await view.settled()
  assert.equal((await engine.features(ROOT))[0]?.name, 'Onboarding')
  assert.equal(view.find({ type: 'ListItem', label: 'Onboarding' })?.props.current, true)
  assert.equal(view.valueOf({ label: 'Add a feature' }), '')
  await view.unmount()
})

test('the board’s agent is chosen in the header, and with one the switch turns pick-up on', async () => {
  const label = 'Agents pick up ready tasks, 3 at a time'
  const picker = { label: 'Agent for the board’s tasks' }
  const { engine, view } = await open({ boardCli: null })
  const off = view.find({ type: 'Switch', label })
  assert.equal(off?.props.checked, false)
  assert.equal(off?.props.disabled, true)
  assert.ok(view.find({ type: 'Text', text: NO_BOARD_AGENT }))
  // The picker stands on BuildDog's first runtime, which the board has not chosen.
  assert.equal(view.valueOf(picker), null)

  await view.pick(picker, { cli: 'codex', model: 'gpt-5.5', effort: 'high' })
  await view.settled()
  // The effort is not kept: the conversation service cannot start a chat with one.
  assert.deepEqual(await engine.settings(ROOT), { pickUpReady: false, maxAgents: 3, cli: 'codex', model: 'gpt-5.5' })
  assert.deepEqual(view.valueOf(picker), { cli: 'codex', model: 'gpt-5.5' })
  assert.equal(view.find({ type: 'Text', text: NO_BOARD_AGENT }), null)
  assert.equal(view.find({ type: 'Switch', label })?.props.disabled, undefined)
  await view.toggle({ label })
  await view.settled()
  assert.equal(view.valueOf({ label }), true)
  assert.equal((await engine.settings(ROOT)).pickUpReady, true)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('a refusal to change the switch is shown under it as the worker words it', async () => {
  const board = await setup()
  const refusal = 'The board could not save settings: the disk is full.'
  const view = await mountPanel(panel, {
    manifest,
    main: board.fake,
    panelId: 'board',
    workspaceId: 'ws-app',
    results: { 'worker.operate': () => ({ ok: false, code: 'storage', message: refusal }) },
  })
  await view.settled()
  const label = 'Agents pick up ready tasks, 3 at a time'
  await view.toggle({ label })
  await view.settled()
  assert.equal(view.valueOf({ label }), false)
  assert.ok(view.find({ type: 'Text', text: refusal }))
  await view.unmount()
})

// --- What a card shows --------------------------------------------------------

const NOW = new Date(2026, 11, 7, 10, 0).getTime()
const board = sampleBoard(NOW)
const rowOf = (id: string): TaskRow => {
  const row = board.lanes.flatMap((lane) => lane.tasks).find((task) => task.id === id)
  assert.ok(row)
  return row
}
const context: CardContext = {
  settings: board.settings,
  working: new Set(board.working),
  featureNames: new Map(board.features.map((feature) => [feature.id, feature.name])),
  everyFeature: true,
  now: NOW,
  locale: 'en-GB',
}
const footer = (id: string, more: Partial<CardContext> = {}) => footerOf(rowOf(id), { ...context, ...more })
const since = (at: number, format: 'duration' | 'short' = 'duration') => ({ kind: 'since', at, format })

test('a Triage card names its feature while every feature shows, and marks a mock-up', () => {
  assert.equal(supportingLine(rowOf('t1')), 'There are 352 items, each with its notes and pull request numbers.')
  assert.deepEqual(footer('t1'), [{ kind: 'text', text: 'Sprint Engine extension' }, since(NOW - 30 * 60_000)])
  assert.deepEqual(footer('t1', { everyFeature: false }), [since(NOW - 30 * 60_000)])
  assert.deepEqual(footer('t2').slice(1), [{ kind: 'mockup', label: 'It links to a mock-up' }, since(NOW - 3 * 24 * 3_600_000)])
})

test('a Ready card shows its agent and when it starts or why it waits', () => {
  assert.deepEqual(footer('t4').slice(0, 2), [
    { kind: 'agent', cli: 'claude-code', model: 'claude-opus-5-5' },
    { kind: 'text', text: 'Waits for a free agent' },
  ])
  // A task with no CLI of its own runs on the board's.
  assert.deepEqual(footer('t5').slice(0, 2), [
    { kind: 'agent', cli: 'claude-code' },
    { kind: 'text', text: 'Starts at 9:00 tomorrow' },
  ])
  assert.deepEqual(footer('t6')[1], { kind: 'text', text: 'Waits until 12:00 today' })
  // A chat that could not start says why on the card's supporting line.
  assert.match(supportingLine(rowOf('t7')) ?? '', /^The chat for this task could not be started/)
  assert.equal(footer('t7').find((part) => part.kind === 'text'), undefined)
  // With pick-up off, a Ready task waits for an agent to take it, and says nothing.
  assert.deepEqual(footer('t4', { settings: { ...board.settings, pickUpReady: false } }).map((part) => part.kind), ['agent', 'mockup', 'since'])
})

test('an In progress card shows its agent, a working mark, its pull request and its time in the lane', () => {
  assert.deepEqual(footer('t8'), [
    { kind: 'agent', cli: 'claude-code', model: 'claude-opus-5-5' },
    { kind: 'working', label: 'An agent is working on it now' },
    since(NOW - 24 * 60_000),
  ])
  assert.equal(supportingLine(rowOf('t8')), 'Wrote sprint_take and sprint_note. Now testing two agents taking the same task.')
  assert.deepEqual(footer('t9'), [
    { kind: 'agent', cli: 'codex', model: 'gpt-6.1-sol' },
    { kind: 'pull-request', merged: false, label: 'Pull request #843' },
    { kind: 'text', text: '#843' },
    since(NOW - 2 * 3_600_000),
  ])
})

test('an In review card leads with its question, and a Done card with its merged pull request', () => {
  assert.equal(supportingLine(rowOf('t10')), 'Is “Nothing is waiting on you” the right wording for an empty In review lane?')
  assert.deepEqual(footer('t10').map((part) => part.kind), ['agent', 'pull-request', 'text', 'mockup', 'since'])
  assert.deepEqual(footer('t11'), [
    { kind: 'pull-request', merged: true, label: 'Pull request #785, merged' },
    { kind: 'text', text: '#785' },
    since(NOW - 4 * 24 * 3_600_000, 'short'),
  ])
})

test('the merged mark is for a pull request whose merge BuildDog reported, not for Done', () => {
  const open = 'https://github.com/example/app/pull/900'
  const merged = 'https://github.com/example/app/pull/901'
  const done = (more: Partial<TaskRow>): TaskRow => ({ ...rowOf('t11'), pullRequests: [open], merged: [], ...more })
  // The owner dragged a task with an open pull request to Done.
  assert.deepEqual(footerOf(done({}), context)[0], { kind: 'pull-request', merged: false, label: 'Pull request #900' })
  // With several, the merged one is shown, wherever it is in the list.
  assert.deepEqual(footerOf(done({ pullRequests: [merged, open], merged: [merged] }), context).slice(0, 2), [
    { kind: 'pull-request', merged: true, label: 'Pull request #901, merged' },
    { kind: 'text', text: '#901' },
  ])
  // Without a merge, the newest.
  assert.equal((footerOf(done({ pullRequests: [merged, open] }), context)[0] as { label: string }).label, 'Pull request #900')
})

test('a moment reads time first: today, tomorrow or a date', () => {
  assert.equal(momentWords(new Date(2026, 11, 7, 22, 0).getTime(), NOW, 'en-GB'), '22:00 today')
  assert.equal(momentWords(new Date(2026, 11, 8, 9, 5).getTime(), NOW, 'en-GB'), '9:05 tomorrow')
  assert.equal(momentWords(new Date(2026, 11, 12, 9, 0).getTime(), NOW, 'en-GB'), '9:00 on 12 Dec')
})

test('the sample board draws every kind of card as BuildDog would, with no warnings', async () => {
  const view = await mountPanel(panel, {
    manifest,
    panelId: 'board',
    results: { 'worker.read': () => ({ ok: true, result: sampleBoard() }) },
  })
  await view.settled()
  assert.equal(nodes(view.tree(), 'BoardCard').length, 11)
  const card = nodes(view.tree(), 'BoardCard').find((each) => each.props.id === 't9')
  assert.deepEqual(
    card?.children.map((child) => (typeof child === 'string' ? child : child.type)),
    ['AgentIcon', 'Icon', 'Text', 'RelativeTime', 'Menu'],
  )
  assert.equal(nodes(card ?? null, 'AgentIcon')[0]?.props.model, 'gpt-6.1-sol')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

// --- Text that agents and the app wrote -----------------------------------------

test('a long failure is cut short on the card, and the panel still draws', async () => {
  const failed = `The chat could not be started: ${'x'.repeat(3000)}`
  const long = sampleBoard()
  const ready = long.lanes.find((lane) => lane.lane === 'ready')
  const row = ready?.tasks.find((task) => task.id === 't7')
  assert.ok(row?.launch)
  row.launch.failed = failed
  const line = supportingLine(row) ?? ''
  assert.ok(line.length <= 120)
  assert.ok(line.endsWith('…'))
  const view = await mountPanel(panel, { manifest, panelId: 'board', results: { 'worker.read': () => ({ ok: true, result: long }) } })
  await view.settled()
  assert.equal(String(view.find({ type: 'BoardCard', label: 'Export a board as a file' })?.props.description).length, line.length)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('one line drops control and format characters, and never splits a surrogate pair', () => {
  // A right-to-left override and a zero-width space would reverse or hide words on a card.
  assert.equal(oneLine('Merge \u202Eniam\u202C now\u200B,\nplease\u0007', 100), 'Merge niam now, please')
  const cut = oneLine('😀'.repeat(10), 6)
  assert.ok(cut.length <= 6)
  assert.equal(cut, '😀😀…')
  assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
})

// --- A big board -----------------------------------------------------------------

/** A tree's nodes and bytes, counted as BuildDog's catalogue counts them before it draws. */
function cost(tree: PanelTreeNode | null): { nodes: number; bytes: number } {
  let nodes = 0
  let bytes = 0
  const walk = (node: PanelTreeNode | string) => {
    nodes += 1
    if (typeof node === 'string') {
      bytes += 8 + node.length
      return
    }
    bytes += 32 + JSON.stringify(node.props).length
    for (const child of node.children) walk(child)
  }
  if (tree) walk(tree)
  return { nodes, bytes }
}

/**
 * Text of `length` characters, each of which BuildDog's measure counts twice,
 * because the measure is the JSON of the props: quotes and backslashes. These
 * are the costliest characters that the panel keeps. A control character or a
 * lone half of a surrogate pair costs six, and the panel drops them.
 */
const costly = (length: number): string => '"\\'.repeat(Math.ceil(length / 2)).slice(0, length)
/** The same for a body, which also keeps its line breaks and tabs, each of which JSON writes two characters long. */
const costlyBody = (length: number): string => '"\\\n\t'.repeat(Math.ceil(length / 4)).slice(0, length)

/**
 * A board of `perLane` tasks in each lane, every card as costly as a card can
 * be: each field that reaches a card holds the most that the worker accepts,
 * in the costliest characters that the panel keeps, and every mark is on. It has
 * `featureCount` features, each with the longest name, and the tasks are
 * spread over them.
 */
function bigBoard(perLane: number, now = Date.now(), featureCount = FEATURES_SHOWN + 30): BoardView {
  const board = sampleBoard(now)
  // Ids are 1 to 128 of these characters (validate.agentId).
  const id128 = `a${'b'.repeat(127)}`
  const template = board.features[0]
  assert.ok(template)
  board.features = Array.from({ length: featureCount }, (_, i) => ({ ...template, id: `f${i + 1}`, name: costly(LIMITS.featureName) }))
  let n = 0
  for (const lane of board.lanes) {
    lane.tasks = Array.from({ length: perLane }, () => {
      n += 1
      return {
        id: `t${n}`,
        title: costly(LIMITS.title),
        lane: lane.lane,
        order: n,
        archived: false,
        featureId: `f${(n % featureCount) + 1}`,
        holder: { workspaceId: 'ws-app', agentId: `chat-${n}`, cliId: id128, model: id128, ownChat: true },
        cli: id128,
        model: id128,
        note: costly(LIMITS.rowNote),
        review: costly(LIMITS.review),
        // A launch failure is the app's message, of any length.
        launch: { at: now, commandId: 'c', failed: costly(5000) },
        // Triage shows the feature's name where other lanes show a pull request.
        pullRequests: lane.lane === 'triage' ? [] : [`https://github.com/example/app/pull/${'9'.repeat(280)}`, 'https://github.com/example/app/pull/999999999'],
        mockup: true,
        limitWait: { cli: id128, model: id128, until: now + 3_600_000, since: now },
        laneSince: now - n * 60_000,
        updatedAt: now,
      } satisfies TaskRow
    })
  }
  board.working = board.lanes.flatMap((lane) => lane.tasks.map((task) => task.id))
  return board
}

test('a board of 2,000 tasks and 70 features draws inside the catalogue’s limits, with each lane’s real count and the rest named in its foot', async () => {
  const big = bigBoard(400)
  const view = await mountPanel(panel, { manifest, panelId: 'board', results: { 'worker.read': () => ({ ok: true, result: big }) } })
  await view.settled()
  assert.deepEqual(view.errors, [])
  const drawn = cost(view.tree())
  assert.ok(drawn.nodes < 5000, `${drawn.nodes} nodes`)
  assert.ok(drawn.bytes < 512 * 1024, `${drawn.bytes} bytes`)
  const lanes = nodes(view.tree(), 'Lane')
  assert.deepEqual(lanes.map((lane) => [lane.props.id, lane.props.count, nodes(lane, 'BoardCard').length]), [
    ['triage', 400, LANE_SHOWN],
    ['ready', 400, LANE_SHOWN],
    ['in_progress', 400, LANE_SHOWN],
    ['in_review', 400, LANE_SHOWN],
    ['done', 400, DONE_SHOWN],
  ])
  assert.equal(view.findAll({ type: 'Text', text: `${400 - LANE_SHOWN} more tasks are not shown.` }).length, 4)
  assert.ok(view.find({ type: 'Text', text: `${400 - DONE_SHOWN} older tasks are not shown.` }))
  // Done draws the tasks that entered it last, newest first.
  const done = lanes[4]
  const since = nodes(done ?? null, 'BoardCard').map((card) => Number(String(card.props.id).slice(1)))
  assert.deepEqual(since.slice(0, 3), [1601, 1602, 1603])
  // The features list draws Everything and the most features it draws, each name cut short, and a sentence for the rest.
  const rows = nodes(view.tree(), 'ListItem')
  assert.equal(rows.length, FEATURES_SHOWN + 1)
  assert.ok(rows.every((row) => String(row.props.title).length <= FEATURE_NAME_MAX))
  assert.ok(view.find({ type: 'Text', text: '30 more features are not shown.' }))
  await view.unmount()
})

/**
 * The costliest task that a drawer can show, in `lane`: every field holds the
 * most that the worker accepts, in the costliest characters that the panel
 * keeps, with every link that a task keeps and every note that its log keeps.
 */
function biggestDetail(row: TaskRow, now = Date.now()): TaskDetail {
  const id128 = `a${'b'.repeat(127)}`
  // Links are drawn pull requests first, and a pull request's address is short,
  // so the costliest links are the others, each with the longest address.
  const links = Array.from({ length: LIMITS.links }, (_, i) => ({
    kind: i % 2 === 0 ? ('mockup' as const) : ('other' as const),
    url: `https://example.com/${i}/${costly(LIMITS.url - 30)}`,
    title: costly(LIMITS.linkTitle),
    addedAt: now,
  }))
  const log: Note[] = Array.from({ length: LIMITS.notes }, (_, i) => ({
    at: now - i * 60_000,
    who: i % 2 === 0 ? { kind: 'agent', cliId: id128, name: costly(60) } : { kind: 'owner' },
    text: costly(LIMITS.note),
    written: true,
  }))
  return {
    task: {
      id: row.id,
      title: costly(LIMITS.title),
      body: costlyBody(LIMITS.body),
      lane: row.lane,
      order: row.order,
      links,
      log,
      logDropped: 5000,
      holder: { workspaceId: 'ws-app', agentId: 'chat-1', cliId: id128, model: id128, ownChat: true, since: now },
      cli: id128,
      model: id128,
      // A start at a set time draws the time field too.
      start: { kind: 'at', at: now + 86_400_000 },
      review: costly(LIMITS.review),
      archived: false,
      createdAt: now,
      updatedAt: now,
    },
    closed: [],
    chatName: costly(500),
  }
}

test('a full board with the largest drawer open still draws inside the catalogue’s limits', async () => {
  const big = bigBoard(400)
  for (const lane of ['triage', 'ready', 'in_progress', 'in_review', 'done'] as const) {
    const row = big.lanes.find((each) => each.lane === lane)?.tasks[0]
    assert.ok(row)
    const detail = biggestDetail(row)
    const view = await mountPanel(panel, {
      manifest,
      panelId: 'board',
      results: {
        'worker.read': (params: unknown) => {
          const { method } = params as { method: string }
          if (method === 'task.detail') return { ok: true, result: detail }
          return { ok: true, result: big }
        },
      },
    })
    await view.settled()
    openTaskDrawer(row.id)
    await view.settled()
    // The longest answer that the person can write to a task in review, and the dialog that asks before a delete.
    if (lane === 'in_review') writeReply(row.id, costly(LIMITS.note))
    askDelete(row.id, costly(LIMITS.title))
    await view.settled()
    assert.equal(view.valueOf({ type: 'Drawer' }), true)
    assert.deepEqual(view.errors, [], lane)
    const drawn = cost(view.tree())
    assert.ok(drawn.nodes < 5000, `${lane}: ${drawn.nodes} nodes`)
    assert.ok(drawn.bytes < 512 * 1024, `${lane}: ${drawn.bytes} bytes`)
    // The chat that holds the task and its 20 links, of which the drawer draws 10.
    assert.ok(view.find({ type: 'Text', text: '11 more links are not shown.' }), lane)
    assert.ok(view.find({ type: 'Text', text: '5170 older notes are not shown.' }), lane)
    assert.ok(view.find({ type: 'Text', text: 'The rest of the body is too long to show here.' }), lane)
    closeDelete(row.id)
    closeTask(row.id)
    await view.unmount()
  }
})

test('characters that JSON writes six characters long are dropped, so a board and a drawer of them stay inside the limits', async () => {
  // A lone half of a surrogate pair and a control character each cost six in BuildDog's measure.
  const lone = (length: number) => '\uD800'.repeat(length)
  const big = bigBoard(400)
  for (const lane of big.lanes) {
    for (const task of lane.tasks) {
      task.title = lone(LIMITS.title)
      task.note = lone(LIMITS.rowNote)
      task.review = lone(LIMITS.review)
    }
  }
  for (const feature of big.features) feature.name = lone(LIMITS.featureName)
  const row = big.lanes[3]?.tasks[0]
  assert.ok(row)
  const detail = biggestDetail(row)
  detail.task.title = lone(LIMITS.title)
  detail.task.body = '\u0001'.repeat(BODY_SHOWN)
  detail.task.review = lone(LIMITS.review)
  for (const link of detail.task.links) link.title = lone(LIMITS.linkTitle)
  for (const note of detail.task.log) note.text = '\u0001'.repeat(LIMITS.note)
  const view = await mountPanel(panel, {
    manifest,
    panelId: 'board',
    results: {
      'worker.read': (params: unknown) => {
        const { method } = params as { method: string }
        if (method === 'task.detail') return { ok: true, result: detail }
        return { ok: true, result: big }
      },
    },
  })
  await view.settled()
  openTaskDrawer(row.id)
  await view.settled()
  assert.deepEqual(view.errors, [])
  const drawn = cost(view.tree())
  assert.ok(drawn.bytes < 512 * 1024, `${drawn.bytes} bytes`)
  assert.ok(drawn.nodes < 5000, `${drawn.nodes} nodes`)
  const json = JSON.stringify(view.tree())
  assert.ok(!/\\u(?:d8|00)/i.test(json), 'no escaped character is left in the render')
  // A body of nothing but control characters draws no Markdown at all.
  assert.equal(view.findAll({ type: 'Markdown' }).length, 0)
  closeTask(row.id)
  await view.unmount()
})

test('the drawer drops control characters other than line breaks and tabs, and lone halves of a surrogate pair, from what it draws', () => {
  assert.deepEqual(bodyToDraw('a\u0001b\r\n\tc\uD800d\uD83D\uDE00'), { text: 'ab\n\tcd\uD83D\uDE00', cut: false })
  assert.equal(oneLine('a\uDC00b\u200Dc', 10), 'ab\u200Dc')
})

test('a full board with the longest archive open in the drawer still draws inside the catalogue’s limits', async () => {
  const big = bigBoard(400)
  const template = big.lanes[0]?.tasks[0]
  assert.ok(template)
  const rows: TaskRow[] = Array.from({ length: 5000 }, (_, i) => ({ ...template, id: `t${10_000 + i}`, archived: true, updatedAt: Date.now() - i }))
  const view = await mountPanel(panel, {
    manifest,
    panelId: 'board',
    results: {
      'worker.read': (params: unknown) => {
        const { method } = params as { method: string }
        return { ok: true, result: method === 'board.archived' ? rows : big }
      },
    },
  })
  await view.settled()
  openArchive()
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), true)
  assert.deepEqual(view.errors, [])
  const drawn = cost(view.tree())
  assert.ok(drawn.nodes < 5000, `${drawn.nodes} nodes`)
  assert.ok(drawn.bytes < 512 * 1024, `${drawn.bytes} bytes`)
  assert.ok(view.find({ type: 'Text', text: `${5000 - ARCHIVED_SHOWN} older archived tasks are not shown.` }))
  closeDrawer(null)
  await view.unmount()
})

test('the feature list keeps drawing the feature that the board shows, even past the features it draws', () => {
  const features = Array.from({ length: FEATURES_SHOWN + 5 }, (_, i) => ({ id: `f${i + 1}` }))
  assert.deepEqual(featuresToDraw(features.slice(0, FEATURES_SHOWN), null), { features: features.slice(0, FEATURES_SHOWN), hidden: 0 })
  const plain = featuresToDraw(features, null)
  assert.equal(plain.features.length, FEATURES_SHOWN)
  assert.equal(plain.hidden, 5)
  const shown = featuresToDraw(features, `f${FEATURES_SHOWN + 3}`)
  assert.equal(shown.features.length, FEATURES_SHOWN)
  assert.equal(shown.features.at(-1)?.id, `f${FEATURES_SHOWN + 3}`)
  assert.equal(shown.hidden, 5)
})

test('a card moved into Done goes on top, and a drop in a cut lane lands beside the card it was dropped by', async () => {
  const { engine, owner, view, advance } = await open()
  const count = LANE_SHOWN + 3
  for (let i = 1; i <= count; i += 1) await engine.add(ROOT, { title: `T${i}` }, owner)
  await engine.add(ROOT, { title: 'Finished', lane: 'in_progress' }, owner)
  await engine.move(ROOT, `t${count + 1}`, 'done', 0, owner)
  await view.post('board.changed', {})
  await view.settled()
  assert.equal(cardsIn(view, 'triage').length, LANE_SHOWN)
  assert.equal(nodes(view.tree(), 'Lane')[0]?.props.count, count)

  // Below the last card drawn is just after it, not after the three that are not drawn.
  await view.move({ label: 'T1' }, { index: LANE_SHOWN - 1 })
  await view.settled()
  assert.deepEqual(moveCalls(view)[0], { id: 't1', lane: 'triage', index: LANE_SHOWN - 1 })
  assert.equal((await engine.list(ROOT))[LANE_SHOWN - 1]?.title, 'T1')

  advance(60_000)
  await view.move({ label: 'T2' }, { toLaneId: 'done', index: 1 })
  assert.deepEqual(cardsIn(view, 'done'), ['T2', 'Finished'], 'the card is drawn on top of Done at once')
  await view.settled()
  assert.deepEqual(moveCalls(view)[1], { id: 't2', lane: 'done', index: undefined })
  assert.deepEqual(cardsIn(view, 'done'), ['T2', 'Finished'])
  await view.unmount()
})

test('every footer sentence fits a narrow lane, time first', () => {
  // A narrow lane leaves about 28 characters for a footer's words beside the
  // agent's mark and the time in the lane, and a 12-hour clock adds three.
  const at = (days: number, hour: number, minute: number) => new Date(2026, 11, 7 + days, hour, minute).getTime()
  const rows: TaskRow[] = [
    { ...rowOf('t4'), mockup: undefined },
    { ...rowOf('t4'), start: { kind: 'at', at: at(5, 12, 45) } },
    { ...rowOf('t4'), start: { kind: 'reset', after: at(1, 12, 45) } },
    { ...rowOf('t4'), limitWait: { cli: 'codex', until: at(5, 12, 45), since: NOW } },
    { ...rowOf('t4'), limitWait: { cli: 'codex', until: null, since: NOW } },
    { ...rowOf('t4'), launch: { at: NOW, commandId: 'c1' } },
  ]
  for (const [locale, budget] of [['en-GB', 28], ['en-US', 31]] as const) {
    for (const row of rows) {
      const words = footerOf(row, { ...context, locale }).find((part) => part.kind === 'text') as { text: string } | undefined
      assert.ok(words, `${row.id} has words`)
      assert.ok(words.text.length <= budget, `"${words.text}" is ${words.text.length} characters`)
      assert.match(words.text, /^(Starts at|Waits until) \d|^Waits for|^Starting/)
    }
  }
})

test('a Ready task whose start has come, a start now among them, waits for a free agent', () => {
  const due: TaskRow = { ...rowOf('t5'), start: { kind: 'at', at: NOW } }
  assert.deepEqual(footerOf(due, context)[1], { kind: 'text', text: 'Waits for a free agent' })
})

test('a Ready task whose chat is starting says so once, in words', () => {
  const starting: TaskRow = { ...rowOf('t4'), mockup: undefined, launch: { at: NOW, commandId: 'c1' } }
  assert.deepEqual(footerOf(starting, { ...context, working: new Set(['t4']) }).map((part) => part.kind), ['agent', 'text', 'since'])
  assert.equal((footerOf(starting, context)[1] as { text: string }).text, 'Starting a chat')
})

test('a task added to a Triage that is cut is still drawn, and the cap holds', async () => {
  const { engine, owner, view } = await open()
  const count = LANE_SHOWN + 3
  for (let i = 1; i <= count; i += 1) await engine.add(ROOT, { title: `T${i}` }, owner)
  await view.post('board.changed', {})
  await view.settled()
  assert.ok(view.find({ type: 'Text', text: '3 more tasks are not shown.' }))

  await view.type({ label: 'Add a task to Triage' }, 'Added just now', { submit: true })
  assert.equal(cardsIn(view, 'triage').at(-1), 'Added just now', 'the pending card is drawn at once')
  await view.settled()
  const drawn = cardsIn(view, 'triage')
  assert.equal(drawn.length, LANE_SHOWN)
  assert.equal(drawn.at(-1), 'Added just now', 'the saved task is drawn too')
  assert.equal(nodes(view.tree(), 'BoardCard').find((card) => card.props.title === 'Added just now')?.props.id, `t${count + 1}`)
  assert.equal(nodes(view.tree(), 'Lane')[0]?.props.count, count + 1)
  assert.ok(view.find({ type: 'Text', text: '4 more tasks are not shown.' }))
  await view.unmount()
})

test('one line keeps the joiners that scripts and emoji need', () => {
  // A zero-width non-joiner in Persian, and zero-width joiners in Devanagari and in an emoji.
  const persian = 'می‌خواهم'
  const devanagari = 'क्‍ष'
  const family = '👩‍👩‍👧'
  assert.equal(oneLine(`${persian} ${devanagari} ${family}`, 100), `${persian} ${devanagari} ${family}`)
  // The isolates, the word joiner and the byte order mark still go.
  assert.equal(oneLine('a⁦b⁩c⁠d﻿e', 100), 'abcde')
})
