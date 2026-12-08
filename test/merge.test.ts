// A task moves to Done by itself when the app says its pull request merged.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ModulePullRequestService } from '@builddog/extension-sdk'

import { asChat, ROOT, reopen, setup } from './harness'

const PR = 'https://github.com/owner/repo/pull/42'

test('linking a pull request asks the app to watch it', async () => {
  const { engine, owner, fake, pullRequests, settled } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await fake.tools.call('sprint_take', { id: 't1' }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  await fake.tools.call('sprint_link', { id: 't1', kind: 'pull_request', url: PR }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  await settled()
  assert.deepEqual(pullRequests.watched(), [PR])
  // A link that is not a pull request is not watched.
  await fake.tools.call('sprint_link', { id: 't1', kind: 'mockup', url: 'https://example.com/m' }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  await settled()
  assert.deepEqual(pullRequests.watched(), [PR])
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

test('after a restart, open pull requests are watched again, and a merge while the app was closed is caught up', async () => {
  const first = await setup()
  await first.engine.add(ROOT, { title: 'Merged while closed' }, first.owner)
  await first.engine.link(ROOT, 't1', { kind: 'pull_request', url: PR }, first.owner)
  const open = 'https://github.com/owner/repo/pull/43'
  await first.engine.add(ROOT, { title: 'Still open' }, first.owner)
  await first.engine.link(ROOT, 't2', { kind: 'pull_request', url: open }, first.owner)
  await first.engine.add(ROOT, { title: 'Done already' }, first.owner)
  await first.engine.link(ROOT, 't3', { kind: 'pull_request', url: 'https://github.com/owner/repo/pull/44' }, first.owner)
  await first.engine.move(ROOT, 't3', 'done', undefined, first.owner)

  // BuildDog read the first pull request as merged while the app was closed.
  const next = await reopen(first, 3_600_000, {
    before: async (fake) => {
      fake.services.pullRequests.set({ url: PR, state: 'merged' })
      fake.services.pullRequests.set({ url: open, state: 'open' })
    },
  })
  await next.settled()
  assert.equal((await next.engine.get(ROOT, 't1')).lane, 'done')
  assert.equal((await next.engine.get(ROOT, 't2')).lane, 'triage')
  // The merged one was let go once it answered; the open one stays watched.
  assert.deepEqual(next.pullRequests.watched(), [open])
  // Nothing asked BuildDog for a separate read: the watch's first answer said where each stood.
  assert.deepEqual(next.fake.services.pullRequests.reads, [])
})

test('a task the owner put in Done before its pull request merged records the merge where it is', async () => {
  const { engine, owner, settled, pullRequests } = await setup()
  await engine.add(ROOT, { title: 'A' }, owner)
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: PR }, owner)
  await engine.move(ROOT, 't1', 'done', 0, owner)
  assert.equal((await engine.list(ROOT, { includeArchived: false }))[0]?.merged, undefined)
  pullRequests.merge(PR)
  await settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.lane, 'done')
  assert.deepEqual(task.merged, [PR])
  assert.deepEqual((await engine.list(ROOT))[0]?.merged, [PR])
})

// --- Holding the app's watches within its limits -------------------------------

const pr = (n: number) => `https://github.com/owner/repo/pull/${n}`

test('the board lets go of a pull request once its task is done, archived or deleted, and watches it again when the task comes back', async () => {
  const { engine, owner, settled, pullRequests } = await setup()
  for (const n of [1, 2, 3]) await engine.add(ROOT, { title: `T${n}`, lane: 'in_progress', links: [{ kind: 'pull_request', url: pr(n) }] }, owner)
  await settled()
  assert.deepEqual(pullRequests.watched().sort(), [pr(1), pr(2), pr(3)])

  await engine.move(ROOT, 't1', 'done', undefined, owner)
  await engine.archive(ROOT, 't2', true, owner)
  await engine.archive(ROOT, 't3', true, owner)
  await engine.deleteArchived(ROOT, 't3')
  await settled()
  assert.deepEqual(pullRequests.watched(), [])

  await engine.archive(ROOT, 't2', false, owner)
  await engine.move(ROOT, 't1', 'in_progress', 0, owner)
  await settled()
  assert.deepEqual(pullRequests.watched().sort(), [pr(1), pr(2)])
})

test('a pull request that closed without merging is let go, and its task stays where it is', async () => {
  const { engine, owner, settled, pullRequests, fake } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'in_progress', links: [{ kind: 'pull_request', url: PR }] }, owner)
  await settled()
  fake.services.pullRequests.set({ url: PR, state: 'closed' })
  await settled()
  assert.deepEqual(pullRequests.watched(), [])
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_progress')
})

test('the board never watches more pull requests than the app allows, prefers the tasks in progress, and watches the rest as room frees', async () => {
  const { engine, owner, settled, pullRequests, worker, advance } = await setup()
  for (let n = 1; n <= 55; n += 1) {
    const lane = n > 50 ? 'in_progress' : 'triage'
    await engine.add(ROOT, { title: `T${n}`, lane, links: [{ kind: 'pull_request', url: pr(n) }] }, owner)
  }
  await settled()
  // Each new watch costs one of the extension's 30 reads of GitHub in ten minutes, so the rest wait for the next window.
  assert.equal(pullRequests.watched().length, 30)
  advance(10 * 60_000)
  worker.launcher.tick()
  await settled()
  const watched = pullRequests.watched()
  assert.equal(watched.length, 50)
  for (let n = 51; n <= 55; n += 1) assert.ok(watched.includes(pr(n)), `the task in progress with ${pr(n)} is watched`)

  for (let n = 1; n <= 5; n += 1) await engine.archive(ROOT, `t${n}`, true, owner)
  worker.launcher.tick()
  await settled()
  const after = pullRequests.watched()
  assert.equal(after.length, 50)
  for (let n = 6; n <= 55; n += 1) assert.ok(after.includes(pr(n)))
})

test('a watch that the app refuses leaves the task where it is, and is asked for again at the next check', async () => {
  let refusals = 2
  let calls = 0
  const { engine, owner, settled, pullRequests, worker, logs } = await setup({
    pullRequestService: (service) => ({
      ...service,
      watch: (input, listener) => {
        calls += 1
        if (refusals > 0) {
          refusals -= 1
          throw Object.assign(new Error('This extension asked GitHub too often in the last ten minutes.'), { code: 'limit_reached' })
        }
        return service.watch(input, listener)
      },
    }),
  })
  await engine.add(ROOT, { title: 'A', lane: 'in_progress', links: [{ kind: 'pull_request', url: PR }] }, owner)
  await settled()
  assert.deepEqual(pullRequests.watched(), [])
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_progress')
  assert.equal(logs.length, 1)

  worker.launcher.tick()
  await settled()
  assert.deepEqual(pullRequests.watched(), [])
  assert.equal(logs.length, 1, 'the same refusal is said once')

  worker.launcher.tick()
  await settled()
  assert.deepEqual(pullRequests.watched(), [PR])
  assert.equal(calls, 3)
  pullRequests.merge(PR)
  await settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'done')
})

test('a pull request that the app can never read is not asked for again', async () => {
  let calls = 0
  const { engine, owner, settled, worker, logs } = await setup({
    pullRequestService: (service) => ({
      ...service,
      watch: (input, listener) => {
        calls += 1
        return service.watch(input, listener)
      },
    }),
  })
  await engine.add(ROOT, { title: 'A', lane: 'in_progress', links: [{ kind: 'pull_request', url: 'https://gitlab.com/owner/repo/-/merge_requests/3' }] }, owner)
  await settled()
  worker.launcher.tick()
  await settled()
  assert.equal(calls, 1)
  assert.equal(logs.length, 1)
  assert.match(logs[0] ?? '', /cannot watch/)
})

test('without pull-requests:read, the board still works and simply hears no merges', async () => {
  const { engine, owner, settled, fake, pullRequests, worker } = await setup({ withhold: ['pull-requests:read'] })
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  await fake.tools.call('sprint_take', { id: 't1' }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  const linked = await fake.tools.call('sprint_link', { id: 't1', kind: 'pull_request', url: PR }, asChat({ workspaceId: 'ws-app', agentId: 'agent-x' }))
  assert.notEqual(linked.isError, true)
  worker.launcher.tick()
  await settled()
  assert.deepEqual(pullRequests.watched(), [])
  assert.equal((await engine.get(ROOT, 't1')).lane, 'in_progress')
})

test('a board that cannot be read keeps what is held for it, and the other boards’ pull requests are still watched', async () => {
  const OTHER = '/Users/dev/projects/other'
  let broken = false
  const failing = (input: { workspaceRoot?: string }) =>
    broken && input?.workspaceRoot === OTHER ? { ok: false, code: 'unavailable', message: 'The disk is not there.' } : null
  const { engine, owner, settled, pullRequests } = await setup({
    storage: { global: { boards: { roots: [OTHER] } } },
    services: {
      'core.module-storage': (registry) => ({
        ...registry,
        get: async (moduleId: string, input: { workspaceRoot?: string }) => failing(input) ?? registry.get?.(moduleId, input),
        getMany: async (moduleId: string, input: { workspaceRoot?: string }) => failing(input) ?? registry.getMany?.(moduleId, input),
        list: async (moduleId: string, input: { workspaceRoot?: string }) => failing(input) ?? registry.list?.(moduleId, input),
      }),
    },
  })
  await engine.add(OTHER, { title: 'Elsewhere', lane: 'in_progress', links: [{ kind: 'pull_request', url: pr(1) }] }, owner)
  await settled()
  assert.deepEqual(pullRequests.watched(), [pr(1)])

  broken = true
  await engine.add(ROOT, { title: 'Here', lane: 'in_progress', links: [{ kind: 'pull_request', url: pr(2) }] }, owner)
  await settled()
  assert.deepEqual(pullRequests.watched().sort(), [pr(1), pr(2)])
})

/**
 * BuildDog does not read a pull request again once it holds it as closed, but
 * it may learn otherwise, for instance when one of its own chats reopened it.
 * The fake host keeps a closed reading for good, so this wrapper stands for
 * BuildDog having learnt that the pull request merged: once `learnt` is set,
 * a new watch of it hears it merged.
 */
function learnsOfMerges(now: () => number) {
  const learnt = new Set<string>()
  const wrap = (service: ModulePullRequestService): ModulePullRequestService => ({
    ...service,
    watch: (input, listener) => {
      if (!learnt.has(input.url)) return service.watch(input, listener)
      const at = now()
      const number = Number(/\/pull\/(\d+)/.exec(input.url)?.[1] ?? 0)
      queueMicrotask(() => listener({ url: input.url, number, title: '', state: 'merged', isDraft: false, checks: null, mergedAt: at, readAt: at }))
      return () => {}
    },
  })
  return { wrap, learn: (url: string) => learnt.add(url) }
}

test('a task that newly links a pull request that closed asks about it again, and hears that it merged', async () => {
  let clock = () => 0
  const merges = learnsOfMerges(() => clock())
  const { engine, owner, settled, pullRequests, fake, now } = await setup({ pullRequestService: merges.wrap })
  clock = now
  await engine.add(ROOT, { title: 'A', lane: 'in_progress', links: [{ kind: 'pull_request', url: PR }] }, owner)
  await settled()
  fake.services.pullRequests.set({ url: PR, state: 'closed' })
  await settled()
  assert.deepEqual(pullRequests.watched(), [])
  // BuildDog learns later that it was reopened and merged, with nothing watching it.
  merges.learn(PR)
  await engine.add(ROOT, { title: 'B', lane: 'in_progress', links: [{ kind: 'pull_request', url: PR }] }, owner)
  await settled()
  assert.equal((await engine.get(ROOT, 't2')).lane, 'done')
  assert.equal((await engine.get(ROOT, 't1')).lane, 'done')
})

test('a pull request that closed is asked about again at most once an hour, a few at a time', async () => {
  const watches: string[] = []
  let clock = () => 0
  const merges = learnsOfMerges(() => clock())
  const { engine, owner, settled, fake, worker, advance, now } = await setup({
    pullRequestService: (service) => {
      const learning = merges.wrap(service)
      return {
        ...learning,
        watch: (input, listener) => {
          watches.push(input.url)
          return learning.watch(input, listener)
        },
      }
    },
  })
  clock = now
  for (let n = 1; n <= 5; n += 1) await engine.add(ROOT, { title: `T${n}`, lane: 'in_progress', links: [{ kind: 'pull_request', url: pr(n) }] }, owner)
  await settled()
  for (let n = 1; n <= 5; n += 1) fake.services.pullRequests.set({ url: pr(n), state: 'closed' })
  await settled()
  watches.length = 0

  merges.learn(pr(1))
  worker.launcher.tick()
  await settled()
  assert.deepEqual(watches, [], 'not before an hour has passed')

  advance(3_600_000)
  worker.launcher.tick()
  await settled()
  assert.equal(watches.length, 3, 'a few at a time')
  assert.equal((await engine.get(ROOT, 't1')).lane, 'done')
  // The next round comes with the next minute's check.
  advance(60_000)
  worker.launcher.tick()
  await settled()
  assert.equal(watches.length, 5)
  advance(60_000)
  worker.launcher.tick()
  await settled()
  assert.equal(watches.length, 5, 'each one once an hour')
})
