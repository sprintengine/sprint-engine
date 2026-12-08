// The board's records in the extension's module storage. There is one board
// for the server, so they live in the extension's global store, and each task
// and feature names its own project.
//
// Each task is one key (`task.t12`) and each feature is one key
// (`feature.f3`), so the number of tasks does not make any one of them larger.
// A task is kept under BuildDog's cap of 1 MB for one value by the caps on its
// body, its links and its log (see LIMITS). Beside them, `index` keeps a short
// row for every task that is not archived (title, lane, order, holder, links to
// pull requests), so listing the board reads one key and never a body. The
// index does grow with the board, and when it reaches the cap the board says
// that it is full. Archived rows are kept in `archived`, and `settings` holds
// the board's own settings.

import type { ModuleStorageService } from '@builddog/extension-sdk'

import {
  ARCHIVE_KEY,
  type BoardIndex,
  type BoardSettings,
  DEFAULT_SETTINGS,
  emptyIndex,
  type Feature,
  featureKey,
  INDEX_KEY,
  rowOf,
  SETTINGS_KEY,
  type Task,
  type TaskRow,
  taskKey,
} from './model'

/** A storage failure, said in words an agent or a person can act on. */
export class StoreError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export type BoardStore = {
  readIndex(): Promise<BoardIndex>
  writeIndex(index: BoardIndex): Promise<void>
  readTask(id: string): Promise<Task | null>
  readTasks(ids: readonly string[]): Promise<Task[]>
  /** The highest number of any task key in storage, whether the index knows it or not; 0 for none. */
  highestTask(): Promise<number>
  deleteTask(id: string): Promise<void>
  /** The highest number of any feature key in storage; 0 for none. */
  highestFeature(): Promise<number>
  /**
   * Compares the index with the task and feature keys in storage, and makes
   * it match: a row for every record, and no row without one. Changes `index`
   * in place, and answers whether it changed.
   */
  reconcile(index: BoardIndex): Promise<boolean>
  /** Writes the task, then its row in `index`, which it changes in place. */
  saveTask(index: BoardIndex, task: Task): Promise<void>
  readFeature(id: string): Promise<Feature | null>
  readFeatures(): Promise<Feature[]>
  writeFeature(feature: Feature): Promise<void>
  readSettings(): Promise<BoardSettings>
  writeSettings(settings: BoardSettings): Promise<void>
}

function fail(result: { ok: false; code: string; message: string }, what: string): never {
  throw new StoreError(result.code, `The board could not ${what}: ${result.message}`)
}

/** Whether a stored record names its project. A record from before the board was one for the server names none. */
export const hasProject = (record: { project?: unknown }): boolean => typeof record.project === 'string' && record.project.length > 0

export function createBoardStore(storage: ModuleStorageService, log: (message: string) => void = () => {}): BoardStore {
  // A record without a project is left out of the board, and said once.
  let toldUnplaced = false
  const unplaced = (what: string): void => {
    if (toldUnplaced) return
    toldUnplaced = true
    log(`Sprint Engine left ${what} out of the board, because it does not say which project it belongs to.`)
  }
  const placed = <T extends { id: string; project?: unknown }>(records: T[], what: string): T[] => {
    const kept = records.filter(hasProject)
    if (kept.length < records.length) unplaced(`${records.length - kept.length} ${what}`)
    return kept
  }
  const scope = {}

  const get = async (key: string): Promise<unknown> => {
    const result = await storage.get({ key, ...scope })
    if (!result.ok) fail(result, `read ${key}`)
    return result.found ? result.value : undefined
  }
  const set = async (key: string, value: unknown): Promise<void> => {
    const result = await storage.set({ key, value, ...scope })
    if (!result.ok) {
      if (result.code === 'value_too_large' && key === INDEX_KEY) {
        throw new StoreError('too_large', 'The board’s index is full. Archive tasks in Done to make room.')
      }
      if (result.code === 'value_too_large' && key === ARCHIVE_KEY) {
        throw new StoreError('too_large', 'The list of archived tasks is full. Delete archived tasks for good to make room.')
      }
      if (result.code === 'value_too_large') {
        throw new StoreError('too_large', `The record ${key} is too large to save. Shorten its body or start a new task.`)
      }
      fail(result, `save ${key}`)
    }
  }
  const getMany = async (keys: string[]): Promise<Record<string, unknown>> => {
    const values: Record<string, unknown> = {}
    for (let i = 0; i < keys.length; i += 1000) {
      const result = await storage.getMany({ keys: keys.slice(i, i + 1000), ...scope })
      if (!result.ok) fail(result, 'read its records')
      Object.assign(values, result.values)
    }
    return values
  }
  const listKeys = async (prefix: string): Promise<string[]> => {
    const result = await storage.list({ ...scope, prefix })
    if (!result.ok) fail(result, 'list its records')
    return result.keys.filter((key) => key.startsWith(prefix))
  }

  const highest = async (prefix: string): Promise<number> => {
    let top = 0
    for (const key of await listKeys(prefix)) {
      const number = Number(key.slice(prefix.length + 1))
      if (Number.isInteger(number) && number > top) top = number
    }
    return top
  }

  // Rebuilds the index from the task and feature keys, for a board whose index
  // was lost. Orders and counters are kept from the records themselves.
  const rebuild = async (): Promise<BoardIndex> => {
    const index = emptyIndex()
    const taskKeys = await listKeys('task.')
    const featureKeys = await listKeys('feature.')
    if (taskKeys.length === 0 && featureKeys.length === 0) return index
    const values = await getMany([...taskKeys, ...featureKeys])
    for (const key of taskKeys) {
      const task = values[key] as Task | undefined
      if (!task) continue
      // A task that is left out still keeps its id from being given again.
      index.nextTask = Math.max(index.nextTask, Number(task.id.slice(1)) + 1)
      if (hasProject(task)) index.rows.push(rowOf(task))
      else unplaced(`task ${task.id}`)
    }
    for (const key of featureKeys) {
      const feature = values[key] as Feature | undefined
      if (!feature) continue
      index.nextFeature = Math.max(index.nextFeature, Number(feature.id.slice(1)) + 1)
      if (hasProject(feature)) index.features.push({ id: feature.id, project: feature.project, name: feature.name, archived: feature.archived })
      else unplaced(`feature ${feature.id}`)
    }
    return index
  }

  // What the archive key holds, as this store last read or wrote it.
  let storedArchive: TaskRow[] = []
  const remember = (rows: TaskRow[]) => {
    storedArchive = rows
  }

  const writeMain = (index: BoardIndex) => set(INDEX_KEY, { ...index, rows: index.rows.filter((row) => !row.archived) })
  const writeArchive = async (rows: TaskRow[]) => {
    await set(ARCHIVE_KEY, { version: 1, rows })
    remember(rows)
  }

  // Writes the index's two keys. The key that gains a row is written first,
  // so that a write that fails between the two leaves a row in both keys,
  // which a read merges, and never in neither. The archive key is written
  // only when its rows changed.
  const writeBoth = async (index: BoardIndex) => {
    const archived = index.rows.filter((row) => row.archived)
    const changed = JSON.stringify(archived) !== JSON.stringify(storedArchive)
    const had = new Set(storedArchive.map((row) => row.id))
    const archiveGains = archived.some((row) => !had.has(row.id))
    if (changed && archiveGains) await writeArchive(archived)
    await writeMain(index)
    if (changed && !archiveGains) await writeArchive(archived)
  }

  return {
    // The index in memory holds every row. In storage, archived rows live in
    // their own key, so that the main index, which every list reads and every
    // change writes, holds only the board's live tasks.
    async readIndex() {
      const values = await getMany([INDEX_KEY, ARCHIVE_KEY])
      const value = values[INDEX_KEY] as BoardIndex | undefined
      if (!value || value.version !== 1 || !Array.isArray(value.rows)) return rebuild()
      const archived = (values[ARCHIVE_KEY] as { rows?: TaskRow[] } | undefined)?.rows ?? []
      remember(archived)
      const seen = new Set(value.rows.map((row) => row.id))
      const rows = placed([...value.rows, ...archived.filter((row) => !seen.has(row.id))], 'tasks')
      const features = placed(Array.isArray(value.features) ? value.features : [], 'features')
      return { ...value, rows, features }
    },
    async writeIndex(index) {
      await writeBoth(index)
    },
    async readTask(id) {
      return ((await get(taskKey(id))) as Task | undefined) ?? null
    },
    async readTasks(ids) {
      if (ids.length === 0) return []
      const values = await getMany(ids.map(taskKey))
      return ids.map((id) => values[taskKey(id)] as Task | undefined).filter((task): task is Task => task !== undefined)
    },
    async reconcile(index) {
      const taskKeys = new Set(await listKeys('task.'))
      const featureKeys = new Set(await listKeys('feature.'))
      const rows = index.rows.filter((row) => taskKeys.has(taskKey(row.id)))
      const features = index.features.filter((feature) => featureKeys.has(featureKey(feature.id)))
      let changed = rows.length !== index.rows.length || features.length !== index.features.length
      index.rows = rows
      index.features = features
      const knownTasks = new Set(rows.map((row) => taskKey(row.id)))
      const knownFeatures = new Set(features.map((feature) => featureKey(feature.id)))
      const missing = [...[...taskKeys].filter((key) => !knownTasks.has(key)), ...[...featureKeys].filter((key) => !knownFeatures.has(key))]
      if (missing.length === 0) return changed
      const values = await getMany(missing)
      for (const key of missing) {
        if (key.startsWith('task.')) {
          const task = values[key] as Task | undefined
          if (!task) continue
          index.nextTask = Math.max(index.nextTask, Number(task.id.slice(1)) + 1)
          if (!hasProject(task)) {
            unplaced(`task ${task.id}`)
            continue
          }
          index.rows.push(rowOf(task))
        } else {
          const feature = values[key] as Feature | undefined
          if (!feature) continue
          index.nextFeature = Math.max(index.nextFeature, Number(feature.id.slice(1)) + 1)
          if (!hasProject(feature)) {
            unplaced(`feature ${feature.id}`)
            continue
          }
          index.features.push({ id: feature.id, project: feature.project, name: feature.name, archived: feature.archived })
        }
        changed = true
      }
      return changed
    },
    highestTask: () => highest('task.'),
    highestFeature: () => highest('feature.'),
    async deleteTask(id) {
      const result = await storage.delete({ key: taskKey(id), ...scope })
      if (!result.ok) fail(result, `delete ${taskKey(id)}`)
    },
    async saveTask(index, task) {
      await set(taskKey(task.id), task)
      const row = rowOf(task)
      const at = index.rows.findIndex((existing) => existing.id === task.id)
      if (at === -1) index.rows.push(row)
      else index.rows[at] = row
      await writeBoth(index)
    },
    async readFeature(id) {
      return ((await get(featureKey(id))) as Feature | undefined) ?? null
    },
    async readFeatures() {
      const keys = await listKeys('feature.')
      const values = await getMany(keys)
      return keys.map((key) => values[key] as Feature | undefined).filter((f): f is Feature => f !== undefined)
    },
    async writeFeature(feature) {
      await set(featureKey(feature.id), feature)
    },
    async readSettings() {
      const value = (await get(SETTINGS_KEY)) as Partial<BoardSettings> | undefined
      return { ...DEFAULT_SETTINGS, ...(value ?? {}) }
    },
    async writeSettings(settings) {
      await set(SETTINGS_KEY, settings)
    },
  }
}
