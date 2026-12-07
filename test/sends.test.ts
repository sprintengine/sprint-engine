// BuildDog answers a message to a chat only when the chat's turn ends. The
// board's queue must never wait for that, and neither must the owner's call
// that sends a task back.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { RESET_MARGIN_MS } from '../extension/src/launcher'
import { asChat, ROOT, setup } from './harness'

const HOUR = 3_600_000
const PR = 'https://github.com/owner/repo/pull/42'

/** Fails when `work` takes longer than `ms`, which here means that it waits for a held send. */
async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} waited for a chat's turn to end`)), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** A board whose own chat holds t1, with every send to a chat held until the test releases it. */
async function held() {
  const board = await setup({ holdSends: true })
  await board.engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, board.owner)
  await board.settled()
  const record = board.chats()[0]
  assert.ok(record)
  const ref = { workspaceId: record.summary.workspaceId, agentId: record.summary.agentId }
  return { ...board, ref, queue: () => board.worker.launcher.settled() }
}

test('a message to carry on after a limit does not hold up the queue while the chat’s turn runs', async () => {
  const { engine, owner, fake, ref, queue, now, advance, worker, pullRequests, heldSends, releaseSends, settled } = await held()
  await engine.add(ROOT, { title: 'B', lane: 'in_progress', links: [{ kind: 'pull_request', url: PR }] }, owner)
  const resetsAt = now() + HOUR
  fake.services.usageLimits.limit('claude-code', resetsAt)
  fake.services.conversations.setStatus(ref, 'ready')
  fake.services.conversations.setUsageLimit(ref, { cli: 'claude-code', limit: 'session', resetsAt, hitAt: now(), resumeAt: null })
  await within(1000, queue(), 'recording the stop')
  advance(HOUR + RESET_MARGIN_MS)
  fake.services.conversations.setUsageLimit(ref, null)
  worker.launcher.tick()
  await within(1000, queue(), 'the check after the reset')
  assert.equal(heldSends(), 1)
  const pending = await engine.get(ROOT, 't1')
  assert.ok(pending.limitStop?.sending, 'the resume is marked as on its way before BuildDog answers')
  assert.equal(pending.limitStop?.outcome, undefined)

  // A merge is heard while the chat's turn still runs.
  pullRequests.merge(PR)
  await within(1000, queue(), 'the merge')
  assert.equal((await engine.get(ROOT, 't2')).lane, 'done')

  releaseSends()
  await settled()
  const resumed = await engine.get(ROOT, 't1')
  assert.equal(resumed.limitStop?.outcome, 'resumed')
  assert.equal(resumed.limitStop?.sending, undefined)
  assert.equal(fake.services.conversations.get(ref)?.sent.length, 1)
})

test('telling a chat that a task was taken away does not hold up the queue', async () => {
  const { engine, owner, fake, ref, queue, heldSends, releaseSends, settled } = await held()
  // The same chat records a second task that it is doing.
  const added = await fake.tools.call('sprint_add', { title: 'Second', lane: 'in_progress' }, asChat(ref))
  assert.notEqual(added.isError, true)
  await engine.move(ROOT, 't2', 'triage', 0, owner)
  await within(1000, queue(), 'the stop of the task taken away')
  assert.equal(heldSends(), 1)
  assert.equal((await engine.get(ROOT, 't2')).stopping, undefined)
  releaseSends()
  await settled()
})

test('sending a task back answers the owner without waiting for the chat’s turn to end', async () => {
  const { fake, ref, heldSends, releaseSends, settled } = await held()
  const asked = await fake.tools.call('sprint_review', { id: 't1', request: 'Which colour?' }, asChat(ref))
  assert.notEqual(asked.isError, true)
  const answer = await within(1000, fake.methods.operate('task.send-back', { workspaceId: 'ws-app', id: 't1', note: 'Blue.' }), 'the send back')
  assert.ok(answer.ok, JSON.stringify(answer))
  assert.equal((answer.result as { delivered: boolean }).delivered, true)
  assert.equal(heldSends(), 1)
  releaseSends()
  await settled()
})

test('a send back that the chat refuses at once still says so', async () => {
  const board = await setup({
    services: {
      'conversation.module-service': (registry) => ({
        ...registry,
        send: async () => ({ ok: false, code: 'runtime_refused', message: 'The chat refused the turn.' }),
      }),
    },
  })
  await board.engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, board.owner)
  await board.settled()
  const record = board.chats()[0]
  assert.ok(record)
  const ref = { workspaceId: record.summary.workspaceId, agentId: record.summary.agentId }
  await board.fake.tools.call('sprint_review', { id: 't1', request: 'Which colour?' }, asChat(ref))
  const answer = await board.fake.methods.operate('task.send-back', { workspaceId: 'ws-app', id: 't1', note: 'Blue.' })
  assert.ok(answer.ok, JSON.stringify(answer))
  const result = answer.result as { delivered: boolean; reason?: string }
  assert.equal(result.delivered, false)
  assert.match(result.reason ?? '', /The chat refused the turn/)
  await board.settled()
})
