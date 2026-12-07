// The task's drawer, opened from the board as the person opens it, against the
// real worker on the SDK's fake host.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mountPanel, type PanelTreeNode } from '@builddog/extension-sdk/testing'

import { bodyToDraw, chatTarget, linksOf, NOTES_SHOWN, notesOf } from '../extension/src/board/detail'
import type { TaskDetail } from '../extension/src/methods'
import type { Task } from '../extension/src/model'
import * as panel from '../extension/src/panel'
import { asChat, ROOT, setup } from './harness'
import { manifest } from './manifest'

const ws = { workspaceId: 'ws-app' }

async function open(options: Parameters<typeof setup>[0] = {}) {
  const board = await setup(options)
  const view = await mountPanel(panel, { manifest, main: board.fake, panelId: 'board', workspaceId: 'ws-app' })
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
