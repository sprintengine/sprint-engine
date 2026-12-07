// The task's drawer, opened from the board as the person opens it, against the
// real worker on the SDK's fake host.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mountPanel, type PanelTreeNode } from '@builddog/extension-sdk/testing'

import { bodyToDraw, chatTarget, linksOf, NOTES_SHOWN, notesOf } from '../extension/src/board/detail'
import type { TaskDetail } from '../extension/src/methods'
import { type Task, textMark } from '../extension/src/model'
import { confirmDelete, heardDetail, openTaskDrawer, setTaskAgent } from '../extension/src/board/task-state'
import * as panel from '../extension/src/panel'
import { sampleBoard, sampleDetail } from '../extension/src/panel.check'
import { asChat, ROOT, setup } from './harness'
import { manifest } from './manifest'

const ws = { workspaceId: 'ws-app' }

/** The chat runtimes that BuildDog's agent picker lists on this machine. */
const RUNTIMES = [
  { id: 'claude-code', label: 'Claude Code', available: true, models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }], lastSelected: true },
  { id: 'codex', label: 'Codex', available: true, models: [{ id: 'gpt-5.5', label: 'GPT 5.5' }], lastSelected: false },
]

async function open(options: Parameters<typeof setup>[0] = {}) {
  const board = await setup(options)
  const view = await mountPanel(panel, { manifest, main: board.fake, panelId: 'board', workspaceId: 'ws-app', chatRuntimes: RUNTIMES })
  await view.settled()
  return { ...board, view }
}

function nodes(tree: PanelTreeNode | null, type: string): PanelTreeNode[] {
  if (!tree) return []
  const found = tree.type === type ? [tree] : []
  for (const child of tree.children) if (typeof child !== 'string') found.push(...nodes(child, type))
  return found
}

const textOf = (node: PanelTreeNode | string): string => (typeof node === 'string' ? node : node.children.map(textOf).join(''))

/** The drawer's body as the person reads it, top to bottom: one entry for each component that holds words or a mark. */
function drawerParts(tree: PanelTreeNode | null): string[] {
  const drawer = nodes(tree, 'Drawer')[0]
  assert.ok(drawer, 'the panel draws a drawer')
  const parts: string[] = []
  const walk = (node: PanelTreeNode) => {
    if (['Markdown', 'Callout', 'Link', 'RelativeTime', 'AgentIcon', 'Icon', 'Text'].includes(node.type)) {
      if (node.type === 'Markdown') parts.push(`Markdown: ${String(node.props.content)}`)
      else if (node.type === 'Callout') parts.push(`Callout: ${textOf(node)}`)
      else if (node.type === 'Link') parts.push(`Link: ${textOf(node)}`)
      else if (node.type === 'RelativeTime') parts.push('RelativeTime')
      else if (node.type === 'AgentIcon') parts.push(`AgentIcon: ${String(node.props.cli)}`)
      else if (node.type === 'Icon') parts.push(`Icon: ${String(node.props.name)}`)
      else parts.push(`Text: ${textOf(node)}`)
      return
    }
    for (const child of node.children) if (typeof child !== 'string') walk(child)
  }
  for (const child of drawer.children) if (typeof child !== 'string') walk(child)
  return parts
}

test('pressing a card opens its drawer: the body, the links and the log, newest first, with no labels', async () => {
  const { engine, owner, view, advance, worker } = await open()
  await engine.add(ROOT, { title: 'Write the empty lane words', body: 'Every lane says what **empty** means.' }, owner)
  await engine.link(ROOT, 't1', { kind: 'pull_request', url: 'https://github.com/example/app/pull/846', title: 'Empty lanes' }, owner)
  await engine.link(ROOT, 't1', { kind: 'mockup', url: 'https://example.com/mockups/empty-lanes' }, owner)
  await engine.link(ROOT, 't1', { kind: 'chat', url: 'builddog://chat/env-1/ws-other?agent=agent-claude-1', title: 'The copy chat' }, owner)
  await engine.link(ROOT, 't1', { kind: 'other', url: 'https://example.com/notes', title: 'Notes' }, owner)
  advance(60_000)
  await engine.note(ROOT, 't1', 'Keep each sentence short.', owner)
  await worker.launcher.settled()
  await view.post('board.changed', {})
  await view.settled()

  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  await view.press({ type: 'BoardCard', label: 'Write the empty lane words' })
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), true)
  assert.equal(nodes(view.tree(), 'Drawer')[0]?.props.title, 'Write the empty lane words')
  assert.equal(view.find({ type: 'BoardCard', label: 'Write the empty lane words' })?.props.selected, true)
  assert.deepEqual(drawerParts(view.tree()), [
    'Markdown: Every lane says what **empty** means.',
    'Icon: pull-request',
    'Link: #846 Empty lanes',
    'Icon: mockup',
    'Link: https://example.com/mockups/empty-lanes',
    'Icon: chat',
    'Link: The copy chat',
    'Icon: link',
    'Link: Notes',
    'RelativeTime',
    'Text: You',
    'Text: Keep each sentence short.',
    'RelativeTime',
    'Text: You',
    'Text: Linked the pull request https://github.com/example/app/pull/846.',
    'RelativeTime',
    'Text: You',
    'Text: Added to Triage.',
  ])
  // A web address opens as a link; the chat is brought forward by the panel.
  assert.equal(view.find({ type: 'Link', text: 'Notes' })?.props.href, 'https://example.com/notes')
  assert.equal(view.find({ type: 'Link', text: 'The copy chat' })?.props.href, undefined)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])

  await view.dismiss({ type: 'Drawer' })
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  assert.notEqual(view.find({ type: 'BoardCard', label: 'Write the empty lane words' })?.props.selected, true)
  await view.unmount()
})

test('pressing a chat link brings that chat forward, and the chat that holds the task comes first with its agent', async () => {
  const { engine, owner, view, fake } = await open()
  await engine.add(ROOT, { title: 'Held' }, owner)
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await engine.take(ROOT, 't1', { verified: true, workspaceId: 'ws-app', agentId: 'agent-codex-1', cliId: 'codex' }, { ownChat: false, model: 'gpt-6.1-sol' })
  await engine.link(ROOT, 't1', { kind: 'chat', url: 'builddog://chat/env-1/ws-other?agent=agent-claude-2', title: 'Design chat' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Held' })
  await view.settled()

  assert.deepEqual(drawerParts(view.tree()).slice(0, 4), ['AgentIcon: codex', 'Link: Its chat', 'Icon: chat', 'Link: Design chat'])
  assert.equal(nodes(view.tree(), 'AgentIcon').find((each) => each.props.cli === 'codex' && each.props.model)?.props.model, 'gpt-6.1-sol')
  await view.press({ type: 'Link', text: 'Its chat' })
  await view.press({ type: 'Link', text: 'Design chat' })
  await view.settled()
  assert.deepEqual(view.studio.focusedTabs, [
    { workspaceId: 'ws-app', kind: 'chat', id: 'agent-codex-1' },
    { workspaceId: 'ws-other', kind: 'chat', id: 'agent-claude-2' },
  ])
  assert.deepEqual(view.studio.openedUrls, [])
  assert.deepEqual(fake.undeclared, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a task In review leads with the agent’s question, and the drawer follows the task while it is open', async () => {
  const { engine, owner, view, fake } = await open()
  const chat = { workspaceId: 'ws-app', agentId: 'agent-claude-3' }
  await engine.add(ROOT, { title: 'Wording', body: 'Pick the words.' }, owner)
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await engine.take(ROOT, 't1', { verified: true, ...chat, cliId: 'claude-code' }, { ownChat: false })
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Wording' })
  await view.settled()
  assert.equal(view.find({ type: 'Callout' }), null)

  // The agent asks for review while the drawer is open; the worker's push redraws it.
  await fake.tools.call('sprint_review', { id: 't1', request: 'Is “Nothing is waiting on you” right?' }, asChat(chat))
  await view.settled()
  const parts = drawerParts(view.tree())
  assert.equal(parts[0], 'Callout: Is “Nothing is waiting on you” right?')
  assert.equal(parts[1], 'Markdown: Pick the words.')
  await view.unmount()
})

test('a task that is deleted while its drawer is open closes the drawer', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Gone soon' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Gone soon' })
  await view.settled()
  await engine.archive(ROOT, 't1', true, owner)
  await engine.deleteArchived(ROOT, 't1')
  await view.post('board.changed', {})
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

// --- What the drawer draws of a long task ----------------------------------------

const NOW = Date.UTC(2026, 11, 7, 9, 0)

function task(more: Partial<Task> = {}): Task {
  return { id: 't1', title: 'T', body: '', lane: 'triage', order: 1, links: [], log: [], archived: false, createdAt: NOW, updatedAt: NOW, ...more }
}

test('the drawer draws the newest notes, newest first, and says how many older ones it leaves out', () => {
  const log = Array.from({ length: 50 }, (_, i) => ({ at: NOW + i, who: { kind: 'owner' } as const, text: `Note ${i + 1}`, written: true as const }))
  const { notes, hidden } = notesOf(log, 150)
  assert.equal(notes.length, NOTES_SHOWN)
  assert.equal(notes[0]?.text, 'Note 50')
  assert.equal(notes.at(-1)?.text, `Note ${50 - NOTES_SHOWN + 1}`)
  assert.equal(hidden, 50 - NOTES_SHOWN + 150)
  // An agent's note reads as an agent's: its CLI's mark, never its chat's name.
  const agent = notesOf([{ at: NOW, who: { kind: 'agent', cliId: 'codex', name: 'Sprint Engine' }, text: 'Done.' }]).notes[0]
  assert.deepEqual(agent?.who, { kind: 'agent', cli: 'codex' })
  const anonymous = notesOf([{ at: NOW, who: { kind: 'agent', unverified: true, name: 'You' }, text: 'Hi.' }]).notes[0]
  assert.deepEqual(anonymous?.who, { kind: 'words', text: 'A caller that BuildDog could not verify' })
})

test('the drawer cuts a long body near a line break, and draws a bounded number of links', () => {
  const long = `${'a'.repeat(19_000)}\n${'b'.repeat(5_000)}`
  assert.deepEqual(bodyToDraw(long), { text: 'a'.repeat(19_000), cut: true })
  assert.deepEqual(bodyToDraw('short'), { text: 'short', cut: false })
  const links = Array.from({ length: 20 }, (_, i) => ({
    kind: i < 10 ? ('pull_request' as const) : ('other' as const),
    url: i < 10 ? `https://github.com/example/app/pull/${900 + i}` : `https://example.com/${i}`,
    addedAt: NOW,
  }))
  const detail: TaskDetail = {
    task: task({ links, merged: ['https://github.com/example/app/pull/900'] }),
    closed: ['https://github.com/example/app/pull/901'],
  }
  const drawn = linksOf(detail)
  assert.equal(drawn.links.length, 10)
  assert.equal(drawn.hidden, 10)
  assert.deepEqual(drawn.links.slice(0, 3).map((part) => [part.text, part.mark.kind === 'icon' ? part.mark.name : '']), [
    ['Pull request #900', 'pull-request-merged'],
    ['Pull request #901', 'pull-request-closed'],
    ['Pull request #902', 'pull-request'],
  ])
})

test('only an app address that names a chat and its agent can be brought forward', () => {
  assert.deepEqual(chatTarget('builddog://chat/env-1/ws-2?agent=agent-claude-1'), { workspaceId: 'ws-2', agentId: 'agent-claude-1' })
  assert.deepEqual(chatTarget('builddog://chat/ws-2?agent=a1'), { workspaceId: 'ws-2', agentId: 'a1' })
  assert.equal(chatTarget('builddog://chat/env-1/ws-2'), null)
  assert.equal(chatTarget('builddog://chat/../ws-2?agent=a1'), null)
  assert.equal(chatTarget('builddog://settings'), null)
  assert.equal(chatTarget('https://example.com/chat/ws-2?agent=a1'), null)
})

test('task.detail answers the task in full, with its closed pull requests and the name of a chat that the board started', async () => {
  const { fake, engine, owner } = await setup()
  await engine.add(ROOT, { title: 'A', body: 'x'.repeat(30_000) }, owner)
  const answer = await fake.methods.read('task.detail', { ...ws, id: 't1' })
  assert.ok(answer.ok)
  const detail = answer.result as TaskDetail
  assert.equal(detail.task.body.length, 30_000)
  assert.deepEqual(detail.closed, [])
  assert.equal(detail.chatName, undefined)
  const missing = await fake.methods.read('task.detail', { ...ws, id: 't9' })
  assert.equal(!missing.ok && missing.code, 'not_found')
})

test('task.detail names a pull request that closed without a merge, as the task spells it', async () => {
  const { fake, engine, owner, settled } = await setup()
  const url = 'https://github.com/example/app/pull/77/files'
  await engine.add(ROOT, { title: 'A', lane: 'in_progress', links: [{ kind: 'pull_request', url }] }, owner)
  await settled()
  fake.services.pullRequests.set({ url: 'https://github.com/example/app/pull/77', state: 'closed' })
  await settled()
  const answer = await fake.methods.read('task.detail', { ...ws, id: 't1' })
  assert.ok(answer.ok)
  assert.deepEqual((answer.result as TaskDetail).closed, [url])
})

test('a linked pull request that closes while the drawer is open is drawn as closed', async () => {
  const { engine, owner, view, settled, fake } = await open()
  const url = 'https://github.com/example/app/pull/78'
  await engine.add(ROOT, { title: 'A', lane: 'in_progress', links: [{ kind: 'pull_request', url }] }, owner)
  await settled()
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'A' })
  await view.settled()
  assert.ok(view.find({ type: 'Icon', label: 'Open pull request' }))
  const told = fake.emitted.filter((event) => event.topic === 'board.changed').length
  fake.services.pullRequests.set({ url, state: 'closed' })
  await settled()
  await view.settled()
  // Nothing on the board changed, but the worker told the panel to read again.
  assert.equal(fake.emitted.filter((event) => event.topic === 'board.changed').length, told + 1)
  assert.ok(view.find({ type: 'Icon', label: 'Closed pull request' }))
  await view.unmount()
})

// --- The owner's actions ------------------------------------------------------------

test('the drawer’s menu moves the task to another lane at once, and a card’s context menu does too', async () => {
  const { engine, owner, view } = await open()
  for (const title of ['A', 'B']) await engine.add(ROOT, { title }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'A' })
  await view.settled()
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Move to Ready')
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'ready')
  await view.dismiss({ type: 'Drawer' })

  // A card's context menu offers every other lane.
  await view.choose({ type: 'BoardCard', label: 'B' }, 'Move to In review')
  await view.settled()
  assert.equal((await engine.get(ROOT, 't2')).lane, 'in_review')
  await assert.rejects(view.choose({ type: 'BoardCard', label: 'B' }, 'Move to In review'), /Move to Triage/)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('Done and Send back answer a task in review, and a note goes to the chat that the board started', async () => {
  const { engine, owner, view, settled, chats, fake } = await open()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await engine.add(ROOT, { title: 'Ask me' }, owner)
  await engine.add(ROOT, { title: 'Approve me' }, owner)
  await engine.move(ROOT, 't1', 'ready', 0, owner)
  await settled()
  const chat = chats()[0]
  assert.ok(chat)
  await fake.tools.call('sprint_review', { id: 't1', request: 'Which wording?' }, asChat(chat.summary))
  await engine.move(ROOT, 't2', 'in_review', 0, owner)
  await view.post('board.changed', {})
  await view.settled()

  await view.press({ type: 'BoardCard', label: 'Ask me' })
  await view.settled()
  assert.equal(view.find({ type: 'Button', text: 'Send back' })?.props.disabled, true)
  await view.type({ label: 'Answer the agent' }, 'Use the shorter one.')
  await view.press({ type: 'Button', text: 'Send back' })
  await view.settled()
  await settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.lane, 'in_progress')
  assert.equal(task.log.at(-1)?.text, 'Use the shorter one.')
  assert.match(chat.sent.at(-1) ?? '', /Use the shorter one\./)

  await view.press({ type: 'BoardCard', label: 'Approve me' })
  await view.settled()
  await view.press({ type: 'Button', text: 'Done' })
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  assert.equal((await engine.get(ROOT, 't2')).lane, 'done')
  await view.unmount()
})

test('a late Send back or Done does not reopen or finish a task that left review meanwhile', async () => {
  const { engine, owner, view } = await open()
  for (const title of ['Finished elsewhere', 'Sent back elsewhere']) await engine.add(ROOT, { title }, owner)
  await engine.move(ROOT, 't1', 'in_review', 0, owner)
  await engine.move(ROOT, 't2', 'in_review', 0, owner)
  await view.post('board.changed', {})
  await view.settled()

  // Another window finishes the task while this drawer still shows it in review.
  await view.press({ type: 'BoardCard', label: 'Finished elsewhere' })
  await view.settled()
  await view.type({ label: 'Answer the agent' }, 'One more thing.')
  await engine.move(ROOT, 't1', 'done', undefined, owner)
  await view.press({ type: 'Button', text: 'Send back' })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'done')
  assert.equal((await engine.get(ROOT, 't1')).log.at(-1)?.text, 'Moved to Done.')
  assert.deepEqual(view.studio.toasts.at(-1)?.message, 'Task t1 is in Done now, so it was not sent back. Your note was not sent, and it is not in the task’s log.')
  // The drawer read the task again, and a task in Done has no answer to give.
  assert.equal(view.find({ type: 'Button', text: 'Send back' }), null)
  await view.dismiss({ type: 'Drawer' })

  // Another window sends the task back while this drawer still shows it in review.
  await view.press({ type: 'BoardCard', label: 'Sent back elsewhere' })
  await view.settled()
  await engine.sendBack(ROOT, 't2', 'Not yet.')
  await view.press({ type: 'Button', text: 'Done' })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't2')).lane, 'ready')
  assert.deepEqual(view.studio.toasts.at(-1)?.message, 'Task t2 is in Ready now, so it was not moved.')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a note that cannot reach a chat is still saved, and a toast says why', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Nobody holds me' }, owner)
  await engine.move(ROOT, 't1', 'in_review', 0, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Nobody holds me' })
  await view.settled()
  await view.type({ label: 'Answer the agent' }, 'Try again.', { submit: true })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).lane, 'ready')
  assert.deepEqual(view.studio.toasts.map((toast) => [toast.tone, toast.message]), [
    ['neutral', 'No chat holds this task, so it went back to Ready with the note in its log.'],
  ])
  await view.unmount()
})

test('the title and the body are edited in the drawer, and only what changed is saved', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Old title', body: 'Old body.' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Old title' })
  await view.settled()
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  assert.equal(view.find({ type: 'Markdown' }), null)
  assert.equal(view.valueOf({ label: 'Title' }), 'Old title')
  await view.type({ label: 'Body' }, 'New body, in **Markdown**.', { replace: true })
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.title, 'Old title')
  assert.equal(task.body, 'New body, in **Markdown**.')
  assert.equal(view.find({ type: 'Markdown' })?.props.content, 'New body, in **Markdown**.')
  const edits = view.studio.calls
    .filter((call) => (call.params as { method?: string }).method === 'task.edit')
    .map((call) => (call.params as { params: object }).params)
  assert.deepEqual(edits, [{ id: 't1', body: 'New body, in **Markdown**.', bodyMark: textMark('Old body.'), workspaceId: 'ws-app' }])

  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  await view.type({ label: 'Title' }, 'New title', { replace: true, submit: true })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).title, 'New title')
  assert.equal(nodes(view.tree(), 'Drawer')[0]?.props.title, 'New title')
  await view.unmount()
})

test('a save sends only the fields that the person changed, and never overwrites a field that changed elsewhere meanwhile', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Old name', body: 'Body.' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Old name' })
  await view.settled()
  const edits = () =>
    view.studio.calls.filter((call) => (call.params as { method?: string }).method === 'task.edit').map((call) => (call.params as { params: object }).params)

  // An agent's chat or another window changes the body while the person edits only the title.
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  await engine.edit(ROOT, 't1', { body: 'Newer body.' }, owner)
  await view.settled()
  await view.type({ label: 'Title' }, 'Renamed', { replace: true, submit: true })
  await view.settled()
  assert.deepEqual(edits(), [{ id: 't1', title: 'Renamed', titleWas: 'Old name', workspaceId: 'ws-app' }])
  assert.equal((await engine.get(ROOT, 't1')).body, 'Newer body.')
  assert.equal((await engine.get(ROOT, 't1')).title, 'Renamed')

  // The body changes elsewhere while the person edits the body too: the save is refused, and the text stays.
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  await view.type({ label: 'Body' }, 'My body.', { replace: true })
  await engine.edit(ROOT, 't1', { body: 'Newest body.' }, owner)
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).body, 'Newest body.')
  assert.equal(view.valueOf({ label: 'Body' }), 'My body.')
  assert.equal(
    view.studio.toasts.at(-1)?.message,
    'Task t1 changed since you started editing it, so your text was not saved. Your text is still in the form: save again to replace the change, or cancel to see it.',
  )
  // A second Save replaces the change on purpose.
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).body, 'My body.')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('after a refused save, a field that the person did not touch takes the newer text, and the second save keeps it', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'First name', body: 'First body.' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'First name' })
  await view.settled()
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  await view.type({ label: 'Body' }, 'My body.', { replace: true })
  // Both fields change elsewhere while the person edits only the body.
  await engine.edit(ROOT, 't1', { title: 'Newer name', body: 'Newer body.' }, owner)
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  assert.equal(view.valueOf({ label: 'Title' }), 'Newer name')
  assert.equal(view.valueOf({ label: 'Body' }), 'My body.')
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.title, 'Newer name')
  assert.equal(task.body, 'My body.')
  await view.unmount()
})

test('a body that the person changed stays in the form when a longer body replaced it elsewhere', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Short', body: 'Short body.' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Short' })
  await view.settled()
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  await view.type({ label: 'Body' }, 'My body.', { replace: true })
  await engine.edit(ROOT, 't1', { body: 'y'.repeat(20_000) }, owner)
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  assert.equal(view.valueOf({ label: 'Body' }), 'My body.')
  await view.press({ type: 'Button', text: 'Save' })
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).body, 'My body.')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a body too long for the form keeps its text, and only the title can be edited', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Long', body: 'x'.repeat(20_000) }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Long' })
  await view.settled()
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Edit the title and body')
  assert.equal(view.find({ label: 'Body' }), null)
  assert.ok(view.find({ type: 'Text', text: 'The body is too long to edit here.' }))
  await view.type({ label: 'Title' }, 'Longer', { replace: true, submit: true })
  await view.settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.title, 'Longer')
  assert.equal(task.body.length, 20_000)
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('archive takes a task off the board, and delete asks first, then deletes it for good', async () => {
  const { engine, owner, view, fake } = await open()
  for (const title of ['Archive me', 'Delete me']) await engine.add(ROOT, { title }, owner)
  await view.post('board.changed', {})
  await view.settled()

  await view.press({ type: 'BoardCard', label: 'Archive me' })
  await view.settled()
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Archive')
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  assert.equal((await engine.get(ROOT, 't1')).archived, true)
  assert.equal(view.find({ type: 'BoardCard', label: 'Archive me' }), null)

  await view.choose({ type: 'BoardCard', label: 'Delete me' }, 'Delete…')
  await view.settled()
  const dialog = { role: 'dialog', label: 'Delete “Delete me” for good?' }
  assert.equal(view.valueOf(dialog), true)
  await view.dismiss(dialog)
  await view.settled()
  assert.equal(view.valueOf(dialog), false)
  assert.equal((await engine.get(ROOT, 't2')).archived, false)

  await view.choose({ type: 'BoardCard', label: 'Delete me' }, 'Delete…')
  await view.settled()
  await view.confirm(dialog)
  await view.settled()
  assert.equal(view.valueOf(dialog), false)
  assert.equal(fake.services.storage.peek('task.t2', ROOT), undefined)
  assert.equal(view.find({ type: 'BoardCard', label: 'Delete me' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('the delete dialog says that the chat stops when the board’s chat works on the task', async () => {
  const { engine, owner, view, settled } = await open()
  await engine.setSettings(ROOT, { pickUpReady: true, maxAgents: 1 })
  await engine.add(ROOT, { title: 'Being worked on', lane: 'ready' }, owner)
  await settled()
  await engine.add(ROOT, { title: 'Waiting' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  const sentence = () => textOf(nodes(view.tree(), 'Dialog')[0] ?? '')

  await view.choose({ type: 'BoardCard', label: 'Being worked on' }, 'Delete…')
  await view.settled()
  assert.match(sentence(), /The chat that the board started for it is stopped too\.$/)
  await view.dismiss({ role: 'dialog', label: 'Delete “Being worked on” for good?' })
  await view.settled()

  await view.choose({ type: 'BoardCard', label: 'Waiting' }, 'Delete…')
  await view.settled()
  assert.equal(sentence(), 'Its body, links and notes go with it, and it cannot be brought back.')
  await view.unmount()
})

test('a second press of Delete while the first is on its way does nothing', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Delete me once' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.choose({ type: 'BoardCard', label: 'Delete me once' }, 'Delete…')
  await view.settled()
  await Promise.all([confirmDelete(), confirmDelete()])
  await view.settled()
  const deletes = view.studio.calls.filter((call) => (call.params as { method?: string }).method === 'task.delete')
  assert.equal(deletes.length, 1)
  assert.deepEqual(view.studio.toasts, [])
  await view.unmount()
})

test('a change that the worker answers late gives way to a read of the task that was drawn meanwhile', async () => {
  const board = sampleBoard()
  const first = sampleDetail('t4')
  assert.ok(first)
  const newer: TaskDetail = { ...first, task: { ...first.task, title: 'Read after the change', cli: 'codex', model: 'gpt-5.5' } }
  const older: TaskDetail = { ...first, task: { ...first.task, title: 'Answered by the change', cli: 'codex', model: 'gpt-5.5' } }
  let shown = first
  let answer: (value: unknown) => void = () => {}
  const view = await mountPanel(panel, {
    manifest,
    panelId: 'board',
    chatRuntimes: RUNTIMES,
    results: {
      'worker.read': (params: unknown) => {
        const { method } = params as { method: string }
        return { ok: true, result: method === 'task.detail' ? shown : method === 'board.archived' ? [] : board }
      },
      'worker.operate': () => new Promise((resolve) => (answer = resolve)),
    },
  })
  await view.settled()
  openTaskDrawer('t4')
  await view.settled()
  const changing = setTaskAgent('t4', { cli: 'codex', model: 'gpt-5.5' })
  // The worker pushes a change, and the drawer reads the task again before the change answers.
  shown = newer
  heardDetail({})
  // The change is still on its way, so the panel cannot settle: a short wait lets the read come back.
  await new Promise((resolve) => setTimeout(resolve, 20))
  answer({ ok: true, result: older.task })
  await changing
  await view.settled()
  assert.equal(nodes(view.tree(), 'Drawer')[0]?.props.title, 'Read after the change')
  await view.unmount()
})

// --- The agent for a task ------------------------------------------------------------

test('a task in Triage or Ready has an agent picker that shows the board’s agent until the person chooses its own', async () => {
  const { engine, owner, view } = await open()
  await engine.add(ROOT, { title: 'Pick me' }, owner)
  await engine.add(ROOT, { title: 'Working', lane: 'in_progress' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Pick me' })
  await view.settled()
  const picker = { label: 'Agent for this task' }
  assert.deepEqual(view.valueOf(picker), { cli: 'claude-code' })

  await view.pick(picker, { cli: 'codex', model: 'gpt-5.5', effort: 'high' })
  await view.settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.cli, 'codex')
  assert.equal(task.model, 'gpt-5.5')
  assert.deepEqual(view.valueOf(picker), { cli: 'codex', model: 'gpt-5.5' })
  // A card shows the agent's mark only, with the model on hover.
  const card = nodes(view.tree(), 'BoardCard').find((each) => each.props.title === 'Pick me')
  assert.deepEqual(nodes(card ?? null, 'AgentIcon').map((icon) => icon.props), [{ cli: 'codex', model: 'gpt-5.5' }])
  assert.doesNotMatch(textOf(card ?? ''), /codex|gpt/i)

  // The menu takes the task back to the board's agent.
  await view.choose({ role: 'button', label: 'Actions for this task' }, 'Use the board’s agent')
  await view.settled()
  const back = await engine.get(ROOT, 't1')
  assert.equal(back.cli, undefined)
  assert.equal(back.model, undefined)
  assert.deepEqual(view.valueOf(picker), { cli: 'claude-code' })
  await assert.rejects(view.choose({ role: 'button', label: 'Actions for this task' }, 'Use the board’s agent'), /Edit the title and body/)
  await view.dismiss({ type: 'Drawer' })

  // A task that a chat works on has no picker: its chat's agent is shown with the chat.
  await view.press({ type: 'BoardCard', label: 'Working' })
  await view.settled()
  assert.equal(view.find(picker), null)
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

// --- When a task starts ------------------------------------------------------------------

test('a task in Triage starts as soon as an agent is free, even while the board does not pick up tasks', async () => {
  const { engine, owner, view, settled, chats } = await open({ clock: Date.now() })
  await engine.add(ROOT, { title: 'Go now' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Go now' })
  await view.settled()
  const when = { label: 'When this task starts' }
  assert.equal(view.valueOf(when), 'none')
  assert.deepEqual(
    ((view.find(when)?.props.options ?? []) as Array<{ label: string }>).map((option) => option.label),
    ['Leave it in Triage', 'Start it as soon as an agent is free', 'Start it at a set time', 'Start it when its plan limit resets'],
  )
  await view.select(when, 'now')
  await view.settled()
  await settled()
  const task = await engine.get(ROOT, 't1')
  // The board started a chat for it, which took it, and a start is spent once taken.
  assert.equal(task.lane, 'in_progress')
  assert.equal(task.start, undefined)
  assert.equal(chats().length, 1)
  assert.equal((await engine.settings(ROOT)).pickUpReady, false)
  await view.unmount()
})

test('a start at a set time takes a moment that is not in the past, and clearing it clears the start', async () => {
  const { engine, owner, view } = await open({ clock: Date.now() })
  await engine.add(ROOT, { title: 'Later', lane: 'ready' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Later' })
  await view.settled()
  assert.equal(view.find({ label: 'Start time' }), null)
  await view.select({ label: 'When this task starts' }, 'at')
  await view.settled()
  const time = { label: 'Start time' }
  assert.equal(view.valueOf(time), null)
  assert.ok(Number(view.find(time)?.props.min) >= Date.now() - 60_000)

  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(9, 0, 0, 0)
  await view.setDateTime(time, tomorrow.getTime())
  await view.settled()
  assert.deepEqual((await engine.get(ROOT, 't1')).start, { kind: 'at', at: tomorrow.getTime() })
  assert.equal(view.valueOf({ label: 'When this task starts' }), 'at')
  assert.equal(view.valueOf(time), tomorrow.getTime())

  // A moment before the drawer read the task is brought to the earliest one it offers.
  await view.setDateTime(time, tomorrow.getTime() - 3 * 24 * 3_600_000)
  await view.settled()
  const start = (await engine.get(ROOT, 't1')).start
  assert.ok(start?.kind === 'at' && start.at >= Date.now() - 60_000 && start.at < tomorrow.getTime())

  await view.setDateTime(time, null)
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).start, undefined)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('a start can be taken back, and the choice without one says truly what the task does then', async () => {
  const { engine, owner, view, limits, now, worker } = await open({ clock: Date.now() })
  limits.set('claude-code', { limited: false, resetsAt: now() + 3_600_000 })
  await engine.add(ROOT, { title: 'Maybe', lane: 'ready' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'BoardCard', label: 'Maybe' })
  await view.settled()
  const when = { label: 'When this task starts' }
  const first = () => ((view.find(when)?.props.options ?? []) as Array<{ value: string; label: string }>)[0]
  // The board does not pick up tasks, so a Ready task without a start waits.
  assert.deepEqual(first(), { value: 'none', label: 'Wait until the board picks up tasks' })
  await view.select(when, 'reset')
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).start?.kind, 'reset')
  await view.select(when, 'none')
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).start, undefined)
  assert.equal(view.valueOf(when), 'none')
  // With pick-up on, the same choice says that the board will start it. The
  // launcher is stopped first, so that the task stays in Ready to be looked at.
  worker.launcher.stop()
  await engine.setSettings(ROOT, { pickUpReady: true })
  await view.post('board.changed', {})
  await view.settled()
  assert.equal(first()?.label, 'Start it when the board picks it up')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a start at the limit’s reset is offered only for a CLI whose limits BuildDog reports', async () => {
  const { engine, owner, view, limits, now } = await open({ clock: Date.now(), limitClis: ['claude-code'] })
  limits.set('claude-code', { limited: false, resetsAt: now() + 3_600_000 })
  await engine.add(ROOT, { title: 'On Claude' }, owner)
  await engine.add(ROOT, { title: 'On Codex', cli: 'codex' }, owner)
  await view.post('board.changed', {})
  await view.settled()
  const reset = () =>
    ((view.find({ label: 'When this task starts' })?.props.options ?? []) as Array<{ value: string; disabled?: boolean }>).find(
      (option) => option.value === 'reset',
    )

  await view.press({ type: 'BoardCard', label: 'On Codex' })
  await view.settled()
  assert.equal(reset()?.disabled, true)
  await view.dismiss({ type: 'Drawer' })

  await view.press({ type: 'BoardCard', label: 'On Claude' })
  await view.settled()
  assert.equal(reset()?.disabled, undefined)
  await view.select({ label: 'When this task starts' }, 'reset')
  await view.settled()
  const task = await engine.get(ROOT, 't1')
  assert.equal(task.lane, 'ready')
  assert.equal(task.start?.kind, 'reset')
  assert.equal(view.valueOf({ label: 'When this task starts' }), 'reset')
  await view.unmount()
})

test('the worker takes a start now from its own clock, and refuses a moment in the past', async () => {
  const { fake, engine, owner, now } = await setup()
  await engine.add(ROOT, { title: 'A', lane: 'ready' }, owner)
  assert.ok((await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'now' } })).ok)
  assert.deepEqual((await engine.get(ROOT, 't1')).start, { kind: 'at', at: now() })
  const past = await fake.methods.operate('task.set-start', { ...ws, id: 't1', start: { kind: 'at', at: now() - 5 * 60_000 } })
  assert.equal(!past.ok && past.message, 'Choose a moment that is not in the past.')
})

// --- Archived tasks ----------------------------------------------------------------------

test('the archive lists archived tasks in the drawer, newest first, and a task opened from it closes back to it', async () => {
  const { engine, owner, view, advance } = await open()
  await view.press({ type: 'IconButton', label: 'Archived tasks' })
  await view.settled()
  assert.equal(nodes(view.tree(), 'Drawer')[0]?.props.title, 'Archived tasks')
  assert.ok(view.find({ type: 'Text', text: 'Nothing is archived.' }))
  await view.dismiss({ type: 'Drawer' })
  await view.settled()

  for (const title of ['Old idea', 'Newer idea', 'Still here']) await engine.add(ROOT, { title }, owner)
  await engine.archive(ROOT, 't1', true, owner)
  advance(60_000)
  await engine.archive(ROOT, 't2', true, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'IconButton', label: 'Archived tasks' })
  await view.settled()
  assert.deepEqual(view.findAll({ type: 'ListItem' }).filter((item) => item.props.title !== 'Everything').map((item) => item.props.title), ['Newer idea', 'Old idea'])

  await view.press({ type: 'ListItem', label: 'Old idea' })
  await view.settled()
  assert.equal(nodes(view.tree(), 'Drawer')[0]?.props.title, 'Old idea')
  await assert.rejects(view.choose({ role: 'button', label: 'Actions for this task' }, 'Archive'), /Bring back from the archive/)
  await view.dismiss({ type: 'Drawer' })
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), true)
  assert.equal(nodes(view.tree(), 'Drawer')[0]?.props.title, 'Archived tasks')
  await view.dismiss({ type: 'Drawer' })
  await view.settled()
  assert.equal(view.valueOf({ type: 'Drawer' }), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('an archived task is brought back, or deleted for good behind the same dialog', async () => {
  const { engine, owner, view, fake } = await open()
  for (const title of ['Bring me back', 'Delete me for good']) await engine.add(ROOT, { title }, owner)
  await engine.archive(ROOT, 't1', true, owner)
  await engine.archive(ROOT, 't2', true, owner)
  await view.post('board.changed', {})
  await view.settled()
  await view.press({ type: 'IconButton', label: 'Archived tasks' })
  await view.settled()

  await view.choose({ type: 'ListItem', label: 'Bring me back' }, 'Bring back from the archive')
  await view.settled()
  assert.equal((await engine.get(ROOT, 't1')).archived, false)
  assert.equal(view.find({ type: 'ListItem', label: 'Bring me back' }), null)
  assert.ok(view.find({ type: 'BoardCard', label: 'Bring me back' }))

  await view.choose({ type: 'ListItem', label: 'Delete me for good' }, 'Delete for good…')
  await view.settled()
  await view.confirm({ role: 'dialog', label: 'Delete “Delete me for good” for good?' })
  await view.settled()
  assert.equal(fake.services.storage.peek('task.t2', ROOT), undefined)
  assert.ok(view.find({ type: 'Text', text: 'Nothing is archived.' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('board.archived answers the archived rows, the most recently changed first', async () => {
  const { fake, engine, owner, advance } = await setup()
  for (const title of ['A', 'B', 'C']) await engine.add(ROOT, { title }, owner)
  await engine.archive(ROOT, 't2', true, owner)
  advance(1000)
  await engine.archive(ROOT, 't1', true, owner)
  const answer = await fake.methods.read('board.archived', ws)
  assert.ok(answer.ok)
  assert.deepEqual((answer.result as Array<{ id: string }>).map((row) => row.id), ['t1', 't2'])
})
