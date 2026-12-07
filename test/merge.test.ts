// A task moves to Done by itself when the app says its pull request merged.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { asChat, ROOT, setup } from './harness'

const PR = 'https://github.com/owner/repo/pull/42'

test('linking a pull request asks the app to watch it', async () => {
  const { engine, owner, fake, pullRequests } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await fake.tools.call('sprint_take', { id: 't1' }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  await fake.tools.call('sprint_link', { id: 't1', kind: 'pull_request', url: PR }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  assert.deepEqual(pullRequests.watched, [{ url: PR, workspaceId: 'ws-app' }])
  // A link that is not a pull request is not watched.
  await fake.tools.call('sprint_link', { id: 't1', kind: 'mockup', url: 'https://example.com/m' }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  assert.equal(pullRequests.watched.length, 1)
})

test('a merged pull request moves its task to Done and logs it', async () => {
  const { engine, owner, settled, pullRequests } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.take(ROOT, 't1', { verified: true, workspaceId: 'ws-app', agentId: 'agent-x' }, { ownChat: false })
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: PR }, owner)
  await engine.add(ROOT, { title: 'Unrelated', lane: 'ready' }, owner)

  pullRequests.merge(`${PR}/files`)
  await settled()

  const task = await engine.get(ROOT, 't1')
  assert.equal(task.lane, 'done')
  assert.equal(task.holder?.agentId, 'agent-x', 'Done keeps who did the work')
  assert.match(task.log.at(-1)?.text ?? '', /Its pull request merged/)
  assert.equal((await engine.get(ROOT, 't2')).lane, 'ready')
})

test('a merge reaches a task in review, and is ignored for a task already Done', async () => {
  const { engine, owner, settled, pullRequests } = await setup()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: PR }, owner)
  await engine.review(ROOT, 't1', 'Ship it?', owner)
  pullRequests.merge(PR)
  await settled()
  const done = await engine.get(ROOT, 't1')
  assert.equal(done.lane, 'done')
  assert.equal(done.review, undefined)
  const notes = done.log.length
  pullRequests.merge(PR)
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).log.length, notes)
})

test('a task the owner moved out of Done after its merge stays where the owner put it', async () => {
  const { engine, owner, settled, pullRequests } = await setup()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: PR }, owner)
  pullRequests.merge(PR)
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'done')

  await engine.move(ROOT, 't1', 'in_progress', 0, owner)
  // The app reports the same merge again, as it may after a restart.
  pullRequests.merge(PR)
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_progress')

  // Another pull request on the same task still moves it when it merges.
  const next = 'https://github.com/owner/repo/pull/43'
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: next }, owner)
  pullRequests.merge(next)
  await settled()
  const done = await engine.get(ROOT, 't1')
  assert.equal(done.lane, 'done')
  assert.deepEqual(done.merged, [PR, next])
})

test('the next task starts once the chat whose pull request merged stops working', async () => {
  const { engine, owner, settled, pullRequests, chats, fake } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: PR }, owner)
  // The chat is still working when the pull request merges; its place frees
  // only when it stops working, which the chats' watch then reports.
  const chat = chats()[0]?.summary
  assert.ok(chat)
  pullRequests.merge(PR)
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'done')
  assert.equal(chats().length, 1)
  fake.services.conversations.setStatus(chat, 'ready')
  await settled()
  assert.equal(chats().length, 2)
})
