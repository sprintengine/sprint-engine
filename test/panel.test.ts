// The board's panel, opened in the SDK's headless viewer as a BuildDog client
// opens it: one board for the server, a filter for each viewer, moves drawn
// at once and answered by the worker, and a task's detail in the viewer's view.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { type OpenedSurface, openSurface } from '@builddog/extension-sdk/testing'

import { fittedModel, MODEL_CARDS, projectFilter } from '../extension/src/board'
import { OpError } from '../extension/src/errors'
import { asChat, ROOT, setup } from './harness'

const SITE = '/Users/dev/projects/site'

async function board() {
  const made = await setup({ workspaces: [{ id: 'ws-site', name: 'Site', folderPath: SITE, mode: 'standard' }] })
  const open = (workspaceId: string | null = 'ws-app') => openSurface(made.fake, { panelId: 'board', workspaceId })
  /** Waits for the worker to draw what changed, and for each viewer to take it. */
  const drawn = async (...viewers: OpenedSurface[]) => {
    await made.settled()
    await made.worker.panel?.settled()
    for (const viewer of viewers) await viewer.settled()
  }
  return { ...made, open, drawn }
}

/** The sentence that a viewer's lane ends with when it is cut, or null. */
function moreIn(viewer: OpenedSurface, lane: string): string | null {
  let found: string | null = null
  const visit = (node: unknown, inLane: boolean) => {
    if (!node || typeof node !== 'object') return
    const { type, props, children } = node as { type: string; props: Record<string, unknown>; children: unknown[] }
    const here = type === 'Lane' ? props.id === lane : inLane
    if (here && type === 'BoardCard' && String(props.id).startsWith('more:')) found = String(props.title)
    for (const child of children ?? []) visit(child, here)
  }
  visit(viewer.tree(), false)
  return found
}

/** The titles of the tasks that a viewer draws in a lane. */
function cardsIn(viewer: OpenedSurface, lane: string): string[] {
  const titles: string[] = []
  const visit = (node: unknown, inLane: boolean) => {
    if (!node || typeof node !== 'object') return
    const { type, props, children } = node as { type: string; props: Record<string, unknown>; children: unknown[] }
    const here = type === 'Lane' ? props.id === lane : inLane
    if (here && type === 'BoardCard' && !String(props.id).startsWith('more:')) titles.push(String(props.title))
    for (const child of children ?? []) visit(child, here)
  }
  visit(viewer.tree(), false)
  return titles
}

function clean(...viewers: OpenedSurface[]) {
  for (const viewer of viewers) {
    assert.deepEqual(viewer.errors, [])
    assert.deepEqual(viewer.warnings, [])
  }
}

test('the board draws its lanes and cards without errors or warnings', async () => {
  const { engine, owner, open, late } = await board()
  await engine.add(ROOT, { title: 'Write the tests', body: 'All of them.' }, owner)
  const viewer = await open()
  assert.deepEqual(cardsIn(viewer, 'triage'), ['Write the tests'])
  clean(viewer)
  assert.deepEqual(late, [])
})

test('a move is drawn at once, applied by the worker, and shows for a second viewer', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.add(ROOT, { title: 'B' }, owner)
  const one = await open()
  const two = await open()
  one.hold()
  await one.move({ type: 'BoardCard', label: 'B' }, { toLaneId: 'ready', index: 0 })
  // The viewer that moved the card draws it in its new lane before the worker answers.
  assert.deepEqual(cardsIn(one, 'ready'), ['B'])
  await one.release()
  await drawn(one, two)
  assert.deepEqual(one.refusals, [])
  assert.equal((await engine.get('t2')).lane, 'ready')
  assert.deepEqual(cardsIn(two, 'ready'), ['B'])
  assert.deepEqual(cardsIn(two, 'triage'), ['A'])
  assert.equal(two.read('/view/counts/ready'), 1)
  assert.equal(two.read('/view/counts/triage'), 1)

  // A move within a lane puts the card before the one that it was dropped in front of.
  await engine.add(ROOT, { title: 'C' }, owner)
  await drawn(one, two)
  await two.move({ type: 'BoardCard', label: 'C' }, { toLaneId: 'triage', index: 0 })
  await drawn(one, two)
  assert.deepEqual(cardsIn(one, 'triage'), ['C', 'A'])
  assert.deepEqual(
    (await engine.list({ lane: 'triage' })).map((row) => row.title),
    ['C', 'A'],
  )
  clean(one, two)
})

test('a move that the worker refuses goes back, with its sentence', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  const viewer = await open()
  viewer.hold()
  // The task moves on before the viewer has drawn it.
  await engine.move('t1', 'in_progress', undefined, owner)
  await viewer.move({ type: 'BoardCard', label: 'A' }, { toLaneId: 'ready', index: 0 })
  assert.deepEqual(cardsIn(viewer, 'ready'), ['A'])
  await viewer.release()
  await drawn(viewer)
  assert.deepEqual(
    viewer.refusals.map((refusal) => refusal.sentence),
    ['Task t1 is in In progress now, so it was not moved.'],
  )
  assert.deepEqual(cardsIn(viewer, 'ready'), [])
  assert.deepEqual(cardsIn(viewer, 'in_progress'), ['A'])
  assert.equal((await engine.get('t1')).lane, 'in_progress')
})

test('the filter starts on the viewer’s project, and one press shows every project', async () => {
  const { engine, owner, open, drawn, worker } = await board()
  await worker.projects.projectFor('ws-site')
  await engine.add(ROOT, { title: 'App task' }, owner)
  await engine.add(SITE, { title: 'Site task' }, owner)
  const app = await open('ws-app')
  assert.equal(app.read('/view/filter'), projectFilter(ROOT))
  assert.deepEqual(cardsIn(app, 'triage'), ['App task'])
  assert.equal(app.read('/view/counts/triage'), 1)

  await app.press({ type: 'ListItem', label: 'Every project' })
  await drawn(app)
  assert.equal(app.read('/view/filter'), '*')
  assert.deepEqual(cardsIn(app, 'triage'), ['App task', 'Site task'])
  assert.equal(app.read('/view/counts/triage'), 2)

  // A viewer from the other project starts on it, and choosing a project changes no other viewer.
  const site = await open('ws-site')
  assert.deepEqual(cardsIn(site, 'triage'), ['Site task'])
  await site.press({ type: 'ListItem', label: 'app' })
  await drawn(app, site)
  assert.deepEqual(cardsIn(site, 'triage'), ['App task'])
  assert.deepEqual(cardsIn(app, 'triage'), ['App task', 'Site task'])

  // A viewer that is in no project shows them all.
  const nowhere = await open(null)
  assert.equal(nowhere.read('/view/filter'), '*')
  assert.deepEqual(cardsIn(nowhere, 'triage'), ['App task', 'Site task'])

  // While every project shows, a task is added to the viewer's own project; on a project, to that one.
  await app.type({ label: 'Add a task' }, 'Added in the app', { submit: true })
  await site.type({ label: 'Add a task' }, 'Added on the app filter', { submit: true })
  await drawn(app, site, nowhere)
  const projects = Object.fromEntries((await engine.list()).map((row) => [row.title, row.project]))
  assert.equal(projects['Added in the app'], ROOT)
  assert.equal(projects['Added on the app filter'], ROOT)
  assert.equal(nowhere.read('/view/counts/triage'), 4)
  // In no project, with every project shown, there is nowhere to add a task.
  await nowhere.type({ label: 'Add a task' }, 'Lost', { submit: true })
  await drawn(nowhere)
  assert.match(nowhere.refusals.at(-1)?.sentence ?? '', /Choose a project on the board first/)
  clean(app, site, nowhere)
})

test('while every project is shown, a card names its project, and the drawer always does', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'App card' }, owner)
  await engine.add(SITE, { title: 'Site card' }, owner)
  const viewer = await open()
  const texts = (label: string) => JSON.stringify(viewer.find({ type: 'BoardCard', label }))
  assert.doesNotMatch(texts('App card'), /"app"/)
  await viewer.press({ type: 'ListItem', label: 'Every project' })
  await drawn(viewer)
  assert.match(texts('App card'), /"app"/)
  assert.match(texts('Site card'), /"site"/)
  await viewer.press({ type: 'ListItem', label: 'app' })
  await drawn(viewer)
  assert.doesNotMatch(texts('App card'), /"app"/)
  await viewer.press({ type: 'BoardCard', label: 'App card' })
  await drawn(viewer)
  assert.equal(viewer.read('/view/task/project'), 'app')
  assert.ok(viewer.find({ type: 'Text', text: 'app' }))
  clean(viewer)
})

test('a project is listed while it has tasks or features, or while the board is open in one of its workspaces', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'App card' }, owner)
  const app = await open('ws-app')
  const names = () => (app.read('/filters') as Array<{ name: string }>).map((row) => row.name)
  assert.deepEqual(names(), ['Every project', 'app'])
  // The board opened in the site's workspace lists the site, though it has no task yet.
  const site = await open('ws-site')
  await drawn(app, site)
  assert.deepEqual(names(), ['Every project', 'app', 'site'])
  // Once it is closed there, and the site has nothing on the board, the site is no longer listed.
  await site.close()
  await engine.add(ROOT, { title: 'Another' }, owner)
  await drawn(app)
  assert.deepEqual(names(), ['Every project', 'app'])
  // A feature keeps a project listed.
  await engine.addFeature(SITE, 'Search', '')
  await engine.add(ROOT, { title: 'One more' }, owner)
  await drawn(app)
  assert.deepEqual(names(), ['Every project', 'app', 'site', 'Search'])
  clean(app)
})

test('a workspace whose project was not known when the board opened is asked again at the next change', async () => {
  let known = false
  const made = await setup({
    workspaces: [{ id: 'ws-site', name: 'Site', folderPath: SITE, mode: 'standard' }],
    services: {
      'core.workspace-context': (registry) => ({
        ...registry,
        // BuildDog does not know the site's workspace yet.
        get: async (...args: unknown[]) => (args.includes('ws-site') && !known ? null : registry.get?.(...args)),
      }),
    },
  })
  const warn = console.warn
  console.warn = () => {}
  try {
    const viewer = await openSurface(made.fake, { panelId: 'board', workspaceId: 'ws-site' })
    await made.settled()
    await viewer.settled()
    assert.equal(viewer.read('/view/filter'), '*')
    known = true
    await made.engine.add(SITE, { title: 'Site card' }, made.owner)
    await made.settled()
    await made.worker.panel?.settled()
    await viewer.settled()
    assert.equal(viewer.read('/view/filter'), projectFilter(SITE))
    assert.deepEqual(cardsIn(viewer, 'triage'), ['Site card'])
    clean(viewer)
  } finally {
    console.warn = warn
  }
})

test('an agent’s change through the tools reaches an open board', async () => {
  const { fake, open, drawn } = await board()
  const viewer = await open()
  const agent = asChat({ workspaceId: 'ws-app', agentId: 'agent-a' })
  await fake.tools.call('sprint_add', { title: 'From an agent' }, agent)
  await drawn(viewer)
  assert.deepEqual(cardsIn(viewer, 'triage'), ['From an agent'])
  await fake.tools.call('sprint_note', { id: 't1', text: 'Halfway there.' }, agent)
  await drawn(viewer)
  assert.equal(viewer.find({ type: 'BoardCard', label: 'From an agent' })?.props.description, 'Halfway there.')
  clean(viewer)
})

test('a task’s detail loads into the viewer’s own view, and stays out of the shared model', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A', body: '# Plan\n\nDo it well.' }, owner)
  await engine.link('t1', { kind: 'pull_request', url: 'https://github.com/team/app/pull/12', title: 'Fix the form' }, owner)
  const one = await open()
  const two = await open()
  await one.press({ type: 'BoardCard', label: 'A' })
  await drawn(one, two)
  assert.equal(one.read('/view/drawer'), true)
  assert.equal(one.read('/view/task/title'), 'A')
  assert.match(String(one.read('/view/task/body')), /Do it well/)
  assert.ok(one.find({ type: 'Link', text: '#12 Fix the form' }))
  assert.equal(two.read('/view/task'), undefined)
  assert.ok(!JSON.stringify(one.read('/lanes')).includes('Do it well'))

  // A note written in the drawer reaches the task, and another viewer with it open sees it.
  await two.press({ type: 'BoardCard', label: 'A' })
  await one.type({ label: 'A note' }, 'Keep it short.')
  await one.press({ type: 'Button', text: 'Add the note' })
  await drawn(one, two)
  assert.equal((await engine.get('t1')).log.at(-1)?.text, 'Keep it short.')
  assert.ok((two.read('/view/task/notes') as Array<{ text: string }>).some((note) => note.text === 'Keep it short.'))
  assert.equal(one.read('/view/note'), undefined)

  // Editing starts from the task's own text and saves what the person changed.
  await one.press({ type: 'Button', text: 'Edit' })
  await drawn(one)
  assert.deepEqual(one.read('/view/edit'), { title: 'A', body: '# Plan\n\nDo it well.' })
  await one.type({ label: 'Title' }, 'A, renamed', { replace: true })
  await one.press({ type: 'Button', text: 'Save' })
  await drawn(one, two)
  assert.equal((await engine.get('t1')).title, 'A, renamed')
  assert.equal(two.read('/view/task/title'), 'A, renamed')
  assert.deepEqual(cardsIn(two, 'triage'), ['A, renamed'])
  clean(one, two)
})

test('a task in review is answered from its drawer, and a task is deleted from its card', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.add(ROOT, { title: 'B' }, owner)
  await engine.move('t1', 'in_review', undefined, owner)
  const viewer = await open()
  await viewer.press({ type: 'BoardCard', label: 'A' })
  await drawn(viewer)
  await viewer.press({ type: 'Button', text: 'Done' })
  await drawn(viewer)
  assert.equal((await engine.get('t1')).lane, 'done')
  assert.deepEqual(cardsIn(viewer, 'done'), ['A'])

  await viewer.choose({ type: 'BoardCard', label: 'B' }, 'Delete…')
  await drawn(viewer)
  assert.equal(viewer.read('/view/confirm'), true)
  await viewer.confirm({ role: 'dialog', label: 'Delete this task?' })
  await drawn(viewer)
  assert.deepEqual((await engine.list({ includeArchived: true })).map((row) => row.id), ['t1'])
  assert.deepEqual(cardsIn(viewer, 'triage'), [])
  clean(viewer)
})

test('with very many tasks, each lane draws its first cards and states its real count', async () => {
  const { engine, owner, open, worker } = await board()
  for (let i = 1; i <= 400; i += 1) await engine.add(ROOT, { title: `Task ${i} ${'x'.repeat(100)}`, lane: i % 2 ? 'ready' : 'triage' }, owner)
  const viewer = await open()
  assert.equal(viewer.read('/view/counts/ready'), 200)
  assert.equal(cardsIn(viewer, 'ready').length, 50)
  assert.ok(cardsIn(viewer, 'ready')[0]?.startsWith('Task 1 '))
  const model = worker.panel?.panel.model('ws-app').read()
  assert.ok(Buffer.byteLength(JSON.stringify(model)) < 448 * 1024)
  clean(viewer)
})

test('a card dropped below the last card that a viewer draws in a full lane goes just after that card', async () => {
  const { engine, owner, open, drawn } = await board()
  // Ready holds 60 tasks of each project, one after the other, so the app's filter draws 50 and hides 10.
  for (let i = 1; i <= 60; i += 1) {
    await engine.add(ROOT, { title: `App ${i}`, lane: 'ready' }, owner)
    await engine.add(SITE, { title: `Site ${i}`, lane: 'ready' }, owner)
  }
  await engine.add(ROOT, { title: 'Dropped' }, owner)
  const viewer = await open()
  const shown = cardsIn(viewer, 'ready')
  assert.equal(shown.length, 50)
  await viewer.move({ type: 'BoardCard', label: 'Dropped' }, { toLaneId: 'ready', index: 50 })
  await drawn(viewer)
  assert.deepEqual(viewer.refusals, [])
  const ready = (await engine.list({ lane: 'ready' })).map((row) => row.title)
  assert.equal(ready[ready.indexOf(shown.at(-1) as string) + 1], 'Dropped')
  // The viewer that dropped it still draws it, at the bottom of what it draws.
  assert.equal(cardsIn(viewer, 'ready').at(-1), 'Dropped')
  assert.equal(cardsIn(viewer, 'ready').length, 50)
  assert.equal(ready.filter((title) => title.startsWith('App')).length, 60)
  clean(viewer)
})

test('the shared model holds at most 300 cards, whatever filters its viewers use', () => {
  const lanes = ['triage', 'ready', 'in_progress', 'in_review'] as const
  const rows = [ROOT, SITE].flatMap((project, p) =>
    Array.from({ length: 400 }, (_, i) => ({
      id: `t${p * 1000 + i + 1}`,
      project,
      title: `Task ${i}`,
      lane: lanes[i % 4] as (typeof lanes)[number],
      order: i,
      archived: false,
      pullRequests: [],
      updatedAt: 0,
    })),
  )
  const state = { rows, features: [], projects: [ROOT, SITE], settings: { pickUpReady: false, maxAgents: 3 }, working: new Set<string>(), now: 0 }
  const model = fittedModel(state, ['*', projectFilter(ROOT), projectFilter(SITE)])
  const cards = Object.values(model.lanes).reduce((total, lane) => total + lane.length, 0)
  assert.ok(cards <= MODEL_CARDS, `${cards} cards`)
  // Every filter still draws the first cards of each lane.
  for (const filter of ['*', projectFilter(ROOT), projectFilter(SITE)]) assert.ok(model.lanes.ready.filter((card) => card.in.includes(filter)).length >= 20)
})

test('a cut lane says how many tasks it hides, and draws a task that its viewer just added or has open', async () => {
  const { engine, owner, open, drawn } = await board()
  for (let i = 1; i <= 60; i += 1) await engine.add(ROOT, { title: `Task ${i}` }, owner)
  const viewer = await open()
  const other = await open()
  assert.equal(cardsIn(viewer, 'triage').length, 50)
  assert.equal(moreIn(viewer, 'triage'), '10 more tasks are not shown.')
  assert.equal(moreIn(viewer, 'ready'), null)

  await viewer.type({ label: 'Add a task' }, 'Brand new', { submit: true })
  await drawn(viewer, other)
  assert.deepEqual(viewer.refusals, [])
  assert.equal(cardsIn(viewer, 'triage').at(-1), 'Brand new')
  assert.equal(cardsIn(viewer, 'triage').length, 50)
  assert.equal(moreIn(viewer, 'triage'), '11 more tasks are not shown.')
  assert.equal(viewer.read('/view/counts/triage'), 61)

  // A task open in a drawer stays drawn when it is moved below the cut.
  await other.press({ type: 'BoardCard', label: 'Task 1' })
  await engine.move('t1', 'triage', 1000, owner)
  await drawn(viewer, other)
  assert.equal(cardsIn(other, 'triage').at(-1), 'Task 1')
  assert.equal(cardsIn(other, 'triage').length, 50)

  // The sentence is not a task: it cannot be moved, archived or opened.
  const more = viewer.find({ type: 'BoardCard', label: '11 more tasks are not shown.' })
  assert.equal(more?.props.draggable, false)
  await viewer.press({ type: 'BoardCard', label: '11 more tasks are not shown.' })
  await drawn(viewer)
  assert.deepEqual(viewer.refusals, [])
  assert.equal(viewer.read('/view/drawer'), false)
  clean(viewer, other)
})

test('a model holds only the filters that its viewers use, so one project keeps its full lanes', () => {
  const lanes = ['triage', 'ready', 'in_progress', 'in_review'] as const
  const THIRD = '/Users/dev/projects/docs'
  const rows = [ROOT, SITE, THIRD].flatMap((project, p) =>
    Array.from({ length: 400 }, (_, i) => ({
      id: `t${p * 1000 + i + 1}`,
      project,
      title: `Task ${i}`,
      lane: lanes[i % 4] as (typeof lanes)[number],
      order: i,
      archived: false,
      pullRequests: [],
      updatedAt: 0,
    })),
  )
  const state = { rows, features: [], projects: [ROOT, SITE, THIRD], settings: { pickUpReady: false, maxAgents: 3 }, working: new Set<string>(), now: 0 }
  const model = fittedModel(state, [projectFilter(ROOT)])
  for (const lane of lanes) {
    assert.equal(model.lanes[lane].filter((card) => card.task).length, 50)
    assert.ok(model.lanes[lane].every((card) => card.in.join() === projectFilter(ROOT)))
  }
  // The list of filters still offers every project.
  assert.equal(model.filters[0]?.key, '*')
})

test('the archive lists what a card archived, and a task is restored from it; a start is chosen in the drawer', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  const viewer = await open()
  await viewer.choose({ type: 'BoardCard', label: 'A' }, 'Archive')
  await drawn(viewer)
  assert.deepEqual(cardsIn(viewer, 'triage'), [])
  await viewer.press({ type: 'IconButton', label: 'Archived tasks' })
  await drawn(viewer)
  await viewer.press({ type: 'ListItem', label: 'A' })
  await drawn(viewer)
  await viewer.press({ type: 'Button', text: 'Restore' })
  await drawn(viewer)
  assert.deepEqual(cardsIn(viewer, 'triage'), ['A'])
  // With nothing archived, the archive says so for the project that the viewer shows, or for every project.
  await viewer.press({ type: 'IconButton', label: 'Archived tasks' })
  await drawn(viewer)
  assert.equal(viewer.read('/view/archivedMore'), 'No task of this project is archived.')
  await viewer.press({ type: 'ListItem', label: 'Every project' })
  await drawn(viewer)
  assert.equal(viewer.read('/view/archivedMore'), 'No task is archived.')
  await viewer.press({ type: 'ListItem', label: 'app' })
  await drawn(viewer)

  await viewer.press({ type: 'BoardCard', label: 'B' })
  await drawn(viewer)
  await viewer.select({ type: 'Select', label: 'When it starts' }, 'at')
  await drawn(viewer)
  const start = (await engine.get('t2')).start
  assert.equal(start?.kind, 'at')
  assert.equal(viewer.read('/view/task/start'), 'at')
  clean(viewer)
})

test('a press that is sent twice is done once, and the second is refused with a sentence', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.move('t1', 'in_review', undefined, owner)
  const viewer = await open()

  // Enter pressed twice before the field was emptied.
  viewer.hold()
  await viewer.type({ label: 'Add a task' }, 'Once', { submit: true })
  await viewer.submit({ label: 'Add a task' })
  await viewer.release()
  await drawn(viewer)
  assert.deepEqual((await engine.list()).filter((row) => row.title === 'Once').length, 1)
  assert.deepEqual(viewer.refusals.map((refusal) => refusal.sentence), ['“Once” was just added.'])

  // A note added twice, and Done pressed twice.
  await viewer.press({ type: 'BoardCard', label: 'A' })
  await drawn(viewer)
  viewer.hold()
  await viewer.type({ label: 'A note' }, 'Only once.')
  await viewer.press({ type: 'Button', text: 'Add the note' })
  await viewer.press({ type: 'Button', text: 'Add the note' })
  await viewer.press({ type: 'Button', text: 'Done' })
  await viewer.press({ type: 'Button', text: 'Done' })
  await viewer.release()
  await drawn(viewer)
  const task = await engine.get('t1')
  assert.equal(task.log.filter((note) => note.text === 'Only once.').length, 1)
  assert.equal(task.lane, 'done')
  assert.deepEqual(viewer.refusals.slice(1).map((refusal) => refusal.sentence), [
    'That note was just added.',
    'Task t1 is in Done now, so it was not moved.',
  ])

  // The same words added again on purpose, as soon as the first is drawn, go in: a task and a note alike.
  await viewer.type({ label: 'Add a task' }, 'Once', { submit: true })
  await drawn(viewer)
  await viewer.type({ label: 'A note' }, 'Only once.')
  await viewer.press({ type: 'Button', text: 'Add the note' })
  await drawn(viewer)
  assert.equal((await engine.list()).filter((row) => row.title === 'Once').length, 2)
  assert.equal((await engine.get('t1')).log.filter((note) => note.text === 'Only once.').length, 2)
  assert.equal(viewer.refusals.length, 3)
})

test('a press whose operation throws can be pressed again, and a move checks again under the lock that its task is still on the board', async () => {
  const { engine, owner, open, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  const viewer = await open()
  const add = engine.add
  engine.add = async () => {
    throw new Error('The disk is full.')
  }
  await viewer.type({ label: 'Add a task' }, 'Again', { submit: true }).catch(() => {})
  await viewer.settled()
  engine.add = add
  // The same press at the same revision is not taken for a second press of the first, which failed.
  await viewer.submit({ label: 'Add a task' })
  await drawn(viewer)
  assert.equal((await engine.list()).filter((row) => row.title === 'Again').length, 1)
  assert.ok(viewer.refusals.every((refusal) => !/was just added/.test(refusal.sentence)))

  // Another viewer archives the task after this move read the board, and before it took the lock.
  const readIndex = engine.readIndex
  engine.readIndex = async () => {
    const index = await readIndex()
    await engine.archive('t1', true, owner)
    return index
  }
  await viewer.move({ type: 'BoardCard', label: 'A' }, { toLaneId: 'ready', index: 0 })
  engine.readIndex = readIndex
  await drawn(viewer)
  assert.match(viewer.refusals.at(-1)?.sentence ?? '', /Task t1 is archived now, so it was not moved\./)
  assert.equal((await engine.get('t1')).lane, 'triage')
})

test('a refused change of the board’s settings sets the switch and the picker back', async () => {
  const { engine, open, drawn } = await board()
  const viewer = await open()
  const picker = { type: 'AgentPicker', label: 'Agent for the board’s tasks' }
  assert.equal(viewer.find({ type: 'Switch' })?.props.checked, false)
  assert.equal(viewer.find(picker)?.props.cli, 'claude-code')
  const setSettings = engine.setSettings
  engine.setSettings = async () => {
    throw new OpError('unavailable', 'The board could not save its settings.')
  }
  await viewer.toggle({ type: 'Switch' })
  await drawn(viewer)
  assert.equal(viewer.refusals.at(-1)?.sentence, 'The board could not save its settings.')
  assert.equal(viewer.find({ type: 'Switch' })?.props.checked, false)
  await viewer.pick(picker, { cli: 'codex' })
  await drawn(viewer)
  assert.equal(viewer.refusals.length, 2)
  assert.equal(viewer.find(picker)?.props.cli, 'claude-code')
  engine.setSettings = setSettings
  await viewer.toggle({ type: 'Switch' })
  await drawn(viewer)
  assert.equal(viewer.find({ type: 'Switch' })?.props.checked, true)
  assert.equal((await engine.settings()).pickUpReady, true)
  clean(viewer)
})

test('a viewer that cannot be written to does not stop the others, and is sent what it missed once it can be', async () => {
  const { engine, owner, open, drawn, worker } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  const broken = await open()
  const fine = await open()
  const surface = worker.panel?.panel as { view: (id: string) => { write: (path: string, value: unknown) => void; remove: (path: string) => void } }
  const view = surface.view.bind(surface)
  let failing = true
  surface.view = (id) => {
    const writer = view(id)
    if (id !== broken.viewerId) return writer
    return {
      write: (path, value) => {
        if (failing) throw new Error('The connection dropped.')
        writer.write(path, value)
      },
      remove: (path) => writer.remove(path),
    }
  }
  const warn = console.warn
  console.warn = () => {}
  try {
    await engine.add(ROOT, { title: 'B' }, owner)
    await drawn(broken, fine)
    // The viewer after the broken one is still drawn.
    assert.equal(fine.read('/view/counts/triage'), 2)
    assert.equal(broken.read('/view/counts/triage'), 1)
    failing = false
    await engine.add(SITE, { title: 'Elsewhere' }, owner)
    await drawn(broken, fine)
    // The counts of the app did not change since, but they were never sent, so they go now.
    assert.equal(broken.read('/view/counts/triage'), 2)
  } finally {
    console.warn = warn
    surface.view = view
  }
})

test('a viewer that may only look is shown no control that changes the board', async () => {
  const { engine, owner, fake, drawn } = await board()
  await engine.add(ROOT, { title: 'A' }, owner)
  const looking = await openSurface(fake, {
    panelId: 'board',
    workspaceId: 'ws-app',
    invoker: { clientId: 'phone', deviceName: 'Phone', grants: ['extension:read'] },
  })
  const owning = await openSurface(fake, { panelId: 'board', workspaceId: 'ws-app' })
  await drawn(looking, owning)
  assert.equal(looking.read('/view/canOperate'), false)
  assert.equal(owning.read('/view/canOperate'), true)
  assert.equal(looking.find({ type: 'Input', label: 'Add a task' }), null)
  assert.ok(owning.find({ type: 'Input', label: 'Add a task' }))
  assert.equal(looking.find({ type: 'BoardCard', label: 'A' })?.props.draggable, false)
  assert.equal(looking.find({ type: 'Switch' })?.props.disabled, true)
  assert.equal(looking.find({ type: 'IconButton', label: 'Archived tasks' }), null)
  assert.ok(owning.find({ type: 'IconButton', label: 'Archived tasks' }))
  await assert.rejects(looking.move({ type: 'BoardCard', label: 'A' }, { toLaneId: 'ready', index: 0 }))
  // A card's press cannot be bound to the viewer's rights, so BuildDog refuses it with its own sentence.
  await looking.press({ type: 'BoardCard', label: 'A' })
  await drawn(looking)
  assert.deepEqual(looking.refusals.map((refusal) => refusal.sentence), ['Phone may look at this panel but not change it.'])
  assert.equal(looking.read('/view/drawer'), false)
  clean(looking, owning)
})

test('a viewer without the rights to chats cannot start an agent, or stop or message one, through the board', async () => {
  const { engine, owner, fake, drawn, worker, chats, settled } = await board()
  await engine.add(ROOT, { title: 'Held' }, owner)
  await engine.add(ROOT, { title: 'Waiting' }, owner)
  await engine.add(ROOT, { title: 'Scheduled' }, owner)
  // The board starts a chat for Held, and then picks up every task that enters Ready.
  await engine.setSettings({ pickUpReady: true, maxAgents: 1 })
  await engine.move('t1', 'ready', 0, owner)
  await settled()
  assert.equal((await engine.get('t1')).holder?.ownChat, true)
  const tablet = await openSurface(fake, {
    panelId: 'board',
    workspaceId: 'ws-app',
    invoker: { clientId: 'tablet', deviceName: 'Tablet', grants: ['extension:read', 'extension:operate'] },
  })
  await drawn(tablet)
  assert.equal(tablet.read('/view/canOperate'), true)
  assert.equal(tablet.read('/view/canStart'), false)
  assert.equal(tablet.find({ type: 'Switch' })?.props.disabled, true)

  // A task moved into Ready would be started by the board.
  await tablet.move({ type: 'BoardCard', label: 'Waiting' }, { toLaneId: 'ready', index: 0 })
  await drawn(tablet)
  assert.match(tablet.refusals.at(-1)?.sentence ?? '', /needs the right to create chats/)
  assert.equal((await engine.get('t2')).lane, 'triage')

  // Archiving a task stops the chat that the board started for it.
  await tablet.choose({ type: 'BoardCard', label: 'Held' }, 'Archive')
  await drawn(tablet)
  assert.match(tablet.refusals.at(-1)?.sentence ?? '', /needs the right to operate chats/)
  assert.equal((await engine.get('t1')).archived, false)

  // A start is refused by the worker too, for a window that sends it although the control is disabled.
  await tablet.press({ type: 'BoardCard', label: 'Scheduled' })
  await drawn(tablet)
  assert.equal(tablet.find({ type: 'Select', label: 'When it starts' })?.props.disabled, true)
  worker.panel?.panel.view(tablet.viewerId).write('/view/canStart', true)
  await tablet.settled()
  await tablet.select({ type: 'Select', label: 'When it starts' }, 'now')
  await drawn(tablet)
  assert.match(tablet.refusals.at(-1)?.sentence ?? '', /needs the right to create chats/)
  assert.equal((await engine.get('t3')).start, undefined)
  assert.equal(chats().length, 1)

  // A window that may create chats starts one.
  const laptop = await openSurface(fake, {
    panelId: 'board',
    workspaceId: 'ws-app',
    invoker: { clientId: 'laptop', deviceName: 'Laptop', grants: ['extension:read', 'extension:operate', 'conversation:create'] },
  })
  await drawn(laptop)
  await laptop.press({ type: 'BoardCard', label: 'Scheduled' })
  await drawn(laptop)
  await laptop.select({ type: 'Select', label: 'When it starts' }, 'now')
  await drawn(laptop)
  assert.deepEqual(laptop.refusals, [])
  // "As soon as an agent is free" is kept as a start at the moment that it was chosen.
  assert.equal((await engine.get('t3')).start?.kind, 'at')
  clean(tablet, laptop)
})

test('a viewer’s view stays within 32 KiB with every field at its longest', async () => {
  const { engine, owner, open, drawn } = await board()
  const long = (length: number) => '"\\<'.repeat(Math.ceil(length / 3)).slice(0, length)
  const id = `${'model'.repeat(25)}-x`.slice(0, 120)
  await engine.setSettings({ cli: `claude-code-${'x'.repeat(100)}`, model: id })
  await engine.add(ROOT, { title: long(200), body: long(100_000), cli: `codex-${'y'.repeat(100)}`, model: id }, owner)
  for (let i = 0; i < 10; i += 1) {
    await engine.link('t1', { kind: 'pull_request', url: `https://github.com/team/${'r'.repeat(240)}/pull/${i + 1}`, title: long(200) }, owner)
  }
  for (let i = 0; i < 10; i += 1) {
    await engine.link('t1', { kind: 'other', url: `https://example.com/${i}/${'p'.repeat(1_950)}`, title: long(200) }, owner)
  }
  for (let i = 0; i < 150; i += 1) await engine.note('t1', long(4_000), owner)
  const viewer = await open()
  await viewer.press({ type: 'BoardCard' })
  await drawn(viewer)
  assert.equal(viewer.read('/view/task/id'), 't1')
  const size = () => Buffer.byteLength(JSON.stringify(viewer.read('/view')))
  assert.ok(size() < 32 * 1024, `${size()} bytes`)
  assert.equal(viewer.read('/view/task/hasHiddenNotes'), true)

  // A body too long to edit is refused with a sentence; one that fits is edited, and the view still fits.
  await viewer.press({ type: 'Button', text: 'Edit' })
  await drawn(viewer)
  assert.match(viewer.refusals.at(-1)?.sentence ?? '', /too long to edit on the board/)
  await engine.edit('t1', { body: long(7_000) }, owner)
  await drawn(viewer)
  await viewer.press({ type: 'Button', text: 'Edit' })
  await drawn(viewer)
  assert.equal(viewer.read('/view/editing'), true)
  assert.ok(size() < 32 * 1024, `${size()} bytes while editing`)

  // The archive's list fits too, and replaces the task in the view.
  for (let i = 0; i < 150; i += 1) {
    const task = await engine.add(ROOT, { title: long(200) }, owner)
    await engine.archive(task.id, true, owner)
  }
  await viewer.press({ type: 'Button', text: 'Cancel' })
  await drawn(viewer)
  await viewer.press({ type: 'IconButton', label: 'Archived tasks' })
  await drawn(viewer)
  assert.equal(viewer.read('/view/task'), undefined)
  assert.ok((viewer.read('/view/archived') as unknown[]).length > 0)
  assert.ok(size() < 32 * 1024, `${size()} bytes with the archive`)
  assert.deepEqual(viewer.errors, [])
})

test('a stored task or feature that names no project is left out, said once, and the board still draws', async () => {
  const first = await board()
  await first.engine.add(ROOT, { title: 'Kept' }, first.owner)
  await first.engine.add(ROOT, { title: 'Lost' }, first.owner)
  await first.engine.addFeature(ROOT, 'Old feature', '')
  await first.settled()
  first.worker.launcher.stop()
  const store = first.fake.services.storage
  const global = Object.fromEntries(store.keys().map((key) => [key, structuredClone(store.peek(key))])) as Record<string, Record<string, unknown>>
  // A record from before the board held every project names none.
  delete global['task.t2']?.project
  delete global['feature.f1']?.project
  const index = global.index as { rows: Array<Record<string, unknown>>; features: Array<Record<string, unknown>> }
  for (const row of index.rows) if (row.id === 't2') delete row.project
  for (const feature of index.features) delete feature.project

  const warned: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => void warned.push(args.join(' '))
  try {
    const made = await setup({ storage: { global } })
    const viewer = await openSurface(made.fake, { panelId: 'board', workspaceId: 'ws-app' })
    await made.settled()
    await viewer.settled()
    assert.deepEqual(cardsIn(viewer, 'triage'), ['Kept'])
    clean(viewer)
    // A new task does not take the id of the one that was left out.
    await made.engine.add(ROOT, { title: 'New' }, made.owner)
    assert.deepEqual((await made.engine.list()).map((row) => row.id).sort(), ['t1', 't3'])
    assert.equal(warned.filter((line) => line.includes('does not say which project')).length, 1)
  } finally {
    console.warn = warn
  }
})
