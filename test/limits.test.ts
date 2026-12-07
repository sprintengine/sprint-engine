// Tasks wait for a plan limit to reset: the automatic hold, the "when the
// limit resets" start, a chat that meets its limit mid-task, and the number
// of agents at once after a reset. The limits come from the fake host's
// usage limits service, through the worker's own source.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { RESET_MARGIN_MS } from '../extension/src/launcher'
import type { BoardView } from '../extension/src/methods'
import { asChat, ROOT, setup } from './harness'

const ws = { workspaceId: 'ws-app' }
const HOUR = 3_600_000

test('a task whose CLI is at its limit waits in Ready, says until when, and starts after the reset', async () => {
  const { engine, owner, settled, chats, limits, now, advance, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  const resetsAt = now() + HOUR
  limits.set('claude-code', { limited: true, resetsAt })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()

  assert.equal(chats().length, 0)
  const held = await engine.get(ROOT, 't1')
  assert.equal(held.lane, 'ready')
  assert.deepEqual(held.limitWait && { cli: held.limitWait.cli, until: held.limitWait.until }, { cli: 'claude-code', until: resetsAt })

  // The window resets; the app reports it at once, but the board waits a margin.
  advance(HOUR + 30_000)
  limits.set('claude-code', { limited: false, resetsAt: resetsAt + 5 * HOUR })
  await settled()
  assert.equal(chats().length, 0, 'not before the margin after the reset')

  advance(RESET_MARGIN_MS)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1)
  const started = await engine.get(ROOT, 't1')
  assert.equal(started.lane, 'in_progress')
  assert.equal(started.limitWait, undefined)
})

test('a task waits on, with the new reset time, when the limit is still reached after the reset', async () => {
  const { engine, owner, settled, chats, limits, now, advance, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'codex' })
  const first = now() + HOUR
  limits.set('codex', { limited: true, resetsAt: first })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  advance(HOUR + RESET_MARGIN_MS)
  const second = now() + 4 * HOUR
  limits.set('codex', { limited: true, resetsAt: second })
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitWait?.until, second)
})

test('a limit on one model holds only the tasks on that model', async () => {
  const { engine, owner, settled, chats, limits, now } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  limits.set('claude-code', { limited: true, resetsAt: now() + HOUR }, 'opus')
  await engine.add(ROOT, { title: 'On opus', lane: 'ready', model: 'opus' }, owner)
  await engine.add(ROOT, { title: 'On sonnet', lane: 'ready', model: 'sonnet' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  assert.equal(chats()[0]?.input.model, 'sonnet')
  assert.ok((await engine.get(ROOT, 't1')).limitWait)
})

test('a task set to start when the limit resets does not start before it, even with the limit not reached', async () => {
  const { fake, engine, settled, chats, limits, now, advance, worker } = await setup()
  await fake.methods.operate('settings.set', { ...ws, pickUpReady: true, cli: 'claude-code' })
  const resetsAt = now() + 3 * HOUR
  limits.set('claude-code', { limited: false, resetsAt })
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  const answer = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'reset' } })
  assert.ok(answer.ok, JSON.stringify(answer))
  await fake.methods.operate('task.move', { ...ws, id: 't1', lane: 'ready' })
  await settled()
  assert.equal(chats().length, 0)
  const task = await engine.get(ROOT, 't1')
  assert.deepEqual(task.start, { kind: 'reset', after: resetsAt + RESET_MARGIN_MS })

  // An agent asking for the next task does not get it before its time either.
  const next = await fake.tools.call('sprint_take', {}, asChat({ workspaceId: 'ws-app', agentId: 'other' }))
  assert.equal(next.structuredContent?.task, null)

  advance(3 * HOUR)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 0, 'not before the margin after the reset')
  advance(RESET_MARGIN_MS)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1)
})

test('"when the limit resets" is offered only for CLIs whose limit the app reports', async () => {
  const { fake, limits } = await setup({ limitClis: ['claude-code', 'codex'] })
  const board = await fake.methods.read('board.get', ws)
  assert.ok(board.ok)
  assert.deepEqual((board.result as BoardView).limitClis, ['claude-code', 'codex'])

  await fake.methods.operate('task.add', { ...ws, title: 'A', cli: 'cursor' })
  const refused = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'reset' } })
  assert.equal(!refused.ok && refused.code, 'invalid')
  assert.match(!refused.ok ? refused.message : '', /does not report a plan limit/)

  // A known CLI whose reset time the app does not know yet is refused too.
  await fake.methods.operate('task.add', { ...ws, title: 'B', cli: 'codex' })
  limits.set('codex', { limited: false, resetsAt: null })
  const unknown = await fake.methods.operate('task.set-start', { ...ws, id: 't2', start: { kind: 'reset' } })
  assert.match(!unknown.ok ? unknown.message : '', /does not know yet when/)
})

test('after a reset, the number of agents at once still holds for the tasks that waited', async () => {
  const { engine, owner, settled, chats, limits, now, advance, fake, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 2, cli: 'claude-code' })
  const resetsAt = now() + HOUR
  limits.set('claude-code', { limited: true, resetsAt })
  for (const title of ['A', 'B', 'C', 'D']) await engine.add(ROOT, { title, lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 0)
  assert.equal((await engine.list(ROOT, { lane: 'ready' })).filter((row) => row.limitWait).length, 4)

  advance(HOUR + RESET_MARGIN_MS)
  limits.set('claude-code', { limited: false, resetsAt: now() + 5 * HOUR })
  // Several wake-ups at once still start each task only once.
  worker.launcher.tick()
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 2)
  assert.deepEqual((await engine.list(ROOT, { lane: 'ready' })).map((row) => row.title), ['C', 'D'])

  const first = chats()[0]?.summary
  assert.ok(first)
  fake.services.conversations.setStatus(first, 'ready')
  await settled()
  assert.equal(chats().length, 3)
  const agents = (await engine.list(ROOT)).map((row) => row.holder?.agentId).filter(Boolean)
  assert.equal(new Set(agents).size, agents.length, 'no two tasks share a chat, and no task has two')
})

test('a chat that meets its limit mid-task shows on its task as waiting, until the limit lifts', async () => {
  const { engine, owner, settled, chats, limits, now } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'codex' })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
  const resetsAt = now() + 2 * HOUR
  limits.set('codex', { limited: true, resetsAt })
  await settled()
  const waiting = await engine.get(ROOT, 't1')
  assert.equal(waiting.lane, 'in_progress')
  assert.equal(waiting.limitWait?.until, resetsAt)
  limits.set('codex', { limited: false, resetsAt: resetsAt + 5 * HOUR })
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).limitWait, undefined)
})

test('with no limit service, nothing waits', async () => {
  const { engine, owner, settled, chats } = await setup({ limitClis: [] })
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
})

// --- The app's usage limits service ----------------------------------------------

test('a reset time that passes lifts the limit by the clock, with no new reading from the app', async () => {
  const { engine, owner, settled, chats, limits, now, advance, worker } = await setup()
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  const resetsAt = now() + HOUR
  limits.set('claude-code', { limited: true, resetsAt })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 0)
  advance(HOUR + RESET_MARGIN_MS)
  worker.launcher.tick()
  await settled()
  assert.equal(chats().length, 1)
})

test('a start that waits for the limit to reset waits for the soonest reset of the plan’s own windows', async () => {
  const { fake, engine, now } = await setup()
  await fake.methods.operate('settings.set', { ...ws, cli: 'claude-code' })
  const session = now() + 2 * HOUR
  fake.services.usageLimits.set({
    cli: 'claude-code',
    windows: [
      { id: 'seven_day', status: 'allowed', resetsAt: now() + 72 * HOUR },
      { id: 'five_hour', status: 'allowed', resetsAt: session },
      // A window of one model holds back only that model's chats, so it does not count here.
      { id: 'seven_day_opus', status: 'allowed', resetsAt: now() + HOUR, scope: 'model', model: 'opus' },
    ],
  })
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  const answer = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'reset' } })
  assert.ok(answer.ok, JSON.stringify(answer))
  assert.deepEqual((await engine.get(ROOT, 't1')).start, { kind: 'reset', after: session + RESET_MARGIN_MS })
})

test('the board starts nothing until the app has answered its first reading of the limits', async () => {
  let answer: (() => void) | null = null
  const { engine, owner, settled, chats } = await setup({
    before: async (host) => host.services.usageLimits.limit('claude-code', Date.UTC(2026, 11, 7, 12, 0)),
    usageLimitsService: (service) => ({
      ...service,
      get: () =>
        new Promise((resolve) => {
          answer = () => void service.get().then(resolve)
        }),
    }),
  })
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  // The worker is waiting for the reading; nothing has started.
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(chats().length, 0)
  assert.ok(answer)
  ;(answer as () => void)()
  await settled()
  assert.equal(chats().length, 0)
  assert.equal((await engine.get(ROOT, 't1')).limitWait?.cli, 'claude-code')
})

test('without limits:read, nothing waits, and a start at the reset is refused with a sentence', async () => {
  const { fake, engine, owner, settled, chats } = await setup({ withhold: ['limits:read'] })
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  fake.services.usageLimits.limit('claude-code', Date.UTC(2026, 11, 7, 12, 0))
  await fake.methods.operate('task.add', { ...ws, title: 'A' })
  const refused = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'reset' } })
  assert.match(!refused.ok ? refused.message : '', /does not report a plan limit/)
  await engine.add(ROOT, { title: 'B', lane: 'ready' }, owner)
  await settled()
  assert.equal(chats().length, 1)
})

test('a first reading of the limits that never comes holds nothing up for long, and the limits count as unknown', async () => {
  const { engine, owner, settled, chats, logs } = await setup({
    usageLimitsService: (service) => ({ ...service, get: () => new Promise(() => {}) }),
    limitsReadyTimeout: 50,
  })
  await engine.setSettings(ROOT, { pickUpReady: true, cli: 'claude-code' })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    settled(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the queue waited for the first reading of the limits')), 1000)
    }),
  ])
  clearTimeout(timer)
  assert.equal(chats().length, 1)
  assert.equal(logs.filter((message) => /plan limits/.test(message)).length, 1)
})

test('the worker builds only the sources that it was not handed, so no subscription is left open', async () => {
  let subscriptions = 0
  await setup({
    services: {
      'usage-limits.module-service': (registry) => ({
        ...registry,
        onChanged: (...args: unknown[]) => {
          subscriptions += 1
          return registry.onChanged?.(...args)
        },
      }),
    },
    // The test hands the worker its own limits source.
    usageLimitsService: (service) => service,
  })
  assert.equal(subscriptions, 1)
})
