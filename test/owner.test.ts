// The owner's operations, which the board's panel runs for its actions.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { OwnerOperation } from '../extension/src/owner'
import { ROOT, setup } from './harness'

type Board = Awaited<ReturnType<typeof setup>>

/** Runs an owner's operation in the test's project, as the panel does for a viewer of it. */
const runner = (board: Board) => (name: OwnerOperation, params: Record<string, unknown>) => board.worker.owner.run(name, params, { project: ROOT })

test('moving, editing, archiving and noting a task', async () => {
  const board = await setup()
  const { engine } = board
  const run = runner(board)
  for (const title of ['A', 'B']) await run('task.add', { title })
  assert.ok((await run('task.move', { id: 't2', lane: 'triage', index: 0 })).ok)
  assert.deepEqual((await engine.list()).map((row) => row.title), ['B', 'A'])
  assert.ok((await run('task.edit', { id: 't1', title: 'A, renamed', body: 'More words.', feature: 'Billing' })).ok)
  const task = await engine.get('t1')
  assert.equal(task.title, 'A, renamed')
  assert.equal(task.body, 'More words.')
  assert.ok(task.featureId)
  assert.ok((await run('task.edit', { id: 't1', feature: null })).ok)
  assert.equal((await engine.get('t1')).featureId, undefined)
  assert.ok((await run('task.note', { id: 't1', text: 'Keep it short.' })).ok)
  assert.ok((await run('task.archive', { id: 't1', archived: true })).ok)
  assert.equal((await engine.list()).length, 1)
})

test('refusals come back as answers with a code and a sentence', async () => {
  const board = await setup()
  const run = runner(board)
  await run('task.add', { title: 'A' })
  const missing = await run('task.detail', { id: 't9' })
  assert.equal(!missing.ok && missing.code, 'not_found')
  const invalid = await run('task.move', { id: 't1', lane: 'doing' })
  assert.equal(!invalid.ok && invalid.code, 'invalid')
  const extra = await run('task.add', { title: 'A', colour: 'red' })
  assert.equal(!extra.ok && extra.code, 'invalid')
  // The panel adds to Triage by a title, so a lane or an agent is not taken.
  for (const field of [{ lane: 'ready' }, { cli: 'codex' }, { model: 'opus' }, { body: 'Words.' }]) {
    const refused = await run('task.add', { title: 'A', ...field })
    assert.equal(!refused.ok && refused.code, 'invalid')
  }
  const nowhere = await board.worker.owner.run('task.add', { title: 'A' })
  assert.match(!nowhere.ok ? nowhere.message : '', /Choose a project on the board first/)
})

test('the owner’s move out of Done is never refused', async () => {
  const board = await setup()
  const { engine } = board
  const run = runner(board)
  await run('task.add', { title: 'A' })
  await run('task.move', { id: 't1', lane: 'done' })
  for (const lane of ['ready', 'done', 'triage', 'done', 'in_review'] as const) {
    const moved = await run('task.move', { id: 't1', lane })
    assert.ok(moved.ok, `to ${lane}`)
  }
  assert.equal((await engine.get('t1')).lane, 'in_review')
})

test('a start time can be set and cleared without a CLI, and makes no scheduled agent', async () => {
  const board = await setup()
  const { fake, engine } = board
  const run = runner(board)
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  const at = Date.UTC(2026, 11, 8, 6, 30)
  assert.ok((await run('task.set-start', { id: 't1', start: { kind: 'at', at } })).ok)
  assert.deepEqual((await engine.get('t1')).start, { kind: 'at', at })
  assert.equal(fake.services.scheduledAgents.all().length, 0)
  assert.ok((await run('task.set-start', { id: 't1', start: null })).ok)
  assert.equal((await engine.get('t1')).start, undefined)
  const bad = await run('task.set-start', { id: 't1', start: { kind: 'soon' } })
  assert.equal(!bad.ok && bad.code, 'invalid')
})

test('the owner can delete a task for good, archived or not, and an archived one leaves the archive', async () => {
  const board = await setup()
  const { fake, engine } = board
  const run = runner(board)
  await run('task.add', { title: 'A' })
  await run('task.add', { title: 'B' })
  await run('task.add', { title: 'C' })
  await run('task.archive', { id: 't1', archived: true })
  assert.ok((await run('task.delete', { id: 't1' })).ok)
  assert.equal(fake.services.storage.peek('task.t1'), undefined)
  assert.equal((fake.services.storage.peek('archived') as { rows: unknown[] }).rows.length, 0)
  // A task that is not archived is archived first, then deleted.
  assert.ok((await run('task.delete', { id: 't2' })).ok)
  assert.equal(fake.services.storage.peek('task.t2'), undefined)
  assert.deepEqual((await engine.list({ includeArchived: true })).map((row) => row.id), ['t3'])
})

test('deleting a task that one of the board’s chats works on stops that chat before the record goes', async () => {
  const board = await setup()
  const { fake, engine, owner, settled, chats } = board
  const run = runner(board)
  await engine.setSettings({ pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  assert.ok((await run('task.delete', { id: 't1' })).ok)
  assert.equal(chats()[0]?.stopped, true)
  assert.equal(fake.services.storage.peek('task.t1'), undefined)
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
  const board = await setup({ services: slow.services })
  const { fake, engine, owner, settled, chats } = board
  const run = runner(board)
  await engine.setSettings({ pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await slow.started
  const deleting = run('task.delete', { id: 't1' })
  // The delete archives the task first, so the chat finds it archived when it is ready.
  await new Promise((resolve) => setTimeout(resolve, 10))
  slow.gate()
  assert.ok((await deleting).ok)
  // The chat was stopped before the delete answered.
  assert.equal(chats().length, 1)
  assert.equal(chats()[0]?.stopped, true)
  assert.equal(fake.services.storage.peek('task.t1'), undefined)
  await settled()
})

test('a chat that is ready only after its task was deleted is stopped', async () => {
  const slow = slowCreates()
  const board = await setup({ services: slow.services })
  const { engine, owner, settled, chats } = board
  await engine.setSettings({ pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await slow.started
  await engine.archive('t1', true, owner)
  await engine.deleteArchived('t1')
  slow.gate()
  await settled()
  assert.equal(chats().length, 1)
  assert.equal(chats()[0]?.stopped, true)
})

test('an archived task whose chat the board is still stopping is not deleted yet', async () => {
  const board = await setup()
  const { engine, owner, settled, worker } = board
  await engine.setSettings({ pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  worker.launcher.stop()
  await engine.archive('t1', true, owner)
  assert.equal((await engine.get('t1')).stopping?.length, 1)
  await assert.rejects(engine.deleteArchived('t1'), /still stopping the chat/)
  assert.equal((await engine.get('t1')).archived, true)
})

test('a start is refused while no CLI can be found for the task', async () => {
  const board = await setup({ boardCli: null })
  const run = runner(board)
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  for (const start of [{ kind: 'at', at: Date.UTC(2026, 11, 8, 6, 30) }, { kind: 'reset' }]) {
    const answer = await run('task.set-start', { id: 't1', start })
    assert.equal(!answer.ok && answer.code, 'invalid')
    assert.match(!answer.ok ? answer.message : '', /Choose a CLI for this task, or a default CLI for the board/)
  }
  await run('task.set-agent', { id: 't1', cli: 'codex', model: null })
  assert.ok((await run('task.set-start', { id: 't1', start: { kind: 'at', at: Date.UTC(2026, 11, 8, 6, 30) } })).ok)
})

test('turning pick-up on starts the tasks already in Ready', async () => {
  const board = await setup()
  const { settled, chats } = board
  const run = runner(board)
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await settled()
  assert.equal(chats().length, 0)
  const answer = await run('settings.set', { pickUpReady: true, maxAgents: 2 })
  assert.ok(answer.ok)
  await settled()
  assert.equal(chats().length, 1)
  const bad = await run('settings.set', { maxAgents: 99 })
  assert.equal(!bad.ok && bad.code, 'invalid')
})

test('send back answers whether the note reached the chat', async () => {
  const board = await setup()
  const { fake, settled, chats } = board
  const run = runner(board)
  await run('settings.set', { pickUpReady: true })
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, { kind: 'owner' })
  await settled()
  const chat = chats()[0]?.summary
  assert.ok(chat)
  await fake.tools.call('sprint_review', { id: 't1', request: 'Which?' }, { kind: 'studio-agent', ...chat, verified: true })
  const answer = await run('task.send-back', { id: 't1', note: 'The first.' })
  assert.ok(answer.ok)
  assert.equal((answer.result as { delivered: boolean }).delivered, true)
})

test('a feature is added to the project, and a second one of the same name is refused', async () => {
  const board = await setup()
  const run = runner(board)
  const added = await run('feature.add', { name: 'Search', body: 'Find things.' })
  assert.ok(added.ok)
  assert.deepEqual((await board.engine.features(ROOT)).map((feature) => feature.name), ['Search'])
  const clash = await run('feature.add', { name: 'search' })
  assert.equal(!clash.ok && clash.code, 'conflict')
})
