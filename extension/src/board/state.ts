// The board panel's state, and what the person's actions do to it.
//
// The panel draws from its own state at once and lets the worker catch up.
// `snapshot` is the board as the worker last answered it. A move or an add
// that the worker has not confirmed yet stays in `pendingMoves` or
// `pendingAdds` and is drawn on top of the snapshot, so a card stays where
// the person put it while the worker saves it, and while a read that started
// before the save comes back. When the worker pushes `board.changed`, the
// panel reads the board again and drops what the new read already shows.

import { atom, derived, host, read, set, update, worker } from '@builddog/extension-sdk/components'
import type { AgentChoice, BoardMove } from '@builddog/extension-sdk/components'

import type { BoardView, SprintMethods } from '../methods'
import { LANES, type Lane, type TaskRow } from '../model'
import { addIsIn, cardsToDraw, drawnLanes, type Lanes, type PendingAdd, type PendingMove, placeAmongAll } from './view'

type Answer<R> = { ok: true; result: R } | { ok: false; code: string; message: string }
type Params<M extends keyof SprintMethods> = Omit<SprintMethods[M]['params'], 'workspaceId'>

/** The workspace the panel is open in, set by `setup`. */
let workspaceId: string | null = null
export const openIn = (id: string | null): void => {
  workspaceId = id
}
export const workspace = (): string | null => workspaceId

export const snapshot = atom<BoardView | null>(null)
export const loadError = atom<string | null>(null)
export const pendingMoves = atom<PendingMove[]>([])
export const pendingAdds = atom<PendingAdd[]>([])
/** The switch's value while the worker saves it. */
export const pickUpSaving = atom<boolean | null>(null)
/** The worker's answer when it refused to change the switch. */
export const pickUpRefusal = atom<string | null>(null)
/**
 * An agent that the person chose in a picker, while the worker saves it: for
 * the board, or for one task by its id. The picker shows it meanwhile, so it
 * does not flick back to the old choice before the worker answers.
 */
export const agentSaving = atom<{ for: string; cli: string; model?: string } | null>(null)
/** The feature that the board shows, or null for every feature. Keyed, so a development reload keeps it. */
export const featureFilter = atom<string | null>('board.feature', null)
export const taskDraft = atom('board.taskDraft', '')
/** The adds that this panel made since it opened: their tokens, and the ids that the worker gave their tasks. */
export const addedHere = atom<{ tokens: string[]; ids: string[] }>({ tokens: [], ids: [] })

/** Whether this panel added the task since it opened, so that a lane that is cut still draws it. */
export function isAddedHere(row: TaskRow): boolean {
  const added = read(addedHere)
  return row.id.startsWith('adding-') || added.ids.includes(row.id) || (row.addToken !== undefined && added.tokens.includes(row.addToken))
}
export const featureDraft = atom('board.featureDraft', '')

/** The lanes as drawn: the worker's board with the panel's unconfirmed moves and adds on top. */
export const lanes = derived<Lanes | null>(() => {
  const view = read(snapshot)
  return view ? drawnLanes(view, read(pendingMoves), read(pendingAdds)) : null
})

/** The feature that the board shows, once it is known to exist; null while it shows every feature. */
export function shownFeature(): string | null {
  const id = read(featureFilter)
  const view = read(snapshot)
  if (!id || !view) return null
  return view.features.some((feature) => feature.id === id && !feature.archived) ? id : null
}

export const isShown = (row: TaskRow, feature: string | null): boolean => feature === null || row.featureId === feature

/** The worker's methods that read; the rest operate. */
const READS: ReadonlySet<keyof SprintMethods> = new Set<keyof SprintMethods>([
  'board.get',
  'board.archived',
  'task.get',
  'task.detail',
  'feature.list',
  'settings.get',
])

export async function call<M extends keyof SprintMethods>(method: M, params: Params<M>): Promise<Answer<SprintMethods[M]['result']>> {
  if (!workspaceId) return { ok: false, code: 'invalid', message: 'Open this panel in a project to see its board.' }
  const ask = READS.has(method) ? worker.read : worker.operate
  try {
    return (await ask(method, { ...params, workspaceId })) as Answer<SprintMethods[M]['result']>
  } catch (error) {
    const failure = error as { code?: string; message?: string }
    return { ok: false, code: failure.code ?? 'unavailable', message: failure.message ?? String(error) }
  }
}

/** Says a refusal in a toast, which is where BuildDog puts what went wrong with an action. */
export function report(message: string, tone: 'error' | 'warn' | 'neutral' = 'error'): void {
  host.call('toast', { tone, message }).catch(() => set(loadError, message))
}

// --- Reading the board -------------------------------------------------------

/** How many reads have started, and the newest one drawn: an older read that comes back late is dropped. */
let started = 0
let drawn = 0

export async function refresh(): Promise<void> {
  if (!workspaceId) return
  const number = ++started
  const answer = await call('board.get', {})
  if (number <= drawn) return
  drawn = number
  if (!answer.ok) {
    set(loadError, answer.message)
    return
  }
  set(loadError, null)
  set(snapshot, answer.result)
  // A read that started after the worker answered a move shows that move.
  const unseen = <T extends { settledAt?: number }>(list: T[]) => list.filter((each) => each.settledAt === undefined || number <= each.settledAt)
  update(pendingMoves, unseen)
  // An add is done with once the board holds its task, found by identity rather than by title.
  update(pendingAdds, (list) => unseen(list).filter((add) => !addIsIn(answer.result, add)))
}

/** Whether a push of the worker's is for this panel's board: a push for another project's board is not. */
export function isMine(payload: unknown): boolean {
  const board = (payload as { board?: unknown } | undefined)?.board
  const mine = read(snapshot)?.board
  return mine === undefined || board === undefined || board === mine
}

/** The worker's push: the board changed. */
export function heard(payload: unknown): void {
  if (isMine(payload)) void refresh()
}

// --- Moving a card -----------------------------------------------------------

let moveSeq = 0
/** Moves reach the worker one at a time and in order, so that each lands where the person saw it land. */
let moving: Promise<void> = Promise.resolve()

/**
 * The board's `onMove`. Two moves can arrive before the panel draws again, so
 * the move is applied to the pending moves as they are now, inside `update`,
 * and the card is found by its id rather than by `fromLaneId`.
 */
export function moveCard(move: BoardMove): void {
  placeCard(move)
}

/**
 * A move as `moveCard` makes it, which `from` limits to a task that the panel
 * still draws in that lane. True when the move was made.
 */
function placeCard(move: BoardMove, from?: Lane): boolean {
  const view = read(snapshot)
  if (!view || !(LANES as readonly string[]).includes(move.toLaneId)) return false
  const lane = move.toLaneId as Lane
  const feature = shownFeature()
  let sent: PendingMove | null = null
  update(pendingMoves, (old) => {
    const now = drawnLanes(view, old, read(pendingAdds))
    const holder = LANES.find((each) => now[each].some((row) => row.id === move.cardId))
    if (!holder || (from !== undefined && holder !== from)) return old
    // Done is drawn newest first, so a card moved into it goes on top, and
    // a move within it has no place to keep.
    if (lane === 'done') {
      if (holder === 'done') return old
      const newest = Math.max(0, ...now.done.map((row) => row.laneSince ?? 0))
      sent = { seq: ++moveSeq, id: move.cardId, lane, at: Math.max(Date.now(), newest + 1), ...(from ? { from } : {}) }
      return [...old, sent]
    }
    const drawn = new Set(cardsToDraw(lane, now[lane].filter((row) => isShown(row, feature)), isAddedHere).rows.map((row) => row.id))
    const index = placeAmongAll(now, move.cardId, lane, move.index, (row) => drawn.has(row.id))
    if (index === null) return old
    sent = { seq: ++moveSeq, id: move.cardId, lane, index, at: Date.now(), ...(from ? { from } : {}) }
    return [...old, sent]
  })
  if (!sent) return false
  send(sent)
  return true
}

/**
 * A move from a menu: the task goes to the end of the lane, or to the top of
 * Done, as a drag past the last card would put it. It takes the same path as
 * a drag, so it is applied to the pending moves as they are now. A move that
 * only makes sense from one lane, such as Done for a task in review, names
 * it in `only`: the panel does not make it once the task has left that lane,
 * and the worker refuses it when the task left it before the move arrived.
 */
export function moveTaskTo(id: string, lane: Lane, only?: Lane): boolean {
  const now = read(lanes)
  const from = now ? LANES.find((each) => now[each].some((row) => row.id === id)) : undefined
  if (!from || from === lane) return false
  return placeCard({ cardId: id, fromLaneId: from, toLaneId: lane, index: Number.MAX_SAFE_INTEGER }, only)
}

function send(move: PendingMove): void {
  moving = moving.then(async () => {
    // A move dropped after an earlier one was refused is never sent.
    if (!read(pendingMoves).some((each) => each.seq === move.seq)) return
    const answer = await call('task.move', {
      id: move.id,
      lane: move.lane,
      ...(move.index === undefined ? {} : { index: move.index }),
      ...(move.from ? { from: move.from } : {}),
    })
    if (answer.ok) {
      update(pendingMoves, (list) => list.map((each) => (each.seq === move.seq ? { ...each, settledAt: started } : each)))
    } else {
      // Every move still queued was worked out as if this one had been
      // saved, so none of them is sent: the board is read again, and the
      // person sees where the cards really are, with one toast.
      update(pendingMoves, (list) => list.filter((each) => each.settledAt !== undefined))
      report(answer.message)
    }
    void refresh()
  })
}

// --- Adding --------------------------------------------------------------------

let addSeq = 0
/** Makes this run's add tokens differ from another run's, and from another window's. */
const runId = Math.random().toString(36).slice(2, 10)

/** The quick-add field in Triage: the task is drawn at once, with the feature that the board shows. */
export function addTask(title: string): void {
  const text = title.trim()
  if (!text) return
  const feature = shownFeature()
  const token = `${runId}-${++addSeq}`
  const add: PendingAdd = { id: `adding-${token}`, token, title: text, ...(feature ? { featureId: feature } : {}) }
  update(pendingAdds, (old) => [...old, add])
  update(addedHere, (old) => ({ ...old, tokens: [...old.tokens, token] }))
  set(taskDraft, '')
  void call('task.add', { title: text, token, ...(feature ? { feature } : {}) }).then((answer) => {
    if (answer.ok) {
      const taskId = answer.result.id
      update(addedHere, (old) => ({ ...old, ids: [...old.ids, taskId] }))
      update(pendingAdds, (list) => list.map((each) => (each.id === add.id ? { ...each, taskId, settledAt: started } : each)))
    } else {
      update(pendingAdds, (list) => list.filter((each) => each.id !== add.id))
      if (!read(taskDraft)) set(taskDraft, text)
      report(answer.message)
    }
    void refresh()
  })
}

/** Adds a feature by its name and shows it, so that the next quick add belongs to it. */
export async function addFeature(name: string): Promise<void> {
  const text = name.trim()
  if (!text) return
  set(featureDraft, '')
  const answer = await call('feature.add', { name: text })
  if (!answer.ok) {
    if (!read(featureDraft)) set(featureDraft, text)
    report(answer.message)
    return
  }
  await refresh()
  set(featureFilter, answer.result.id)
}

// --- The switch ------------------------------------------------------------------

/** Turns pick-up on or off. The worker refuses to turn it on without a default CLI, and says why. */
export async function setPickUp(on: boolean): Promise<void> {
  set(pickUpSaving, on)
  set(pickUpRefusal, null)
  const answer = await call('settings.set', { pickUpReady: on })
  if (answer.ok) update(snapshot, (view) => (view ? { ...view, settings: answer.result } : view))
  else set(pickUpRefusal, answer.message)
  set(pickUpSaving, null)
  void refresh()
}

/**
 * The board's agent, from the picker in the header: the CLI and model that a
 * task without its own runs on. The effort that the picker also reports is
 * not kept, because the conversation service cannot start a chat with one.
 */
export async function setBoardAgent(choice: AgentChoice): Promise<void> {
  const saving = { for: 'board', cli: choice.cli, ...(choice.model ? { model: choice.model } : {}) }
  set(agentSaving, saving)
  const answer = await call('settings.set', { cli: choice.cli, model: choice.model ?? null })
  if (answer.ok) update(snapshot, (view) => (view ? { ...view, settings: answer.result } : view))
  else report(answer.message)
  update(agentSaving, (now) => (now === saving ? null : now))
  void refresh()
}

export function showFeature(id: string | null): void {
  set(featureFilter, id)
}
