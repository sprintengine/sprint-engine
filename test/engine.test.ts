// The board's rules, against the SDK's fake storage: lanes, order, the atomic
// take, review and send back, archive, and an index rebuilt from its tasks.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { getModuleStorage, type ModuleStorageService } from '@builddog/extension-sdk'
import { createFakeMainHost } from '@builddog/extension-sdk/testing'

import { type Caller, createEngine } from '../extension/src/engine'
import { createBoardStore } from '../extension/src/store'
import { OpError } from '../extension/src/errors'
import { normaliseTaskId, orderAt } from '../extension/src/model'
import { manifest } from './manifest'

const ROOT = '/Users/dev/projects/app'
const alice: Caller = { verified: true, workspaceId: 'ws-a', agentId: 'agent-a', cliId: 'claude-code' }
const bob: Caller = { verified: true, workspaceId: 'ws-b', agentId: 'agent-b', cliId: 'codex' }

function setup() {
  let clock = 1_000_000
  const fake = createFakeMainHost({ manifest })
  const engine = createEngine({ storage: getModuleStorage(fake.host), now: () => clock })
  return { fake, engine, tick: (ms = 1000) => (clock += ms) }
}

// Storage whose writes to one key fail while `failing` holds that key.
function flakyStorage(storage: ModuleStorageService) {
  const state = { failing: null as string | null, code: 'io' }
  const flaky = new Proxy(storage, {
    get(target, name, receiver) {
      if (name === 'set') {
        return async (input: Parameters<ModuleStorageService['set']>[0]) =>
          input.key === state.failing ? { ok: false, code: state.code, message: 'The disk is full.' } : target.set(input)
      }
      return Reflect.get(target, name, receiver)
    },
  })
  return { flaky, state }
}

const rejectsWith = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => error instanceof OpError && error.code === code)
}

test('a task needs only a title, and new tasks go to Triage', async () => {
  const { engine, fake } = setup()
  const task = await engine.add(ROOT, { title: 'Fix the login form' }, { kind: 'owner' })
  assert.equal(task.id, 't1')
  assert.equal(task.lane, 'triage')
  assert.equal(task.body, '')
  assert.deepEqual(task.links, [])
  assert.equal(task.archived, false)
  assert.ok(fake.services.storage.peek('task.t1'))
  assert.ok(fake.services.storage.peek('index'))
})

test('task ids are read the way people type them', () => {
  assert.equal(normaliseTaskId('t12'), 't12')
  assert.equal(normaliseTaskId('T12'), 't12')
  assert.equal(normaliseTaskId('#12'), 't12')
  assert.equal(normaliseTaskId(12), 't12')
  assert.equal(normaliseTaskId('twelve'), null)
  assert.equal(normaliseTaskId(0), null)
})

test('the list is short rows that never carry a body', async () => {
  const { engine, fake } = setup()
  await engine.add(ROOT, { title: 'One', body: 'x'.repeat(5000) }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'Two', feature: 'Search' }, { kind: 'owner' })
  const calls = fake.services.storage.calls.length
  const rows = await engine.list()
  assert.equal(rows.length, 2)
  assert.equal('body' in (rows[0] as object), false)
  assert.equal('log' in (rows[0] as object), false)
  assert.equal(fake.services.storage.calls.length - calls, 1, 'listing reads the index alone')
  assert.deepEqual((await engine.list({ text: 'two' })).map((row) => row.id), ['t2'])
  assert.deepEqual((await engine.list({ featureId: 'f1' })).map((row) => row.id), ['t2'])
})

test('an agent adds to Triage, or to In progress held by itself, but never to Ready', async () => {
  const { engine } = setup()
  const idea = await engine.add(ROOT, { title: 'Idea' }, { kind: 'agent', caller: alice })
  assert.equal(idea.lane, 'triage')
  const doing = await engine.add(ROOT, { title: 'Doing', lane: 'in_progress' }, { kind: 'agent', caller: alice })
  assert.equal(doing.holder?.agentId, 'agent-a')
  await rejectsWith(engine.add(ROOT, { title: 'Queue', lane: 'ready' }, { kind: 'agent', caller: alice }), 'not_allowed')
  await rejectsWith(
    engine.add(ROOT, { title: 'Doing', lane: 'in_progress' }, { kind: 'agent', caller: { verified: false, cliId: 'codex' } }),
    'not_allowed',
  )
})

test('moves keep the order the owner chose', async () => {
  const { engine } = setup()
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title }, { kind: 'owner' })
  await engine.move('t3', 'triage', 0, { kind: 'owner' })
  assert.deepEqual((await engine.list()).map((row) => row.title), ['C', 'A', 'B'])
  await engine.move('t1', 'ready', 0, { kind: 'owner' })
  await engine.move('t2', 'ready', 1, { kind: 'owner' })
  const ready = await engine.list({ lane: 'ready' })
  assert.deepEqual(ready.map((row) => row.title), ['A', 'B'])
})

test('a move that names a card is placed by that card when the board is changed, and goes last once that card has left', async () => {
  const { engine } = setup()
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title }, { kind: 'owner' })
  // The person drops C before B; meanwhile a new card lands at the top. By its place, C would land before A.
  await engine.add(ROOT, { title: 'D' }, { kind: 'owner' })
  await engine.move('t4', 'triage', 0, { kind: 'owner' })
  await engine.move('t3', 'triage', { before: 't2' }, { kind: 'owner' })
  assert.deepEqual((await engine.list()).map((row) => row.title), ['D', 'A', 'C', 'B'])
  await engine.move('t4', 'triage', { after: 't1' }, { kind: 'owner' })
  assert.deepEqual((await engine.list()).map((row) => row.title), ['A', 'D', 'C', 'B'])
  // B has left the lane, so a drop before it goes to the end.
  await engine.move('t2', 'ready', 0, { kind: 'owner' })
  await engine.move('t1', 'triage', { before: 't2' }, { kind: 'owner' })
  assert.deepEqual((await engine.list({ lane: 'triage' })).map((row) => row.title), ['D', 'C', 'A'])
})

test('orders are spread out again when midpoints run out', async () => {
  const { engine } = setup()
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title }, { kind: 'owner' })
  for (let i = 0; i < 60; i += 1) await engine.move(i % 2 ? 't2' : 't3', 'triage', 1, { kind: 'owner' })
  const orders = (await engine.list()).map((row) => row.order)
  assert.equal(new Set(orders).size, 3)
  assert.equal(orderAt([], 0), 1024)
})

test('the owner can move a task out of Done, and an agent cannot', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await engine.move('t1', 'done', undefined, { kind: 'owner' })
  await rejectsWith(engine.move('t1', 'ready', undefined, { kind: 'agent', caller: alice }), 'not_allowed')
  await rejectsWith(engine.review('t1', 'Look', { kind: 'agent', caller: alice }), 'not_allowed')
  await rejectsWith(engine.take(ROOT, 't1', alice, { ownChat: false }), 'conflict')
  assert.equal((await engine.get('t1')).lane, 'done')

  const moved = await engine.move('t1', 'in_progress', 0, { kind: 'owner' })
  assert.equal(moved.lane, 'in_progress')
  assert.match(moved.log.at(-1)?.text ?? '', /Moved to In progress/)
})

test('two agents taking one task at once: exactly one holds it', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'Only one', lane: 'ready' }, { kind: 'owner' })
  const results = await Promise.allSettled([
    engine.take(ROOT, 't1', alice, { ownChat: false }),
    engine.take(ROOT, 't1', bob, { ownChat: false }),
  ])
  const won = results.filter((result) => result.status === 'fulfilled')
  const lost = results.filter((result) => result.status === 'rejected')
  assert.equal(won.length, 1)
  assert.equal(lost.length, 1)
  assert.equal((lost[0] as PromiseRejectedResult).reason.code, 'conflict')
  const task = await engine.get('t1')
  assert.equal(task.lane, 'in_progress')
  assert.ok(task.holder?.agentId === 'agent-a' || task.holder?.agentId === 'agent-b')
})

test('many agents taking the next task at once each get a different one', async () => {
  const { engine } = setup()
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title, lane: 'ready' }, { kind: 'owner' })
  const callers = Array.from({ length: 5 }, (_, i) => ({ verified: true, workspaceId: `ws-${i}`, agentId: `agent-${i}` }))
  const results = await Promise.all(callers.map((caller) => engine.take(ROOT, undefined, caller, { ownChat: false })))
  const taken = results.filter((result) => result !== null).map((result) => result?.task.id)
  assert.deepEqual([...taken].sort(), ['t1', 't2', 't3'])
  assert.equal(results.filter((result) => result === null).length, 2)
  const holders = (await engine.list()).map((row) => row.holder?.agentId)
  assert.equal(new Set(holders).size, 3)
})

test('taking again is a no-op for the holder, and a task outside Ready cannot be taken', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  assert.equal((await engine.take(ROOT, 't1', alice, { ownChat: false }))?.already, false)
  assert.equal((await engine.take(ROOT, 't1', alice, { ownChat: false }))?.already, true)
  await rejectsWith(engine.take(ROOT, 't1', bob, { ownChat: false }), 'conflict')
  await rejectsWith(engine.take(ROOT, 't2', bob, { ownChat: false }), 'conflict')
  await rejectsWith(engine.take(ROOT, 't9', bob, { ownChat: false }), 'not_found')
})

test('the next task skips one whose start time has not come', async () => {
  const { engine, tick } = setup()
  await engine.add(ROOT, { title: 'Later', lane: 'ready' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'Now', lane: 'ready' }, { kind: 'owner' })
  await engine.setStart('t1', { kind: 'at', at: engine.now() + 60_000 })
  assert.equal((await engine.take(ROOT, undefined, alice, { ownChat: false }))?.task.id, 't2')
  assert.equal(await engine.take(ROOT, undefined, bob, { ownChat: false }), null)
  tick(61_000)
  assert.equal((await engine.take(ROOT, undefined, bob, { ownChat: false }))?.task.id, 't1')
})

test('review puts a task in In review with its one-line request, and only its holder can', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await engine.take(ROOT, 't1', alice, { ownChat: false })
  await rejectsWith(engine.review('t1', 'Look', { kind: 'agent', caller: bob }), 'not_allowed')
  const task = await engine.review('t1', 'Is the new copy right?', { kind: 'agent', caller: alice })
  assert.equal(task.lane, 'in_review')
  assert.equal(task.review, 'Is the new copy right?')
  assert.equal(task.holder?.agentId, 'agent-a')
})

test('send back returns a held task to In progress with the owner’s note, and an unheld one to Ready', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await engine.take(ROOT, 't1', alice, { ownChat: false })
  await engine.review('t1', 'Look', { kind: 'agent', caller: alice })
  const back = await engine.sendBack('t1', 'Use the shorter wording.')
  assert.equal(back.lane, 'in_progress')
  assert.equal(back.review, undefined)
  assert.equal(back.holder?.agentId, 'agent-a')
  assert.deepEqual(back.log.at(-1)?.who, { kind: 'owner' })
  assert.equal(back.log.at(-1)?.text, 'Use the shorter wording.')

  await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  await engine.review('t2', 'Is this worth doing?', { kind: 'owner' })
  assert.equal((await engine.sendBack('t2', 'Yes.')).lane, 'ready')
})

test('send back, and a move that names the lane it is made from, are refused once the task has left that lane or was archived', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await engine.move('t1', 'in_review', 0, { kind: 'owner' })
  await engine.move('t1', 'done', undefined, { kind: 'owner' })
  await assert.rejects(engine.sendBack('t1', 'Late.'), { code: 'conflict', message: 'Task t1 is in Done now, so it was not sent back.' })
  await assert.rejects(engine.move('t1', 'ready', undefined, { kind: 'owner' }, 'in_review'), { code: 'conflict', message: 'Task t1 is in Done now, so it was not moved.' })
  await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  await engine.move('t2', 'in_review', 0, { kind: 'owner' })
  await engine.archive('t2', true, { kind: 'owner' })
  await assert.rejects(engine.sendBack('t2', 'Late.'), { code: 'conflict', message: 'Task t2 is archived now, so it was not sent back.' })
  assert.equal((await engine.get('t1')).lane, 'done')
  assert.equal((await engine.get('t2')).lane, 'in_review')
  // Without a lane to start from, the owner's move is never refused.
  assert.equal((await engine.move('t1', 'ready', undefined, { kind: 'owner' })).lane, 'ready')
})

test('moving a task back to Ready or Triage lets go of its holder', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await engine.take(ROOT, 't1', alice, { ownChat: false })
  const moved = await engine.move('t1', 'ready', undefined, { kind: 'owner' })
  assert.equal(moved.holder, undefined)
  assert.equal((await engine.take(ROOT, 't1', bob, { ownChat: false }))?.task.holder?.agentId, 'agent-b')
})

test('notes are appended in order, with who wrote them', async () => {
  const { engine, tick } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  tick()
  await engine.note('t1', 'First.', { kind: 'agent', caller: alice })
  tick()
  const task = await engine.note('t1', 'Second.', { kind: 'owner' })
  assert.deepEqual(task.log.slice(-2).map((note) => note.text), ['First.', 'Second.'])
  assert.equal(task.log.at(-2)?.who.kind, 'agent')
})

test('links are kept once per address', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await engine.link('t1', { kind: 'pull_request', url: 'https://github.com/o/r/pull/7' }, { kind: 'owner' })
  const task = await engine.link('t1', { kind: 'pull_request', url: 'https://github.com/o/r/pull/7/files', title: 'PR' }, { kind: 'owner' })
  assert.equal(task.links.length, 1)
  assert.equal(task.links[0]?.title, 'PR')
  assert.deepEqual((await engine.list())[0]?.pullRequests, ['https://github.com/o/r/pull/7'])
})

test('archived tasks leave the list unless asked for', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await engine.archive('t1', true, { kind: 'owner' })
  assert.equal((await engine.list()).length, 0)
  assert.equal((await engine.list({ includeArchived: true })).length, 1)
})

test('features count their tasks per lane', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A', feature: 'Search' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'B', feature: 'search', lane: 'ready' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'C', feature: 'Billing' }, { kind: 'owner' })
  const features = await engine.features()
  assert.deepEqual(features.map((feature) => [feature.name, feature.total]), [['Search', 2], ['Billing', 1]])
  assert.equal(features[0]?.counts.ready, 1)
  await rejectsWith(engine.addFeature(ROOT, 'search', ''), 'conflict')
})

test('a lost index is rebuilt from the task records', async () => {
  const { engine, fake } = setup()
  await engine.add(ROOT, { title: 'A', feature: 'Search' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  fake.services.storage.changeExternally('index', undefined)
  const rows = await engine.list()
  assert.deepEqual(rows.map((row) => row.title).sort(), ['A', 'B'])
  assert.equal((await engine.add(ROOT, { title: 'C' }, { kind: 'owner' })).id, 't3')
})

test('settings keep the number of agents within bounds', async () => {
  const { engine } = setup()
  assert.deepEqual(await engine.settings(), { pickUpReady: false, maxAgents: 3 })
  await engine.setSettings({ pickUpReady: true, maxAgents: 5, cli: 'codex' })
  assert.deepEqual(await engine.settings(), { pickUpReady: true, maxAgents: 5, cli: 'codex' })
  await rejectsWith(engine.setSettings({ maxAgents: 0 }), 'invalid')
})

test('a task whose index row was never written is repaired when read, and never written over', async () => {
  const { engine, fake } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  // The worker stopped after writing t2 and before writing the index.
  const orphan = { ...(fake.services.storage.peek('task.t1') as object), id: 't2', title: 'Orphan', order: 2048 }
  fake.services.storage.seed('task.t2', orphan)

  const added = await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  assert.equal(added.id, 't3')
  assert.equal((await engine.get('t2')).title, 'Orphan')
  assert.ok((await engine.list()).some((row) => row.id === 't2'), 'reading it repaired its row')
})

test('a row that is behind its task is repaired, and the next take decides on the task', async () => {
  const { engine, fake } = setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, { kind: 'owner' })
  const stale = fake.services.storage.peek('index')
  await engine.take(ROOT, 't1', alice, { ownChat: false })
  // The take's index write was lost: the index still says t1 is Ready and free.
  fake.services.storage.seed('index', stale)

  const taken = await engine.take(ROOT, undefined, bob, { ownChat: false })
  assert.equal(taken?.task.id, 't2')
  assert.equal((await engine.get('t1')).holder?.agentId, 'agent-a')
  const row = (await engine.list()).find((known) => known.id === 't1')
  assert.equal(row?.lane, 'in_progress')
})

test('an add whose index write fails leaves no task behind', async () => {
  const fake = createFakeMainHost({ manifest })
  const { flaky, state } = flakyStorage(getModuleStorage(fake.host))
  const engine = createEngine({ storage: flaky, now: () => 1_000_000 })
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  state.failing = 'index'
  await assert.rejects(engine.add(ROOT, { title: 'Lost' }, { kind: 'owner' }), /disk is full/)
  assert.equal(fake.services.storage.peek('task.t2'), undefined)
  state.failing = null
  const next = await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  assert.equal(next.id, 't2')
  assert.deepEqual((await engine.list()).map((row) => row.title), ['A', 'B'])
})

test('a task whose start is not due cannot be taken by id, nor reserved by the launcher', async () => {
  const { engine, tick } = setup()
  await engine.add(ROOT, { title: 'Later', lane: 'ready' }, { kind: 'owner' })
  await engine.setStart('t1', { kind: 'at', at: 1_000_000 + 60_000 })
  await assert.rejects(engine.take(ROOT, 't1', alice, { ownChat: false }), /starts at .* UTC, and cannot be taken before then/)
  assert.equal(await engine.markLaunching('t1', 'c1'), null)
  await engine.setStart('t1', { kind: 'reset', after: 1_000_000 + 60_000 })
  await assert.rejects(engine.take(ROOT, 't1', alice, { ownChat: false }), /plan limit to reset/)

  // With no start rule and pick-up off, the launcher has nothing to reserve.
  await engine.setStart('t1', null)
  assert.equal(await engine.markLaunching('t1', 'c2'), null)
  await engine.setStart('t1', { kind: 'at', at: 1_000_000 + 60_000 })
  tick(60_000)
  assert.equal(await engine.markLaunching('t1', 'c3'), null, 'no CLI is named')
  await engine.setSettings({ cli: 'claude-code' })
  assert.ok(await engine.markLaunching('t1', 'c4'))
})

test('a task keeps at most 20 links, of which at most 10 pull requests', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  for (let i = 1; i <= 10; i += 1) await engine.link('t1', { kind: 'pull_request', url: `https://forge.example/r/pull/${i}` }, { kind: 'owner' })
  await rejectsWith(engine.link('t1', { kind: 'pull_request', url: 'https://forge.example/r/pull/11' }, { kind: 'owner' }), 'invalid')
  for (let i = 1; i <= 10; i += 1) await engine.link('t1', { kind: 'other', url: `https://example.com/${i}` }, { kind: 'owner' })
  await rejectsWith(engine.link('t1', { kind: 'mockup', url: 'https://example.com/m' }, { kind: 'owner' }), 'invalid')
  // Turning an existing link into a pull request counts too.
  await rejectsWith(engine.link('t1', { kind: 'pull_request', url: 'https://example.com/1' }, { kind: 'owner' }), 'invalid')
  assert.equal((await engine.get('t1')).links.length, 20)
})

test('archived rows are kept out of the main index key', async () => {
  const { engine, fake } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await engine.add(ROOT, { title: 'B' }, { kind: 'owner' })
  await engine.archive('t1', true, { kind: 'owner' })
  const main = fake.services.storage.peek('index') as { rows: Array<{ id: string }> }
  const archived = fake.services.storage.peek('archived') as { rows: Array<{ id: string }> }
  assert.deepEqual(main.rows.map((row) => row.id), ['t2'])
  assert.deepEqual(archived.rows.map((row) => row.id), ['t1'])
  assert.deepEqual((await engine.list({ includeArchived: true })).map((row) => row.id), ['t1', 't2'])
  await engine.archive('t1', false, { kind: 'owner' })
  assert.equal((fake.services.storage.peek('archived') as { rows: unknown[] }).rows.length, 0)
  assert.equal((fake.services.storage.peek('index') as { rows: unknown[] }).rows.length, 2)
})

test('a full archive says that deleting archived tasks makes room', async () => {
  const fake = createFakeMainHost({ manifest })
  const { flaky, state } = flakyStorage(getModuleStorage(fake.host))
  const engine = createEngine({ storage: flaky, now: () => 1_000_000 })
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  state.failing = 'archived'
  state.code = 'value_too_large'
  await assert.rejects(engine.archive('t1', true, { kind: 'owner' }), /Delete archived tasks for good to make room\./)
})

test('a full index is said as such', async () => {
  const fake = createFakeMainHost({ manifest })
  const { flaky, state } = flakyStorage(getModuleStorage(fake.host))
  const engine = createEngine({ storage: flaky, now: () => 1_000_000 })
  state.failing = 'index'
  state.code = 'value_too_large'
  await assert.rejects(engine.add(ROOT, { title: 'A' }, { kind: 'owner' }), /The board’s index is full\. Archive tasks in Done to make room\./)
})

test('a task keeps its most recent notes, and can always be saved', async () => {
  const { engine } = setup()
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  for (let i = 1; i <= 205; i += 1) await engine.note('t1', `Note ${i}.`, { kind: 'owner' })
  let task = await engine.get('t1')
  assert.equal(task.log.length, 200)
  assert.equal(task.logDropped, 6)
  assert.equal(task.log.at(-1)?.text, 'Note 205.')

  // Long notes of characters that take three bytes each would pass the cap of 1 MB.
  for (let i = 1; i <= 100; i += 1) await engine.note('t1', '€'.repeat(4000), { kind: 'owner' })
  task = await engine.get('t1')
  assert.ok(Buffer.byteLength(JSON.stringify(task)) <= 900_000)
  assert.ok((task.logDropped ?? 0) > 6)
})

test('one task that cannot be saved does not keep the others from hearing a merge', async () => {
  const fake = createFakeMainHost({ manifest })
  const { flaky, state } = flakyStorage(getModuleStorage(fake.host))
  const engine = createEngine({ storage: flaky, now: () => 1_000_000 })
  const url = 'https://github.com/owner/repo/pull/42'
  for (const title of ['A', 'B']) {
    const task = await engine.add(ROOT, { title }, { kind: 'owner' })
    await engine.link(task.id, { kind: 'pull_request', url }, { kind: 'owner' })
  }
  state.failing = 'task.t1'
  const { moved, failed } = await engine.markMerged(url)
  assert.deepEqual(moved.map((task) => task.id), ['t2'])
  assert.deepEqual(failed.map((task) => task.id), ['t1'])
  assert.equal((await engine.get('t2')).lane, 'done')
})

test('adding a feature always makes a new one, even with a name that looks like an id', async () => {
  const { engine } = setup()
  const first = await engine.addFeature(ROOT, 'Search', '')
  const second = await engine.addFeature(ROOT, first.id, 'A feature named like an id.')
  assert.notEqual(second.id, first.id)
  assert.equal(second.name, first.id)
  assert.equal(second.body, 'A feature named like an id.')
})

test('the first read of a board in a run lists a task whose row was lost, and drops a row whose task is gone', async () => {
  const fake = createFakeMainHost({ manifest })
  const storage = getModuleStorage(fake.host)
  const before = createEngine({ storage, now: () => 1_000_000 })
  await before.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await before.add(ROOT, { title: 'B' }, { kind: 'owner' })
  await before.addFeature(ROOT, 'Search', '')
  const index = fake.services.storage.peek('index') as { rows: unknown[]; features: unknown[] }
  // The worker stopped after writing t3 and before writing the index, and t2's record was lost.
  fake.services.storage.seed('task.t3', { ...(fake.services.storage.peek('task.t1') as object), id: 't3', title: 'Orphan' })
  fake.services.storage.seed('feature.f2', { id: 'f2', name: 'Orphan feature', body: '', archived: false, createdAt: 5_000_000, updatedAt: 5_000_000 })
  await storage.delete({ key: 'task.t2' })
  fake.services.storage.seed('index', index)

  const next = createEngine({ storage, now: () => 2_000_000 })
  assert.deepEqual((await next.list()).map((row) => row.title), ['A', 'Orphan'])
  assert.deepEqual((await next.features()).map((feature) => feature.name), ['Search', 'Orphan feature'])
  const stored = fake.services.storage.peek('index') as { rows: Array<{ id: string }> }
  assert.deepEqual(stored.rows.map((row) => row.id).sort(), ['t1', 't3'])
})

test('while the chat that a task was taken from is still stopping, nothing takes or reserves the task', async () => {
  const { engine } = setup()
  await engine.setSettings({ pickUpReady: true, cli: 'claude-code' })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await engine.take(ROOT, 't1', alice, { ownChat: true })
  await engine.move('t1', 'ready', 0, { kind: 'owner' })
  assert.deepEqual((await engine.get('t1')).stopping, [{ workspaceId: 'ws-a', agentId: 'agent-a' }])

  await assert.rejects(engine.take(ROOT, 't1', bob, { ownChat: false }), /still being stopped/)
  assert.equal(await engine.take(ROOT, undefined, bob, { ownChat: false }), null)
  assert.equal(await engine.markLaunching('t1', 'c1'), null)

  await engine.clearStopping('t1', 'agent-a')
  assert.ok(await engine.markLaunching('t1', 'c2'))
})

test('a row that leaves the archive is written to the main index first', async () => {
  const fake = createFakeMainHost({ manifest })
  const { flaky, state } = flakyStorage(getModuleStorage(fake.host))
  const engine = createEngine({ storage: flaky, now: () => 1_000_000 })
  await engine.add(ROOT, { title: 'A' }, { kind: 'owner' })
  await engine.archive('t1', true, { kind: 'owner' })

  // A whole-index write, as a repair makes, that brings t1 back out of the archive.
  const store = createBoardStore(flaky)
  const index = await store.readIndex()
  const row = index.rows.find((known) => known.id === 't1')
  assert.ok(row)
  row.archived = false
  state.failing = 'index'
  await assert.rejects(store.writeIndex(index), /disk is full/)
  const archived = fake.services.storage.peek('archived') as { rows: Array<{ id: string }> }
  assert.deepEqual(archived.rows.map((known) => known.id), ['t1'], 'the row is still in the archive')
})
