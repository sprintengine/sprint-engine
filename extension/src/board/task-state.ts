// The task's drawer: which task it shows, the task as the worker last
// answered it, and what the person's actions in it do.
//
// Pressing a card opens the drawer for its task, and the panel reads that
// task with the worker's `task.detail`. It reads it again on every
// `board.changed`, so the drawer follows what agents and the board do to the
// task while it is open.

import { type AgentChoice, atom, host, read, set, update } from '@builddog/extension-sdk/components'

import type { StartInput, TaskDetail } from '../methods'
import { type Lane, type Task, type TaskRow, textMark } from '../model'
import { BODY_EDIT_MAX, type ChatTarget, drawable } from './detail'
import { agentSaving, call, isMine, moveTaskTo, refresh, report } from './state'

/**
 * True while the drawer lists the archived tasks. A task opened from the list
 * closes back to it. Kept for the workspace, so the panel opens as it was left.
 */
export const archiveOpen = atom('board.archive', false, { persist: 'workspace' })
/** The archived tasks, as the worker last answered them, or the worker's refusal. */
export const archived = atom<{ rows: TaskRow[] } | { error: string } | null>(null)
/**
 * The task that the drawer shows, by its id, or null while it is closed. Kept
 * for the workspace, so the panel opens as it was left; a task that is gone by
 * then closes the drawer when its read finds nothing.
 */
export const openTask = atom<string | null>('board.open', null, { persist: 'workspace' })
/** The task that the drawer shows, as the worker last answered it. */
export const detail = atom<{ id: string; detail: TaskDetail } | null>(null)
/** Why the worker could not answer the task that the drawer shows. */
export const detailError = atom<{ id: string; message: string } | null>(null)
/**
 * When the worker last answered the task, which is the "now" that the
 * drawer's start choices are worked out from. It changes only with a read, so
 * the earliest moment that the time field offers stays put between renders.
 */
export const readAt = atom(0)
/** A start at a set time that the person chose before choosing the time, for one task. */
export const startChoice = atom<{ id: string; choice: 'at' } | null>(null)
/**
 * The title and body that the person is editing in the drawer, for one task,
 * with the title that the edit started from, as the task held it, and the body
 * as the form started with it and its `textMark`. A body too long for the form
 * has neither, because it is never sent. `changed` names the fields that the
 * person had changed when a save was refused, because from then on they are
 * compared with newer text.
 */
export type Draft = {
  id: string
  title: string
  body: string
  titleWas: string
  bodyStart?: string
  bodyMark?: string
  changed?: { title?: true; body?: true }
}
export const editing = atom<Draft | null>('board.editing', null)
/** The note that the person is writing to send a task back from review. */
export const reply = atom<{ id: string; text: string } | null>('board.reply', null)
/**
 * The task that the delete dialog asks about, with its title as the dialog
 * shows it. A closed dialog keeps the last question, so that it closes with
 * the title that it opened with.
 */
export const deleting = atom<{ id: string; title: string; open: boolean; stopsChat: boolean } | null>(null)

/**
 * How many reads of the task, and changes to it, have started, and the newest
 * one drawn: an older answer that comes back late is dropped.
 */
let started = 0
let drawn = 0

/**
 * Draws the task that a change answered with, in the same order as the reads:
 * a read that started after the change and was drawn already is as new, so
 * the change's answer gives way to it.
 */
function drawChanged(id: string, number: number, task: Task): void {
  if (number <= drawn) return
  drawn = number
  update(detail, (now) => (now?.id === id ? { id, detail: { ...now.detail, task } } : now))
}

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
  set(readAt, Date.now())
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

/** The worker's push: the task that the drawer shows, or the archive, may have changed. */
export function heardDetail(payload: unknown): void {
  if (!isMine(payload)) return
  if (read(openTask)) void readDetail()
  if (read(archiveOpen)) void readArchived()
}

let archiveStarted = 0
let archiveDrawn = 0

/** Reads the archived tasks for the drawer's list. */
export async function readArchived(): Promise<void> {
  if (!read(archiveOpen)) return
  const number = ++archiveStarted
  const answer = await call('board.archived', {})
  if (number <= archiveDrawn) return
  archiveDrawn = number
  set(archived, answer.ok ? { rows: answer.result } : { error: answer.message })
}

/** Opens the drawer on the list of archived tasks. */
export function openArchive(): void {
  set(archiveOpen, true)
  void readArchived()
}

/**
 * The drawer's close: a task opened from the archive closes back to the
 * list, and the list closes the drawer. Each close is applied to the drawer as
 * it is now, so a late close does not close what the person opened since.
 */
export function closeDrawer(task: string | null): void {
  if (task !== null) closeTask(task)
  else set(archiveOpen, false)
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

// --- The owner's actions -------------------------------------------------------

/** A move from the drawer's menu or a card's: drawn at once, and saved as a drag is. */
export function moveTask(id: string, lane: Lane): void {
  moveTaskTo(id, lane)
}

/**
 * Done, for a task in review: it moves to Done, and the drawer closes because
 * the question is answered. The move is made only from review, so a late
 * press cannot finish a task that was sent back meanwhile.
 */
export function markDone(id: string): void {
  if (!moveTaskTo(id, 'done', 'in_review')) {
    report('This task is no longer in review, so it was not moved to Done.')
    void readDetail()
    return
  }
  closeTask(id)
}

/**
 * Sends a task back from review with the person's note. The worker adds the
 * note to the log and wakes the chat that holds the task when the board
 * started it. When the note could not reach a chat, a toast says why.
 */
export async function sendBack(id: string): Promise<void> {
  const note = read(reply)?.id === id ? (read(reply)?.text ?? '').trim() : ''
  if (!note) return
  const answer = await call('task.send-back', { id, note })
  if (!answer.ok) {
    // The task may have left review since the drawer read it: the drawer reads it again.
    report(`${answer.message} Your note was not sent, and it is not in the task’s log.`)
    void readDetail()
    void refresh()
    return
  }
  update(reply, (now) => (now?.id === id ? null : now))
  closeTask(id)
  if (!answer.result.delivered && answer.result.reason) report(answer.result.reason, 'neutral')
  void refresh()
}

export function writeReply(id: string, text: string): void {
  set(reply, { id, text: drawable(text) })
}

/** Archives a task, or brings it back. An archived task leaves the board, so its drawer closes. */
export async function archiveTask(id: string, archived: boolean): Promise<void> {
  const answer = await call('task.archive', { id, archived })
  if (!answer.ok) {
    report(answer.message)
    return
  }
  if (archived) closeTask(id)
  void refresh()
  void readDetail()
}

/**
 * Opens the drawer's form for the task's title and body. The form holds the
 * text as the drawer would draw it, so a character that JSON writes long never
 * reaches the render.
 */
export function startEdit(id: string, title: string, body: string): void {
  set(editing, draftOf(id, title, body))
}

/** A form that starts from the task's title and body. */
function draftOf(id: string, title: string, body: string): Draft {
  const fits = bodyFits(body)
  return { id, title: drawable(title), body: fits ? drawable(body) : '', titleWas: title, ...(fits ? { bodyStart: drawable(body), bodyMark: textMark(body) } : {}) }
}

/** Whether the form can edit a body: the most that BuildDog's text area holds. */
export const bodyFits = (body: string): boolean => body.length <= BODY_EDIT_MAX

export function editTitle(id: string, title: string): void {
  update(editing, (now) => (now?.id === id ? { ...now, title: drawable(title) } : now))
}

export function editBody(id: string, body: string): void {
  update(editing, (now) => (now?.id === id ? { ...now, body: drawable(body) } : now))
}

export function cancelEdit(id: string): void {
  update(editing, (now) => (now?.id === id ? null : now))
}

/**
 * Saves the fields that the person changed, compared with the text that the
 * edit started from, so that a field that the person did not touch is never
 * sent and cannot overwrite a newer change. A body too long for the form is
 * never sent. When a field that the person changed was also changed
 * elsewhere meanwhile, the worker refuses the save: the form keeps the text,
 * and now starts from the task as it is, so a second Save replaces the change
 * on purpose.
 */
export async function saveEdit(id: string): Promise<void> {
  const draft = read(editing)
  const shown = read(detail)
  if (!draft || draft.id !== id || shown?.id !== id) return
  const title = draft.title.trim()
  if (!title) {
    report('A task needs a title.')
    return
  }
  const change: { title?: string; titleWas?: string; body?: string; bodyMark?: string } = {}
  const edited = editedIn(draft)
  if (edited.title) Object.assign(change, { title, titleWas: draft.titleWas })
  if (edited.body) Object.assign(change, { body: draft.body, bodyMark: draft.bodyMark })
  if (change.title !== undefined || change.body !== undefined) {
    const number = ++started
    const answer = await call('task.edit', { id, ...change })
    if (!answer.ok) {
      if (answer.code === 'conflict') await restartEdit(id)
      report(answer.code === 'conflict' ? `${answer.message} Your text is still in the form: save again to replace the change, or cancel to see it.` : answer.message)
      void readDetail()
      return
    }
    drawChanged(id, number, answer.result)
  }
  cancelEdit(id)
  void refresh()
}

/** The fields that the person changed: those that differ from where the edit started, and those marked when a save was refused. */
function editedIn(draft: Draft): { title: boolean; body: boolean } {
  return {
    title: draft.changed?.title === true || draft.title.trim() !== drawable(draft.titleWas).trim(),
    body: draft.bodyMark !== undefined && (draft.changed?.body === true || draft.body !== draft.bodyStart),
  }
}

/**
 * After a refused save, the form starts from the task as it is now. A field
 * that the person changed keeps their text, and is marked so that the next
 * save sends it. A field that they did not touch takes the newer text, so
 * that the next save cannot put the old text back. A body that the person
 * changed stays in the form even when the newer body is too long for it,
 * because only its mark is kept.
 */
async function restartEdit(id: string): Promise<void> {
  const answer = await call('task.get', { id })
  if (!answer.ok) return
  const task = answer.result
  update(editing, (now) => {
    if (now?.id !== id) return now
    const edited = editedIn(now)
    return {
      ...draftOf(id, task.title, task.body),
      ...(edited.title ? { title: now.title } : {}),
      ...(edited.body ? { body: now.body, bodyStart: now.bodyStart, bodyMark: textMark(task.body) } : {}),
      ...(edited.title || edited.body ? { changed: { ...(edited.title ? { title: true } : {}), ...(edited.body ? { body: true } : {}) } } : {}),
    } as Draft
  })
}

/**
 * Asks, in a dialog, whether to delete a task for good. The dialog also says
 * when the delete stops a chat: one that the board started for the task, or
 * is starting, while the task is not Done and not archived.
 */
export function askDelete(task: Pick<TaskRow, 'id' | 'lane' | 'archived' | 'holder' | 'launch'>, title: string): void {
  const chat = task.holder?.ownChat === true || (task.launch !== undefined && task.launch.failed === undefined)
  set(deleting, { id: task.id, title, open: true, stopsChat: chat && task.lane !== 'done' && !task.archived })
}

/** Closes the delete dialog for one task, as it is now, so a late close does not close a newer question. */
export function closeDelete(id: string | null): void {
  update(deleting, (now) => (now?.id === id ? { ...now, open: false } : now))
}

/** True while a delete is on its way to the worker, so that a second press of the dialog's button does nothing. */
let deleteSent = false

/** Deletes the task that the dialog asks about. The worker archives it first when it is not archived yet. */
export async function confirmDelete(): Promise<void> {
  const asked = read(deleting)
  if (!asked?.open || deleteSent) return
  deleteSent = true
  let answer: Awaited<ReturnType<typeof call<'task.delete'>>>
  try {
    answer = await call('task.delete', { id: asked.id })
  } finally {
    deleteSent = false
  }
  closeDelete(asked.id)
  if (!answer.ok) {
    report(answer.message)
    void refresh()
    return
  }
  closeTask(asked.id)
  void refresh()
}

/**
 * The task's own agent, from the picker in its drawer. The effort that the
 * picker also reports is not kept, because the conversation service cannot
 * start a chat with one.
 */
export async function setTaskAgent(id: string, choice: AgentChoice): Promise<void> {
  const saving = { for: id, cli: choice.cli, ...(choice.model ? { model: choice.model } : {}) }
  set(agentSaving, saving)
  const number = ++started
  const answer = await call('task.set-agent', { id, cli: choice.cli, model: choice.model ?? null })
  if (answer.ok) drawChanged(id, number, answer.result)
  else report(answer.message)
  update(agentSaving, (now) => (now === saving ? null : now))
  void refresh()
}

/** The task gives up its own agent, and runs on the board's again. */
export async function useBoardAgent(id: string): Promise<void> {
  const number = ++started
  const answer = await call('task.set-agent', { id, cli: null, model: null })
  if (answer.ok) drawChanged(id, number, answer.result)
  else report(answer.message)
  void refresh()
}

/** The ways to start a task, as the drawer offers them: with no start of its own, so it follows the board, or one of the three starts. */
export type StartChoice = 'none' | 'now' | 'at' | 'reset'

/**
 * The person chose when a task starts. A start now or at the limit's reset is
 * saved at once; a start at a set time waits for the time; no start clears
 * the task's own start. A task in Triage moves to Ready once its start is
 * saved, because only a Ready task starts.
 */
export function chooseStart(id: string, choice: StartChoice): void {
  if (choice === 'at') {
    set(startChoice, { id, choice })
    return
  }
  update(startChoice, (now) => (now?.id === id ? null : now))
  void saveStart(id, choice === 'none' ? null : { kind: choice })
}

/** The time field: a moment saves a start at it, and clearing it clears the start. */
export function chooseStartTime(id: string, at: number | null): void {
  if (at === null) {
    void saveStart(id, null)
    return
  }
  void saveStart(id, { kind: 'at', at })
}

async function saveStart(id: string, start: StartInput): Promise<void> {
  const number = ++started
  const answer = await call('task.set-start', { id, start })
  if (!answer.ok) {
    report(answer.message)
    return
  }
  drawChanged(id, number, answer.result)
  if (start !== null && answer.result.lane === 'triage') moveTaskTo(id, 'ready')
  void refresh()
}
