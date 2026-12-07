// What the board does by itself: it starts chats for Ready tasks, keeps to the
// number of agents at once, waits for start times, and sends the owner's notes
// back to chats.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { getConversationService } from '@builddog/extension-sdk'

import { fakeLimits } from './doubles'
import { asChat, ROOT, reopen, setup, textOf } from './harness'

test('with pick-up off, a Ready task waits for an agent to take it', async () => {
  const { engine, owner, settled, chats } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).lane, 'ready')
})

test('with pick-up on, a task entering Ready starts a chat in a worktree that takes it', async () => {
  const { engine, owner, settled, chats, fake } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'codex', model: 'gpt-6' })
  await engine.add(ROOT, { title: 'Fix the login form' }, owner)
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()

  assert.equal(chats().length, 1)
  const chat = chats()[0]
  assert.ok(chat)
  assert.equal(chat.input.cli, 'codex')
  assert.equal(chat.input.model, 'gpt-6')
  assert.deepEqual(chat.input.worktree, { name: 'sprint-t1' })
  assert.equal(chat.input.name, 't1 Fix the login form')
  assert.match(chat.input.prompt ?? '', /call the sprint_take tool with id "t1"/)

  const task = await engine.get(ROOT, 't1')
  assert.equal(task.lane, 'in_progress')
  assert.equal(task.holder?.agentId, chat.summary.agentId)
  assert.equal(task.holder?.ownChat, true)

  // The chat's agent does as it is told, and is told it already holds the task.
  const ref = { workspaceId: chat.summary.workspaceId, agentId: chat.summary.agentId }
  const taken = await fake.tools.call('sprint_take', { id: 't1' }, asChat(ref, 'codex'))
  assert.match(textOf(taken), /This chat already holds t1/)
  assert.deepEqual(fake.undeclared, [])
})

test('a task’s own CLI and model win over the board’s', async () => {
  const { engine, owner, settled, chats } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'codex' })
  await engine.add(ROOT, { title: 'A', cli: 'claude-code', model: 'opus' }, owner)
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()
  assert.equal(chats()[0]?.input.cli, 'claude-code')
  assert.equal(chats()[0]?.input.model, 'opus')
})

test('no more chats run at once than the board allows, and the rest start as holders finish', async () => {
  const { engine, owner, settled, chats, fake } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 2 })
  for (const title of ['A', 'B', 'C', 'D']) await engine.add(ROOT, { title, lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 2)
  assert.deepEqual((await engine.list(ROOT, { lane: 'ready' })).map((row) => row.title), ['C', 'D'])

  // One chat finishes its turn: its place is free, and the next Ready task starts.
  const first = chats()[0]?.summary
  assert.ok(first)
  fake.services.conversations.emitEvent(first, { type: 'turn_started' })
  fake.services.conversations.emitEvent(first, { type: 'turn_completed', payload: { text: 'Done.' } })
  await settled()
  assert.equal(chats().length, 3)
  assert.deepEqual((await engine.list(ROOT, { lane: 'ready' })).map((row) => row.title), ['D'])
})

test('raising the number of agents starts the tasks that were waiting', async () => {
  const { engine, owner, settled, chats, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title, lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  await engine.setSettings(ROOT, { maxAgents: 3 })
  worker.launcher.pump(ROOT)
  await settled()
  assert.equal(chats().length, 3)
})

test('moving a running task back to Ready stops its chat before the next one starts', async () => {
  const { engine, owner, settled, chats, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const first = chats()[0]
  assert.ok(first)
  assert.equal(first.summary.status, 'starting')

  // Moving it back to Ready is also how a task is tried again.
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()
  assert.equal(first.stopped, true, 'the first chat is stopped')
  assert.equal(chats().length, 2)
  assert.equal((await worker.launcher.activity(ROOT)).running, 1)
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.holder?.agentId, chats()[1]?.summary.agentId)
  assert.equal(task.stopping, undefined)
})

test('a chat that is idle between turns is stopped too when its task is taken away', async () => {
  const { engine, owner, settled, chats, fake } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const first = chats()[0]
  assert.ok(first)
  fake.services.conversations.emitEvent(first.summary, { type: 'turn_started' })
  fake.services.conversations.emitEvent(first.summary, { type: 'turn_completed', payload: { text: 'Paused.' } })
  assert.equal(first.summary.status, 'ready')
  await engine.move(ROOT, 't1', 'triage', 0, owner)
  await settled()
  assert.equal(first.stopped, true)
  assert.equal((await engine.get(ROOT, 't1')).stopping, undefined)
})

test('a chat that holds another task is told that one task was taken away, and is not stopped', async () => {
  const { engine, owner, settled, chats, fake } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const first = chats()[0]
  assert.ok(first)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  const taken = await fake.tools.call('sprint_take', { id: 't2' }, asChat(first.summary))
  assert.equal(taken.isError, undefined, textOf(taken))

  await engine.move(ROOT, 't1', 'triage', 0, owner)
  await settled()
  assert.equal(first.stopped, false)
  assert.match(first.sent.at(-1) ?? '', /The owner took task t1 away from this chat/)
  assert.equal((await engine.get(ROOT, 't1')).stopping, undefined)
  assert.equal((await engine.get(ROOT, 't2')).holder?.agentId, first.summary.agentId)
})

test('archiving a running task stops its chat, and frees its place only then', async () => {
  const { engine, owner, settled, chats, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  await engine.archive(ROOT, 't1', true, owner)
  await settled()
  assert.equal(chats()[0]?.stopped, true)
  assert.equal(chats().length, 2)
  assert.equal((await engine.get(ROOT, 't2')).lane, 'in_progress')
  assert.equal((await worker.launcher.activity(ROOT)).running, 1)
})

test('a chat that cannot be started is said on the task, and not tried again until the task moves', async () => {
  const { engine, owner, settled, chats, fake, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  fake.services.conversations.failNextCreate('no_cli_selected', 'No agent CLI is chosen.')
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.lane, 'ready')
  assert.match(task.log.at(-1)?.text ?? '', /could not be started: No agent CLI is chosen\./)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)

  await engine.move(ROOT, 't1', 'triage', 0, owner)
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()
  assert.equal(chats().length, 1)
})

test('a task with a start time waits for it, then starts at the next check, even with pick-up off', async () => {
  const { engine, owner, settled, chats, fake, now, advance, worker } = await setup()
  await engine.add(ROOT, { title: 'Nightly clean-up', lane: 'triage' }, owner)
  const at = now() + 3 * 3_600_000
  await engine.setStart(ROOT, 't1', { kind: 'at', at })
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()
  assert.equal(chats().length, 0, 'nothing starts before the time')
  assert.equal(fake.services.scheduledAgents.all().length, 0, 'no scheduled agent is made')

  // An agent asking for the next task does not get it early either.
  const next = await fake.tools.call('sprint_take', {}, asChat({ workspaceId: 'ws-app', agentId: 'other' }))
  assert.equal(next.structuredContent?.task, null)

  advance(3 * 3_600_000 - 1)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)

  // The time passes, perhaps while the app was closed: the next check, which
  // also runs when the worker starts with the app, starts it.
  advance(1)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1)
  const held = await engine.get(ROOT, 't1')
  assert.equal(held.lane, 'in_progress')
  assert.equal(held.holder?.ownChat, true)
  assert.equal(held.start, undefined)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1, 'it starts once')
})

test('a task whose time has come waits for a free place like any other', async () => {
  const { engine, owner, settled, chats, fake, now, advance, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'Busy', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  await engine.add(ROOT, { title: 'Timed' }, owner)
  await engine.setStart(ROOT, 't2', { kind: 'at', at: now() + 60_000 })
  await engine.move(ROOT, 't2', 'ready', 0, owner)
  advance(61_000)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1, 'the one place is taken')
  assert.equal((await engine.get(ROOT, 't2')).lane, 'ready')

  const first = chats()[0]?.summary
  assert.ok(first)
  fake.services.conversations.emitEvent(first, { type: 'turn_started' })
  fake.services.conversations.emitEvent(first, { type: 'turn_completed', payload: { text: 'Done.' } })
  await settled()
  assert.equal(chats().length, 2)
  assert.equal((await engine.get(ROOT, 't2')).lane, 'in_progress')
})

test('a task whose time has come waits for its CLI’s plan limit to reset', async () => {
  const { engine, owner, settled, chats, limits, now, advance, worker } = await setup()
  await engine.setSettings(ROOT, { cli: 'codex' })
  limits.set('codex', { limited: true, resetsAt: now() + 7_200_000 })
  await engine.add(ROOT, { title: 'Timed', lane: 'ready' }, owner)
  await engine.setStart(ROOT, 't1', { kind: 'at', at: now() + 60_000 })
  advance(61_000)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitWait?.until, now() - 61_000 + 7_200_000)
})

test('a start time that passed while the app was closed starts when the app opens, once', async () => {
  const first = await setup()
  await first.engine.add(ROOT, { title: 'Overnight', lane: 'ready' }, first.owner)
  await first.engine.setStart(ROOT, 't1', { kind: 'at', at: first.now() + 8 * 3_600_000 })
  // The app was closed overnight. Its storage is what the board left.
  const next = await reopen(first, 9 * 3_600_000)
  await next.settled()
  assert.equal(next.chats().length, 1)
  assert.equal((await next.engine.get(ROOT, 't1')).lane, 'in_progress')
  next.worker.launcher.tick()
  await next.settled()
  assert.equal(next.chats().length, 1)
})

test('a launch that a restart cut short is finished with its own command id, and starts no second chat', async () => {
  const first = await setup()
  await first.engine.add(ROOT, { title: 'A', lane: 'ready' }, first.owner)
  await first.engine.setStart(ROOT, 't1', { kind: 'at', at: first.now() + 1000 })
  first.advance(1000)
  // The board reserved the task and asked for its chat, then the app quit
  // before it could record the chat as the holder.
  assert.ok(await first.engine.markLaunching(ROOT, 't1', 'cmd-1'))
  const next = await reopen(first, 3_600_000, {
    before: async (fake) => {
      const created = await getConversationService(fake.host).create({ workspaceId: 'ws-app', prompt: 'Take t1.', commandId: 'cmd-1', worktree: { name: 'sprint-t1' } })
      assert.ok(created.ok)
    },
  })
  await next.settled()
  assert.equal(next.chats().length, 1, 'the chat of the first attempt, and no other')
  const task = await next.engine.get(ROOT, 't1')
  assert.equal(task.lane, 'in_progress')
  assert.equal(task.holder?.agentId, next.chats()[0]?.summary.agentId)
  assert.equal(task.launch, undefined)
})

test('a stored reservation that is no longer eligible is dropped instead of replayed', async () => {
  const first = await setup()
  await first.engine.add(ROOT, { title: 'A', lane: 'ready' }, first.owner)
  await first.engine.add(ROOT, { title: 'B', lane: 'ready' }, first.owner)
  for (const id of ['t1', 't2']) await first.engine.setStart(ROOT, id, { kind: 'at', at: first.now() + 1000 })
  first.advance(1000)
  assert.ok(await first.engine.markLaunching(ROOT, 't1', 'cmd-1'))
  assert.ok(await first.engine.markLaunching(ROOT, 't2', 'cmd-2'))
  // The app quit there. Before it opened again, the owner postponed t1, and
  // t2's CLI met its limit.
  first.worker.launcher.stop()
  await first.engine.setStart(ROOT, 't1', { kind: 'at', at: first.now() + 10 * 3_600_000 })
  await first.engine.setAgent(ROOT, 't2', 'codex', null)
  const limits = fakeLimits()
  limits.set('codex', { limited: true, resetsAt: first.now() + 3_600_000 })
  const next = await reopen(first, 60_000, { limits })
  await next.settled()
  assert.equal(next.chats().length, 0)
  const postponed = await next.engine.get(ROOT, 't1')
  assert.equal(postponed.launch, undefined)
  assert.equal(postponed.start?.kind, 'at')
  const limited = await next.engine.get(ROOT, 't2')
  assert.equal(limited.launch, undefined)
  assert.equal(limited.limitWait?.cli, 'codex')
})

test('a task that names no CLI, on a board with no default, is not started and says why', async () => {
  const { engine, owner, settled, chats, now, advance, worker } = await setup({ boardCli: null })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.setStart(ROOT, 't1', { kind: 'at', at: now() + 60_000 })
  advance(61_000)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)
  const task = await engine.get(ROOT, 't1')
  assert.match(task.log.at(-1)?.text ?? '', /Neither the task nor the board names a CLI/)

  // A CLI of its own, and a move out of Ready and back, start it.
  await engine.setAgent(ROOT, 't1', 'codex', null)
  await engine.move(ROOT, 't1', 'triage', 0, owner)
  await engine.setStart(ROOT, 't1', { kind: 'at', at: now() })
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()
  assert.equal(chats()[0]?.input.cli, 'codex')
})

test('on a BuildDog that cannot start a chat in a worktree, the board starts none and says why', async () => {
  const capabilities = ['conversations', 'conversation-controls', 'conversation-streams', 'storage', 'mcp-tools', 'mcp-verified-identity', 'workspace-git-info', 'events']
  const { engine, owner, settled, chats } = await setup({ capabilities })
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 0)
  assert.match((await engine.get(ROOT, 't1')).log.at(-1)?.text ?? '', /too old to start a chat in a worktree/)
})

test('a launch refused for want of a CLI is tried again once a CLI is chosen', async () => {
  const { engine, owner, settled, chats, now, advance, worker } = await setup({ boardCli: null })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  for (const id of ['t1', 't2']) await engine.setStart(ROOT, id, { kind: 'at', at: now() + 60_000 })
  advance(61_000)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)
  assert.ok((await engine.get(ROOT, 't1')).launch?.failed)

  // The task's own CLI clears its refusal at once.
  await engine.setAgent(ROOT, 't1', 'codex', null)
  await settled()
  assert.equal(chats().length, 1)
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_progress')

  // The board's CLI clears the refusals of every task.
  await engine.setSettings(ROOT, { cli: 'claude-code' })
  worker.launcher.pump(ROOT)
  await settled()
  assert.equal(chats().length, 2)
})

test('a launch refused on an old BuildDog is tried again when the app starts after an update', async () => {
  const capabilities = ['conversations', 'conversation-controls', 'conversation-streams', 'storage', 'mcp-tools', 'mcp-verified-identity', 'workspace-git-info', 'events']
  const first = await setup({ capabilities })
  await first.engine.setSettings(ROOT, { pickUpReady: true })
  await first.engine.add(ROOT, { title: 'A', lane: 'ready' }, first.owner)
  await first.settled()
  assert.ok((await first.engine.get(ROOT, 't1')).launch?.failed)
  const next = await reopen(first, 60_000)
  await next.settled()
  assert.equal(next.chats().length, 1)
  assert.equal((await next.engine.get(ROOT, 't1')).lane, 'in_progress')
})

test('pick-up cannot be turned on without a default CLI', async () => {
  const { engine } = await setup({ boardCli: null })
  await assert.rejects(engine.setSettings(ROOT, { pickUpReady: true }), /Choose a default CLI for the board/)
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await assert.rejects(engine.setSettings(ROOT, { cli: null }), /Choose a default CLI for the board/)
})

test('sending back sends the owner’s note to the chat the board started', async () => {
  const { engine, owner, settled, chats, fake, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  const chat = chats()[0]?.summary
  assert.ok(chat)
  await fake.tools.call('sprint_review', { id: 't1', request: 'Which layout?' }, asChat(chat))
  const result = await worker.launcher.sendBack(ROOT, 't1', 'The second one, with the shorter heading.')
  assert.equal(result.delivered, true)
  assert.equal(result.task.lane, 'in_progress')
  const sent = fake.services.conversations.get(chat)?.sent ?? []
  assert.equal(sent.length, 1)
  assert.match(sent[0] ?? '', /The second one, with the shorter heading\./)
  assert.match(sent[0] ?? '', /sent task t1 back to you/)
})

test('sending back to a chat the board did not start logs the note for the agent to read', async () => {
  const { engine, owner, fake, worker } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  // The person's own chat took it: the extension cannot send it messages.
  fake.services.conversations.addForeign({ workspaceId: 'ws-app', agentId: 'person-chat' })
  await fake.tools.call('sprint_take', { id: 't1' }, asChat({ workspaceId: 'ws-app', agentId: 'person-chat' }))
  await fake.tools.call('sprint_review', { id: 't1', request: 'Ship it?' }, asChat({ workspaceId: 'ws-app', agentId: 'person-chat' }))
  const result = await worker.launcher.sendBack(ROOT, 't1', 'Not yet: add a test first.')
  assert.equal(result.delivered, false)
  assert.match(result.reason ?? '', /reads it the next time it calls sprint_get/)
  const got = await fake.tools.call('sprint_get', { id: 't1' }, asChat({ workspaceId: 'ws-app', agentId: 'person-chat' }))
  assert.match(textOf(got), /the owner: Not yet: add a test first\./)
})

test('every change tells open surfaces to read the board again', async () => {
  const { engine, owner, fake } = await setup()
  await engine.add(ROOT, { title: 'A' }, owner)
  assert.ok(fake.emitted.some((event) => event.topic === 'board.changed'))
})
