// The task's drawer: which task it shows, the task as the worker last
// answered it, and what the person's actions in it do.
//
// Pressing a card opens the drawer for its task, and the panel reads that
// task with the worker's `task.detail`. It reads it again on every
// `board.changed`, so the drawer follows what agents and the board do to the
// task while it is open.

import { atom, host, read, set, update } from '@builddog/extension-sdk/components'

import type { TaskDetail } from '../methods'
import type { ChatTarget } from './detail'
import { call, isMine, report } from './state'

/** The task that the drawer shows, by its id, or null while it is closed. Keyed, so a development reload keeps it open. */
export const openTask = atom<string | null>('board.open', null)
/** The task that the drawer shows, as the worker last answered it. */
export const detail = atom<{ id: string; detail: TaskDetail } | null>(null)
/** Why the worker could not answer the task that the drawer shows. */
export const detailError = atom<{ id: string; message: string } | null>(null)

/** How many reads of the task have started, and the newest one drawn: an older read that comes back late is dropped. */
let started = 0
let drawn = 0

/** Reads the task that the drawer shows. */
export async function readDetail(): Promise<void> {
  const id = read(openTask)
  if (!id) return
  const number = ++started
  const answer = await call('task.detail', { id })
  if (number <= drawn) return
  drawn = number
  // The person may have closed the drawer, or opened another task, meanwhile.
  if (read(openTask) !== id) return
  if (!answer.ok) {
    // A task that is gone, deleted by another window for instance, has nothing to show.
    if (answer.code === 'not_found') closeTask(id)
    else set(detailError, { id, message: answer.message })
    return
  }
  set(detailError, null)
  set(detail, { id, detail: answer.result })
}

/** Pressing a card: the drawer opens for its task. */
export function openTaskDrawer(id: string): void {
  set(openTask, id)
  set(detailError, null)
  void readDetail()
}

/**
 * Closes the drawer of one task. The close is applied to the drawer as it is
 * now, so a close that arrives after the person opened another task does not
 * close that one.
 */
export function closeTask(id: string | null): void {
  update(openTask, (now) => (now === id ? null : now))
}

/** The worker's push: the task that the drawer shows may have changed. */
export function heardDetail(payload: unknown): void {
  if (read(openTask) && isMine(payload)) void readDetail()
}

/** Brings a chat forward in BuildDog's window. */
export async function focusChat(chat: ChatTarget): Promise<void> {
  try {
    const answer = await host.call('tabs.focus', { workspaceId: chat.workspaceId, kind: 'chat', id: chat.agentId })
    if (!answer.focused) report('BuildDog could not bring that chat forward. It may be open in another window, or no longer exist.', 'warn')
  } catch (error) {
    report((error as { message?: string }).message ?? String(error))
  }
}
