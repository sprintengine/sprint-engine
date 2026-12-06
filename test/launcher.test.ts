// What the board does by itself: it starts chats for Ready tasks, keeps to the
// number of agents at once, waits for start times through one-time scheduled
// agents, and sends the owner's notes back to chats.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { McpConnectionMetadata, McpToolResult } from '@builddog/extension-sdk'
import { createFakeMainHost } from '@builddog/extension-sdk/testing'

import { createWorker } from '../extension/src/main'
import { unknownLimits } from '../extension/src/sources'
import { fakePullRequests } from './doubles'
import { manifest } from './manifest'

const ROOT = '/Users/dev/projects/app'

async function setup() {
  let clock = Date.UTC(2026, 11, 7, 9, 0)
  const fake = createFakeMainHost({
    manifest,
    workspaces: [{ id: 'ws-app', name: 'App', folderPath: ROOT, mode: 'standard' }],
    now: () => clock,
  })
  // A chat in a worktree needs a git repository.
  fake.services.workspaces.setGitInfo('ws-app', { branch: 'main', remotes: [] })
  const pullRequests = fakePullRequests()
  const worker = createWorker(fake.host, {
    now: () => clock,
    ticking: false,
    timezone: 'UTC',
    sources: { pullRequests, limits: unknownLimits() },
    // The fake puts a chat's worktree at `<project>-worktrees/<name>`.
    projectOf: (folder) => folder.replace(/-worktrees\/[^/]+$/, ''),
  })
  // The board's surface was opened once, which registers the board.
  await worker.boards.rootFor('ws-app')
  await worker.engine.rememberHome(ROOT, 'ws-app', true)
  const settled = () => worker.launcher.settled()
  const owner = { kind: 'owner' } as const
  return {
    fake,
    worker,
    engine: worker.engine,
    owner,
    settled,
    pullRequests,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
    chats: () => fake.services.conversations.all(),
  }
}

const textOf = (result: McpToolResult): string =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')

const asChat = (ref: { workspaceId: string; agentId: string }, cliId = 'claude-code'): McpConnectionMetadata => ({
  kind: 'studio-agent',
  verified: true,
  cliId,
  ...ref,
})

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

test('a task with a start time waits for its one-time scheduled agent', async () => {
  const { engine, owner, settled, chats, fake, now } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await engine.add(ROOT, { title: 'Nightly clean-up', lane: 'triage' }, owner)
  const at = now() + 3 * 3_600_000
  await engine.setStart(ROOT, 't1', { kind: 'at', at })
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()

  assert.equal(chats().length, 0, 'nothing starts before the time')
  const [schedule] = fake.services.scheduledAgents.all()
  assert.ok(schedule)
  assert.equal(schedule.schedule.once, at)
  assert.equal(schedule.schedule.cron, '0 12 7 12 *')
  assert.equal(schedule.folderPath, ROOT)
  assert.equal(schedule.cli, 'claude-code')
  assert.deepEqual(schedule.worktree, { name: 'sprint-t1' })
  assert.match(schedule.prompt, /sprint_take tool with id "t1"/)
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.start?.kind === 'at' && task.start.scheduleId, schedule.id)

  // The time comes (the app may have been closed in between): the schedule
  // starts a chat of the extension's own, which takes the task.
  const run = fake.services.scheduledAgents.fire(schedule.id)
  assert.ok(run.ok && run.agentId)
  const result = await fake.tools.call('sprint_take', { id: 't1' }, asChat({ workspaceId: run.workspaceId, agentId: run.agentId as string }))
  assert.match(textOf(result), /This chat now holds t1/)
  await settled()
  const held = await engine.get(ROOT, 't1')
  assert.equal(held.holder?.ownChat, true, 'a scheduled run’s chat is the extension’s own')
  assert.equal(held.start, undefined)
  assert.equal(chats().length, 1, 'the board did not start a second chat for it')
})

test('changing a start time replaces its schedule, and leaving Ready removes it', async () => {
  const { engine, owner, settled, fake, now } = await setup()
  await engine.setSettings(ROOT, { cli: 'claude-code' })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.setStart(ROOT, 't1', { kind: 'at', at: now() + 3_600_000 })
  await settled()
  const first = fake.services.scheduledAgents.all()[0]?.id
  assert.ok(first)
  await engine.setStart(ROOT, 't1', { kind: 'at', at: now() + 7_200_000 })
  await settled()
  const all = fake.services.scheduledAgents.all()
  assert.equal(all.length, 1)
  assert.notEqual(all[0]?.id, first)
  assert.equal(all[0]?.schedule.once, now() + 7_200_000)

  await engine.move(ROOT, 't1', 'triage', 0, owner)
  await settled()
  assert.equal(fake.services.scheduledAgents.all().length, 0)
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.start?.kind === 'at' && task.start.scheduleId, undefined)
})

test('a start time with no CLI chosen is said on the task, and the task starts once its time has come', async () => {
  const { engine, owner, settled, fake, chats, now, advance, worker } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.setStart(ROOT, 't1', { kind: 'at', at: now() + 60_000 })
  await settled()
  assert.equal(fake.services.scheduledAgents.all().length, 0)
  assert.match((await engine.get(ROOT, 't1')).log.at(-1)?.text ?? '', /no CLI is chosen/)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)
  advance(61_000)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1, 'a start time holds even with pick-up off')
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
