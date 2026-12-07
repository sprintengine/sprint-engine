// The worker's methods, called the way a surface calls them.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { BoardView } from '../extension/src/methods'
import { ROOT, setup } from './harness'

const ws = { workspaceId: 'ws-app' }

test('a surface reads the board as lanes, features, settings and the number of running chats', async () => {
  const { fake } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A', feature: 'Search' })
  await fake.methods.operate('task.add', { ...ws, title: 'B', lane: 'ready' })
  const answer = await fake.methods.read('board.get', ws)
  assert.ok(answer.ok)
  const view = answer.result as BoardView
  assert.deepEqual(view.lanes.map((lane) => [lane.title, lane.tasks.length]), [
    ['Triage', 1],
    ['Ready', 1],
    ['In progress', 0],
    ['In review', 0],
    ['Done', 0],
  ])
  assert.equal(view.features[0]?.name, 'Search')
  assert.equal(view.features[0]?.counts.triage, 1)
  assert.deepEqual(view.settings, { pickUpReady: false, maxAgents: 3, cli: 'claude-code' })
  assert.equal(view.running, 0)
  assert.deepEqual(view.limitClis, ['claude-code', 'codex'])
  assert.deepEqual(fake.undeclared, [])
})

test('moving, editing, archiving and noting a task', async () => {
  const { fake, engine } = await setup()
  for (const title of ['A', 'B']) await fake.methods.operate('task.add', { ...ws, title })
  assert.ok((await fake.methods.operate('task.move', { ...ws, id: 't2', lane: 'triage', index: 0 })).ok)
  assert.deepEqual((await engine.list(ROOT)).map((row) => row.title), ['B', 'A'])
  assert.ok((await fake.methods.operate('task.edit', { ...ws, id: 't1', title: 'A, renamed', body: 'More words.', feature: 'Billing' })).ok)
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.title, 'A, renamed')
  assert.equal(task.body, 'More words.')
  assert.ok(task.featureId)
  assert.ok((await fake.methods.operate('task.edit', { ...ws, id: 't1', feature: null })).ok)
  assert.equal((await engine.get(ROOT, 't1')).featureId, undefined)
  assert.ok((await fake.methods.operate('task.note', { ...ws, id: 't1', text: 'Keep it short.' })).ok)
  assert.ok((await fake.methods.operate('task.archive', { ...ws, id: 't1', archived: true })).ok)
  assert.equal((await engine.list(ROOT)).length, 1)
})

test('refusals come back as answers with a code and a sentence', async () => {
  const { fake } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  const missing = await fake.methods.read('task.get', { ...ws, id: 't9' })
  assert.equal(!missing.ok && missing.code, 'not_found')
  const invalid = await fake.methods.operate('task.move', { ...ws, id: 't1', lane: 'doing' })
  assert.equal(!invalid.ok && invalid.code, 'invalid_params')
  const extra = await fake.methods.operate('task.add', { ...ws, title: 'A', colour: 'red' })
  assert.equal(!extra.ok && extra.code, 'invalid_params')
  const noWorkspace = await fake.methods.read('board.get', {})
  assert.equal(!noWorkspace.ok && noWorkspace.code, 'invalid_params')
})

test('the owner’s move out of Done is never refused', async () => {
  const { fake, engine } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  await fake.methods.operate('task.move', { ...ws, id: 't1', lane: 'done' })
  for (const lane of ['ready', 'done', 'triage', 'done', 'in_review'] as const) {
    const moved = await fake.methods.operate('task.move', { ...ws, id: 't1', lane })
    assert.ok(moved.ok, `to ${lane}`)
  }
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_review')
})

test('a start time can be set and cleared without a CLI, and makes no scheduled agent', async () => {
  const { fake, engine } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A', lane: 'ready' })
  const at = Date.UTC(2026, 11, 8, 6, 30)
  assert.ok((await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'at', at } })).ok)
  assert.deepEqual((await engine.get(ROOT, 't1')).start, { kind: 'at', at })
  assert.equal(fake.services.scheduledAgents.all().length, 0)
  assert.ok((await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: null })).ok)
  assert.equal((await engine.get(ROOT, 't1')).start, undefined)
  const bad = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'soon' } })
  assert.equal(!bad.ok && bad.code, 'invalid_params')
})

test('the owner can delete a task for good, archived or not, and an archived one leaves the archive', async () => {
  const { fake, engine } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  await fake.methods.operate('task.add', { ...ws, title: 'B' })
  await fake.methods.operate('task.add', { ...ws, title: 'C' })
  await fake.methods.operate('task.archive', { ...ws, id: 't1', archived: true })
  assert.ok((await fake.methods.operate('task.delete', { ...ws, id: 't1' })).ok)
  assert.equal(fake.services.storage.peek('task.t1', ROOT), undefined)
  assert.equal((fake.services.storage.peek('archived', ROOT) as { rows: unknown[] }).rows.length, 0)
  // A task that is not archived is archived first, then deleted.
  assert.ok((await fake.methods.operate('task.delete', { ...ws, id: 't2' })).ok)
  assert.equal(fake.services.storage.peek('task.t2', ROOT), undefined)
  assert.deepEqual((await engine.list(ROOT, { includeArchived: true })).map((row) => row.id), ['t3'])
})

test('deleting a task that one of the board’s chats works on stops that chat before the record goes', async () => {
  const { fake, engine, owner, settled, chats } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  assert.ok((await fake.methods.operate('task.delete', { ...ws, id: 't1' })).ok)
  assert.equal(chats()[0]?.stopped, true)
  assert.equal(fake.services.storage.peek('task.t1', ROOT), undefined)
})

/** A conversation service whose creates wait until the test lets them go, as a slow start of a chat would. */
function slowCreates() {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  let asked: () => void = () => {}
  const started = new Promise<void>((resolve) => (asked = resolve))
  return {
    gate: release,
    started,
    services: {
      // biome-ignore lint/suspicious/noExplicitAny: a registry's methods differ from service to service.
      'conversation.module-service': (registry: Record<string, (...args: any[]) => any>) => ({
        ...registry,
        create: async (...args: unknown[]) => {
          asked()
          await gate
          return registry.create?.(...args)
        },
      }),
    },
  }
}

test('deleting a task while the board is still starting its chat waits for the chat, and stops it', async () => {
  const slow = slowCreates()
  const { fake, engine, owner, settled, chats } = await setup({ services: slow.services })
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await slow.started
  const deleting = fake.methods.operate('task.delete', { ...ws, id: 't1' })
  // The delete archives the task first, so the chat finds it archived when it is ready.
  await new Promise((resolve) => setTimeout(resolve, 10))
  slow.gate()
  assert.ok((await deleting).ok)
  // The chat was stopped before the delete answered.
  assert.equal(chats().length, 1)
  assert.equal(chats()[0]?.stopped, true)
  assert.equal(fake.services.storage.peek('task.t1', ROOT), undefined)
  await settled()
})

test('a chat that is ready only after its task was deleted is stopped', async () => {
  const slow = slowCreates()
  const { engine, owner, settled, chats } = await setup({ services: slow.services })
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await slow.started
  await engine.archive(ROOT, 't1', true, owner)
  await engine.deleteArchived(ROOT, 't1')
  slow.gate()
  await settled()
  assert.equal(chats().length, 1)
  assert.equal(chats()[0]?.stopped, true)
})

test('an archived task whose chat the board is still stopping is not deleted yet', async () => {
  const { engine, owner, settled, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  worker.launcher.stop()
  await engine.archive(ROOT, 't1', true, owner)
  assert.equal((await engine.get(ROOT, 't1')).stopping?.length, 1)
  await assert.rejects(engine.deleteArchived(ROOT, 't1'), /still stopping the chat/)
  assert.equal((await engine.get(ROOT, 't1')).archived, true)
})

test('a start is refused while no CLI can be found for the task', async () => {
  const { fake } = await setup({ boardCli: null })
  await fake.methods.operate('task.add', { ...ws, title: 'A', lane: 'ready' })
  for (const start of [{ kind: 'at', at: Date.UTC(2026, 11, 8, 6, 30) }, { kind: 'reset' }]) {
    const answer = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start })
    assert.equal(!answer.ok && answer.code, 'invalid')
    assert.match(!answer.ok ? answer.message : '', /Choose a CLI for this task, or a default CLI for the board/)
  }
  await fake.methods.operate('task.set-agent', { ...ws, id: 't1', cli: 'codex', model: null })
  assert.ok((await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'at', at: Date.UTC(2026, 11, 8, 6, 30) } })).ok)
})

test('turning pick-up on starts the tasks already in Ready', async () => {
  const { fake, settled, chats } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A', lane: 'ready' })
  await settled()
  assert.equal(chats().length, 0)
  const answer = await fake.methods.operate('settings.set', { ...ws, pickUpReady: true, maxAgents: 2 })
  assert.ok(answer.ok)
  await settled()
  assert.equal(chats().length, 1)
  const bad = await fake.methods.operate('settings.set', { ...ws, maxAgents: 99 })
  assert.equal(!bad.ok && bad.code, 'invalid_params')
})

test('send back answers whether the note reached the chat', async () => {
  const { fake, settled, chats } = await setup()
  await fake.methods.operate('settings.set', { ...ws, pickUpReady: true })
  await fake.methods.operate('task.add', { ...ws, title: 'A', lane: 'ready' })
  await settled()
  const chat = chats()[0]?.summary
  assert.ok(chat)
  await fake.tools.call('sprint_review', { id: 't1', request: 'Which?' }, { kind: 'studio-agent', ...chat, verified: true })
  const answer = await fake.methods.operate('task.send-back', { ...ws, id: 't1', note: 'The first.' })
  assert.ok(answer.ok)
  assert.equal((answer.result as { delivered: boolean }).delivered, true)
})

test('features can be added, renamed and archived', async () => {
  const { fake } = await setup()
  const added = await fake.methods.operate('feature.add', { ...ws, name: 'Search', body: 'Find things.' })
  assert.ok(added.ok)
  const id = (added.result as { id: string }).id
  assert.ok((await fake.methods.operate('feature.edit', { ...ws, id, name: 'Find', archived: true })).ok)
  const list = await fake.methods.read('feature.list', ws)
  assert.ok(list.ok)
  assert.deepEqual((list.result as Array<{ name: string; archived: boolean }>).map((f) => [f.name, f.archived]), [['Find', true]])
  const clash = await fake.methods.operate('feature.add', { ...ws, name: 'find' })
  assert.equal(!clash.ok && clash.code, 'conflict')
})

test('every change is pushed to surfaces as board.changed', async () => {
  const { fake } = await setup()
  const before = fake.emitted.length
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  await fake.methods.operate('settings.set', { ...ws, maxAgents: 2 })
  const topics = fake.emitted.slice(before).map((event) => event.topic)
  assert.ok(topics.length >= 2)
  assert.ok(topics.every((topic) => topic === 'board.changed'))
})

test('a row carries what a card shows: the latest written note, a mock-up and when it entered its lane', async () => {
  const { fake, advance, now } = await setup()
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  const added = now()
  advance(60_000)
  await fake.methods.operate('task.note', { ...ws, id: 't1', text: 'First   thought.\nSecond line.' })
  // A line that the board records about a change is not a note.
  await fake.methods.operate('task.edit', { ...ws, id: 't1', title: 'A, renamed' })
  await fake.methods.operate('task.link', { ...ws, id: 't1', kind: 'mockup', url: 'https://example.com/mock' })
  let row = ((await fake.methods.read('board.get', ws)) as { ok: true; result: BoardView }).result.lanes[0]?.tasks[0]
  assert.equal(row?.note, 'First thought. Second line.')
  assert.equal(row?.mockup, true)
  assert.equal(row?.laneSince, added)

  advance(60_000)
  await fake.methods.operate('task.move', { ...ws, id: 't1', lane: 'ready' })
  await fake.methods.operate('task.note', { ...ws, id: 't1', text: 'x'.repeat(400) })
  row = ((await fake.methods.read('board.get', ws)) as { ok: true; result: BoardView }).result.lanes[1]?.tasks[0]
  assert.equal(row?.laneSince, now())
  assert.equal(row?.note?.length, 160)
  assert.ok(row?.note?.endsWith('…'))
})

test('the board names its project and the tasks that one of its chats is working on', async () => {
  const { fake, engine, owner, settled, chats } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.add(ROOT, { title: 'B' }, owner)
  await settled()
  const read = async () => ((await fake.methods.read('board.get', ws)) as { ok: true; result: BoardView }).result
  let view = await read()
  assert.equal(view.project, 'app')
  assert.deepEqual(view.working, ['t1'])
  const chat = chats()[0]
  assert.ok(chat)
  fake.services.conversations.setStatus({ workspaceId: chat.summary.workspaceId, agentId: chat.summary.agentId }, 'ready')
  view = await read()
  assert.deepEqual(view.working, [])
})

test('a chat that stops or resumes work without changing its task still tells the board', async () => {
  const { fake, engine, owner, settled, chats } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const chat = chats()[0]
  assert.ok(chat)
  const ref = { workspaceId: chat.summary.workspaceId, agentId: chat.summary.agentId }
  const working = async () => ((await fake.methods.read('board.get', ws)) as { ok: true; result: BoardView }).result.working
  assert.deepEqual(await working(), ['t1'])
  const pushes = () => fake.emitted.filter((event) => event.topic === 'board.changed').length

  const before = pushes()
  fake.services.conversations.setStatus(ref, 'ready')
  await settled()
  assert.equal(pushes(), before + 1, 'the chat finished its turn')
  assert.deepEqual(await working(), [])

  // A change that no card shows is not pushed.
  fake.services.conversations.setStatus(ref, 'stopped')
  await settled()
  assert.equal(pushes(), before + 1)

  fake.services.conversations.setStatus(ref, 'active')
  await settled()
  assert.equal(pushes(), before + 2, 'the chat resumed')
})

test('an add’s token reaches the task’s row, and lasts until the task next changes', async () => {
  const { fake } = await setup()
  const row = async () => ((await fake.methods.read('board.get', ws)) as { ok: true; result: BoardView }).result.lanes[0]?.tasks[0]
  assert.ok((await fake.methods.operate('task.add', { ...ws, title: 'A', token: 'k3x9-1' })).ok)
  assert.equal((await row())?.addToken, 'k3x9-1')
  await fake.methods.operate('task.note', { ...ws, id: 't1', text: 'Later.' })
  assert.equal((await row())?.addToken, undefined)
  const refused = await fake.methods.operate('task.add', { ...ws, title: 'B', token: 'not a token' })
  assert.equal(!refused.ok && refused.code, 'invalid_params')
})

test('a panel reading the board does not keep the other panels from hearing that a chat stopped', async () => {
  const { fake, engine, owner, settled, chats } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const chat = chats()[0]
  assert.ok(chat)
  const pushes = () => fake.emitted.filter((event) => event.topic === 'board.changed').length
  const before = pushes()
  fake.services.conversations.setStatus({ workspaceId: chat.summary.workspaceId, agentId: chat.summary.agentId }, 'ready')
  // One panel reads the board before the worker gets to the change.
  const read = (await fake.methods.read('board.get', ws)) as { ok: true; result: BoardView }
  assert.deepEqual(read.result.working, [])
  await settled()
  assert.equal(pushes(), before + 1)
})
