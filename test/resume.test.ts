// The board resumes its own chats after a plan limit that stopped them
// resets, because BuildDog's own resume is off unless the owner turns it on.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ModuleConversationRef, ModuleConversationUsageLimit } from '@builddog/extension-sdk'

import { supportingLine } from '../extension/src/cards'
import { RESET_MARGIN_MS } from '../extension/src/launcher'
import { asChat, ROOT, reopen, setup } from './harness'

const HOUR = 3_600_000
const CONTINUE = /The plan limit that stopped this chat has reset\. Carry on with task t1/

/** A board whose chat works on t1, and the levers of a limit that stops that chat. */
async function working(options: Parameters<typeof setup>[0] = {}) {
  const board = await setup(options)
  await board.engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await board.engine.add(ROOT, { title: 'A', lane: 'ready' }, board.owner)
  await board.settled()
  const record = board.chats()[0]
  assert.ok(record)
  const ref: ModuleConversationRef = { workspaceId: record.summary.workspaceId, agentId: record.summary.agentId }
  assert.equal((await board.engine.get(ROOT, 't1')).lane, 'in_progress')
  const conversations = board.fake.services.conversations
  const resetsAt = board.now() + HOUR
  const hitAt = board.now()
  /** The limit stops the chat's turn: the plan is limited, and the chat's summary says so. */
  const stop = async (notice: Partial<ModuleConversationUsageLimit> = {}) => {
    board.fake.services.usageLimits.limit('claude-code', resetsAt)
    conversations.setStatus(ref, 'ready')
    conversations.setUsageLimit(ref, { cli: 'claude-code', limit: 'session', resetsAt, hitAt, resumeAt: null, ...notice })
    await board.settled()
  }
  /** The clock passes the reset; the plan is no longer limited, and the notice lapses. */
  const reset = async (after = RESET_MARGIN_MS) => {
    board.advance(HOUR + after)
    conversations.setUsageLimit(ref, null)
    board.worker.launcher.tick()
    await board.settled()
  }
  const sent = () => conversations.get(ref)?.sent ?? []
  return { ...board, ref, conversations, stop, reset, sent, resetsAt, hitAt }
}

test('a chat that a limit stopped is told once to carry on after the reset, and the task’s log says so', async () => {
  const { engine, stop, reset, sent, worker, settled, advance } = await working()
  await stop()
  const waiting = await engine.get(ROOT, 't1')
  assert.equal(waiting.limitStop?.outcome, undefined)
  assert.equal(waiting.limitStop?.cli, 'claude-code')

  // Not before the margin after the reset.
  await reset(30_000)
  assert.equal(sent().length, 0)

  advance(RESET_MARGIN_MS)
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 1)
  assert.match(sent()[0] ?? '', CONTINUE)
  const resumed = await engine.get(ROOT, 't1')
  assert.equal(resumed.lane, 'in_progress')
  assert.equal(resumed.limitStop?.outcome, 'resumed')
  assert.match(resumed.log.at(-1)?.text ?? '', /The limit has reset, so the board told the chat to carry on/)

  // Once for each stop, however many checks follow.
  worker.launcher.tick()
  worker.launcher.chatsChanged()
  await settled()
  assert.equal(sent().length, 1)
})

test('a later stop of the same chat is resumed again after its own reset', async () => {
  const { engine, stop, reset, sent, fake, ref, conversations, now, advance, worker, settled } = await working()
  await stop()
  await reset()
  assert.equal(sent().length, 1)
  // The chat works for a while after the resume, then meets the limit again.
  advance(30 * 60_000)
  const second = now() + HOUR
  fake.services.usageLimits.limit('claude-code', second)
  conversations.setUsageLimit(ref, { cli: 'claude-code', limit: 'session', resetsAt: second, hitAt: now(), resumeAt: null })
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).limitStop?.outcome, undefined)
  advance(HOUR + RESET_MARGIN_MS)
  conversations.setUsageLimit(ref, null)
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 2)
})

test('the board waits while a later window still holds the chat back', async () => {
  const { engine, stop, reset, sent, fake, resetsAt, advance, worker, settled, now } = await working()
  await stop()
  // The weekly window ran out behind the session one.
  const weekly = resetsAt + 24 * HOUR
  fake.services.usageLimits.set({ cli: 'claude-code', windows: [{ id: 'seven_day', status: 'rejected', resetsAt: weekly }] })
  await reset()
  assert.equal(sent().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitStop?.heldUntil, weekly)
  // The checks in between, after the chat's notice lapsed at the first reset, keep waiting.
  for (let i = 0; i < 3; i += 1) {
    advance(HOUR)
    worker.launcher.tick()
    await settled()
  }
  assert.equal(sent().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitStop?.outcome, undefined)
  // The later window resets, but the margin after it has not passed yet.
  advance(weekly + RESET_MARGIN_MS - 1 - now())
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 0, 'not before the margin after the later reset')
  advance(1)
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 1)
})

test('a chat that BuildDog resumes itself is left to BuildDog', async () => {
  const { engine, stop, reset, sent, resetsAt } = await working()
  await stop({ resumeAt: resetsAt + 60_000 })
  assert.equal((await engine.get(ROOT, 't1')).limitStop, undefined)
  await reset()
  assert.equal(sent().length, 0)
})

test('a chat that the owner wrote to before the reset is not told to carry on', async () => {
  const { engine, stop, sent, ref, conversations, worker, settled, advance } = await working()
  await stop()
  // The owner's message takes the place of a resume: BuildDog drops the notice, and the chat works.
  conversations.setUsageLimit(ref, null)
  conversations.setStatus(ref, 'active')
  await settled()
  conversations.setStatus(ref, 'ready')
  await settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.limitStop?.outcome, 'carried_on')
  assert.match(task.log.at(-1)?.text ?? '', /went away before the limit reset/)
  advance(HOUR + RESET_MARGIN_MS)
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 0)
})

test('a chat that is no longer running when the limit resets is not brought back, and the log says so', async () => {
  const { engine, stop, reset, sent, ref, conversations, settled } = await working()
  await stop()
  conversations.setStatus(ref, 'absent')
  await settled()
  await reset()
  assert.equal(sent().length, 0)
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.limitStop?.outcome, 'stopped')
  assert.match(task.log.at(-1)?.text ?? '', /the chat was no longer running when the limit reset/)
  assert.doesNotMatch(task.log.at(-1)?.text ?? '', /owner/)
})

test('a task that left In progress is not resumed', async () => {
  const { engine, owner, stop, reset, sent } = await working()
  await stop()
  await engine.review(ROOT, 't1', 'Is this the right approach?', owner)
  await reset()
  assert.equal(sent().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitStop, undefined)
})

test('after the app was closed through the reset, the chat is told to carry on when it opens', async () => {
  const first = await working()
  await first.stop()
  const { ref, resetsAt, hitAt } = first
  const next = await reopen(first, HOUR + RESET_MARGIN_MS, {
    // The app finds the board's chat again, with no session running yet.
    before: async (fake) => {
      fake.services.conversations.restore({ ...ref, status: 'absent', cli: 'claude-code' })
    },
  })
  await next.settled()
  const sent = next.fake.services.conversations.get(ref)?.sent ?? []
  assert.equal(sent.length, 1)
  assert.match(sent[0] ?? '', CONTINUE)
  const task = await next.engine.get(ROOT, 't1')
  assert.deepEqual([task.limitStop?.hitAt, task.limitStop?.resetsAt, task.limitStop?.outcome], [hitAt, resetsAt, 'resumed'])
})

test('without limits:read, the board cannot see a chat’s limit and sends nothing', async () => {
  const { engine, stop, reset, sent } = await working({ withhold: ['limits:read'] })
  await stop()
  await reset()
  assert.equal(sent().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitStop, undefined)
})

test('a chat that the app has not listed yet after it starts is waited for, not given up on', async () => {
  const first = await working()
  await first.stop()
  const { ref } = first
  const next = await reopen(first, HOUR + RESET_MARGIN_MS)
  await next.settled()
  assert.equal((await next.engine.get(ROOT, 't1')).limitStop?.outcome, undefined)
  // The chat's workspace loads, and the next check finds the chat.
  next.fake.services.conversations.restore({ ...ref, status: 'absent', cli: 'claude-code' })
  next.worker.launcher.tick()
  await next.settled()
  const sent = next.fake.services.conversations.get(ref)?.sent ?? []
  assert.equal(sent.length, 1)
  assert.equal((await next.engine.get(ROOT, 't1')).limitStop?.outcome, 'resumed')
})

test('a resume is claimed on the task as it is stored, not on what the check read before', async () => {
  let during: (() => Promise<void>) | null = null
  const { engine, owner, stop, reset, sent } = await working({
    services: {
      'conversation.module-service': (registry) => ({
        ...registry,
        // The check reads the board, then lists its chats: the owner acts in between.
        list: async (...args: unknown[]) => {
          const act = during
          during = null
          if (act) await act()
          return registry.list?.(...args)
        },
      }),
    },
  })
  await stop()
  during = async () => {
    await engine.move(ROOT, 't1', 'in_review', 0, owner)
    await engine.move(ROOT, 't1', 'in_progress', 0, owner)
  }
  await reset()
  assert.equal(sent().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitStop, undefined)
})

test('a resume waits for a free place among the agents at once, and goes ahead of new starts from Ready', async () => {
  const { engine, owner, stop, reset, sent, chats, settled, fake, ref, worker, releaseSends, heldSends } = await working({ holdSends: true })
  await engine.setSettings(ROOT, { maxAgents: 1 })
  // The chat that the limit stopped gives up its place, so the next Ready task starts, on a CLI that is not limited.
  await stop()
  await engine.add(ROOT, { title: 'B', lane: 'ready', cli: 'codex' }, owner)
  await settled()
  assert.equal(chats().length, 2)
  const other = chats().find((record) => record.summary.agentId !== ref.agentId)?.summary
  assert.ok(other)
  await engine.add(ROOT, { title: 'C', lane: 'ready', cli: 'codex' }, owner)
  await settled()

  // The limit resets while the other chat works: the resume waits, and its card says so.
  await reset()
  assert.equal(sent().length, 0)
  const row = (await engine.list(ROOT)).find((each) => each.id === 't1')
  assert.ok(row?.limitStop?.waitsForAgent)
  assert.equal(supportingLine(row), 'Waits for a free agent')

  // The other chat finishes its turn: the resume takes the place, and C still waits while the resumed turn runs.
  fake.services.conversations.setStatus(other, 'ready')
  await worker.launcher.settled()
  assert.equal(sent().length, 1)
  assert.equal(heldSends(), 1)
  assert.equal(chats().length, 2)
  assert.equal((await engine.get(ROOT, 't3')).lane, 'ready')
  const resumed = (await engine.list(ROOT)).find((each) => each.id === 't1')
  assert.equal(resumed?.limitStop?.waitsForAgent, undefined)
  assert.notEqual(supportingLine(resumed as NonNullable<typeof resumed>), 'Waits for a free agent')

  // The resumed turn ends, and the place goes to C.
  releaseSends()
  await settled()
  assert.equal(chats().length, 3)
})

test('a chat that holds two tasks gets one message that names both, and both tasks record it', async () => {
  const { engine, fake, ref, stop, reset, sent } = await working()
  const added = await fake.tools.call('sprint_add', { title: 'Second', lane: 'in_progress' }, asChat(ref))
  assert.notEqual(added.isError, true)
  await stop()
  await reset()
  assert.equal(sent().length, 1)
  assert.match(sent()[0] ?? '', /t1/)
  assert.match(sent()[0] ?? '', /t2/)
  for (const id of ['t1', 't2']) {
    const task = await engine.get(ROOT, id)
    assert.equal(task.limitStop?.outcome, 'resumed', id)
    assert.match(task.log.at(-1)?.text ?? '', /told the chat to carry on/, id)
  }
})

test('a stop that said no reset time is resumed only once a newer reading shows the limit lifted', async () => {
  const { engine, fake, ref, conversations, now, advance, worker, settled, sent } = await working()
  const hitAt = now()
  fake.services.usageLimits.limit('claude-code', null)
  conversations.setStatus(ref, 'ready')
  conversations.setUsageLimit(ref, { cli: 'claude-code', limit: null, resetsAt: null, hitAt, resumeAt: null })
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).limitStop?.resetsAt, null)

  // A reading from before the stop says that nothing is limited: that proves nothing about now.
  advance(3 * 60_000)
  fake.services.usageLimits.set({ cli: 'claude-code', windows: [{ id: 'five_hour', status: 'allowed', observedAt: hitAt - 60_000 }] })
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 0)

  // A reading newer than the stop shows the limit lifted.
  advance(60_000)
  fake.services.usageLimits.set({ cli: 'claude-code', windows: [{ id: 'five_hour', status: 'allowed', observedAt: now() }] })
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 1)
})

test('a resume that comes straight back with a new stop is not resumed again until a newer reading shows the limit lifted', async () => {
  const board = await working({ holdSends: true })
  const { engine, fake, ref, conversations, now, advance, worker, stop, releaseSends, heldSends } = board
  const queue = () => worker.launcher.settled()
  await stop()
  advance(HOUR + RESET_MARGIN_MS)
  conversations.setUsageLimit(ref, null)
  worker.launcher.tick()
  await queue()
  assert.equal(heldSends(), 1)

  // The resumed turn meets the limit again at once, and the CLI names a reset a minute away.
  advance(30_000)
  const hitAt = now()
  const soon = hitAt + 60_000
  // The reading that says so was made at the stop. The fake host counts a window without a time as read now.
  fake.services.usageLimits.set({ cli: 'claude-code', windows: [{ id: 'five_hour', status: 'rejected', resetsAt: soon, observedAt: hitAt }] })
  conversations.setUsageLimit(ref, { cli: 'claude-code', limit: 'session', resetsAt: soon, hitAt, resumeAt: null })
  advance(1_000)
  releaseSends()
  await board.settled()
  const bounced = await engine.get(ROOT, 't1')
  assert.equal(bounced.limitStop?.hitAt, hitAt)
  assert.equal(bounced.limitStop?.afterResume, true)

  // The named reset passes, but no reading since the stop says that the plan takes turns again.
  advance(60_000 + RESET_MARGIN_MS)
  conversations.setUsageLimit(ref, null)
  worker.launcher.tick()
  await board.settled()
  assert.equal(conversations.get(ref)?.sent.length, 1)

  fake.services.usageLimits.set({ cli: 'claude-code', windows: [{ id: 'five_hour', status: 'allowed', observedAt: now() }] })
  worker.launcher.tick()
  await board.settled()
  assert.equal(conversations.get(ref)?.sent.length, 2)
})

test('a notice that went away before the reset, such as one the owner dismissed, leaves the chat alone and says so in the log', async () => {
  const { engine, stop, sent, ref, conversations, worker, settled, advance } = await working()
  await stop()
  // The owner dismissed BuildDog's notice; the chat stays idle.
  conversations.setUsageLimit(ref, null)
  await settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.limitStop?.outcome, 'carried_on')
  assert.match(task.log.at(-1)?.text ?? '', /BuildDog’s notice .* went away before the limit reset, so the board left the chat alone/)
  advance(HOUR + RESET_MARGIN_MS)
  worker.launcher.tick()
  await settled()
  assert.equal(sent().length, 0)
})

test('a chat that works while the same notice is still on it has not carried on, and is resumed after the reset', async () => {
  const { engine, stop, reset, sent, ref, conversations, settled } = await working()
  await stop()
  conversations.setStatus(ref, 'active')
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).limitStop?.outcome, undefined)
  conversations.setStatus(ref, 'ready')
  await settled()
  await reset()
  assert.equal(sent().length, 1)
})

test('a resume that waited for a place and meets the limit again waits for the limit, and its card no longer says it waits for an agent', async () => {
  const { engine, owner, stop, reset, settled, fake, worker, now } = await working()
  await engine.setSettings(ROOT, { maxAgents: 1 })
  await stop()
  await engine.add(ROOT, { title: 'B', lane: 'ready', cli: 'codex' }, owner)
  await settled()
  await reset()
  assert.ok((await engine.get(ROOT, 't1')).limitStop?.waitsForAgent)

  fake.services.usageLimits.limit('claude-code', now() + HOUR)
  worker.launcher.tick()
  await settled()
  const row = (await engine.list(ROOT)).find((each) => each.id === 't1')
  assert.ok(row)
  assert.equal(row.limitStop?.waitsForAgent, undefined)
  assert.notEqual(supportingLine(row), 'Waits for a free agent')
})

test('a resumed turn that works for hours before it meets the limit again is resumed after the next reset as usual', async () => {
  const board = await working({ holdSends: true })
  const { engine, fake, ref, conversations, now, advance, worker, stop, releaseSends, heldSends } = board
  const queue = () => worker.launcher.settled()
  await stop()
  advance(HOUR + RESET_MARGIN_MS)
  conversations.setUsageLimit(ref, null)
  worker.launcher.tick()
  await queue()
  assert.equal(heldSends(), 1)

  // The resumed turn works for three hours, so BuildDog answers the send only then, when the limit stops it again.
  advance(3 * HOUR)
  const hitAt = now()
  const resetsAt = hitAt + HOUR
  fake.services.usageLimits.limit('claude-code', resetsAt)
  conversations.setUsageLimit(ref, { cli: 'claude-code', limit: 'session', resetsAt, hitAt, resumeAt: null })
  advance(1_000)
  releaseSends()
  await board.settled()
  const stopped = await engine.get(ROOT, 't1')
  assert.equal(stopped.limitStop?.hitAt, hitAt)
  assert.equal(stopped.limitStop?.afterResume, undefined)

  // The named reset passes, and no newer reading is needed to carry on.
  advance(HOUR + RESET_MARGIN_MS)
  conversations.setUsageLimit(ref, null)
  worker.launcher.tick()
  await board.settled()
  assert.equal(conversations.get(ref)?.sent.length, 2)
})
