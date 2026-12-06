// A deliberately plain panel that lists the board, so the extension can be
// loaded and watched while the real board is drawn with BuildDog's own
// components. It reads the board through the worker's `board.get` method and
// reads it again on every `board.changed` event.

import type { ExtensionMount, ExtensionMountContext, ModuleCallAnswer } from '@builddog/extension-sdk'

import type { BoardView, SprintMethods } from './methods'

const STYLES = `
.sprint { box-sizing: border-box; height: 100%; overflow: auto; padding: 12px; color: var(--text-default); }
.sprint__lane { margin: 0 0 16px; }
.sprint__lane h2 { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
.sprint__lane ol { margin: 0; padding: 0; list-style: none; }
.sprint__task { padding: 4px 0; border-bottom: 1px solid var(--border-subtle); }
.sprint__aside { color: var(--text-muted); font-size: 12px; }
.sprint__empty { color: var(--text-muted); }
`

/** Reads the board the panel shows. Kept apart from drawing, so a test can call it. */
export async function loadBoard(studio: ExtensionMountContext): Promise<ModuleCallAnswer<SprintMethods['board.get']> | null> {
  const workspaceId = studio.surface.workspaceId
  if (!workspaceId) return null
  return studio.methods<SprintMethods>().read('board.get', { workspaceId })
}

/** The words beside a task: who holds it and what it asks. */
export function asideOf(task: BoardView['lanes'][number]['tasks'][number]): string {
  const parts: string[] = []
  if (task.holder) parts.push(task.holder.cliId ?? 'an agent')
  if (task.review) parts.push(task.review)
  if (task.limitWait) {
    parts.push(task.limitWait.until ? `waits for the limit to reset at ${new Date(task.limitWait.until).toLocaleTimeString()}` : 'waits for the limit to reset')
  }
  if (task.start?.kind === 'at') parts.push(`starts ${new Date(task.start.at).toLocaleString()}`)
  return parts.join(' · ')
}

function draw(view: HTMLElement, answer: Awaited<ReturnType<typeof loadBoard>>): void {
  const document = view.ownerDocument
  view.replaceChildren()
  if (!answer) {
    view.append(Object.assign(document.createElement('p'), { className: 'sprint__empty', textContent: 'Open this panel in a project to see its board.' }))
    return
  }
  if (!answer.ok) {
    view.append(Object.assign(document.createElement('p'), { className: 'sprint__empty', textContent: answer.message }))
    return
  }
  for (const lane of answer.result.lanes) {
    const section = document.createElement('section')
    section.className = 'sprint__lane'
    section.append(Object.assign(document.createElement('h2'), { textContent: `${lane.title} ${lane.tasks.length}` }))
    const list = document.createElement('ol')
    for (const task of lane.tasks) {
      const item = document.createElement('li')
      item.className = 'sprint__task'
      item.append(document.createTextNode(`${task.id} ${task.title}`))
      const aside = asideOf(task)
      if (aside) {
        item.append(document.createElement('br'), Object.assign(document.createElement('span'), { className: 'sprint__aside', textContent: aside }))
      }
      list.append(item)
    }
    section.append(list)
    view.append(section)
  }
}

export const mount: ExtensionMount = async (root, studio) => {
  const document = root.ownerDocument
  const style = document.createElement('style')
  style.textContent = STYLES
  document.head.append(style)
  const view = document.createElement('div')
  view.className = 'sprint'
  root.append(view)

  let board: string | null = null
  const refresh = async () => {
    const answer = await loadBoard(studio)
    if (answer?.ok) board = answer.result.board
    draw(view, answer)
  }
  await refresh()
  const off = studio.on('push', (event) => {
    if (event.topic !== 'board.changed') return
    const changed = (event.payload as { board?: string } | undefined)?.board
    if (board === null || changed === board) void refresh()
  })
  studio.ready()
  return () => {
    off.dispose?.()
    view.remove()
    style.remove()
  }
}
