// The board's records in the extension's module storage, per project.
//
// Each task is one key (`task.t12`) and each feature is one key
// (`feature.f3`), so a value never comes near the 1 MB cap however long the
// board grows. Beside them, `index` keeps a short row for every task (title,
// lane, order, holder, links to pull requests), so listing the board reads one
// key and never a body. `settings` holds the board's own settings.
//
// Workspace keys live in the project's store, which BuildDog keeps per project
// whichever checkout asks, so a chat working in a worktree reaches the same
// board as the main checkout.

import type { ModuleStorageService } from '@builddog/extension-sdk'

import {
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
  readonly root: string
  readIndex(): Promise<BoardIndex>
  writeIndex(index: BoardIndex): Promise<void>
  readTask(id: string): Promise<Task | null>
  readTasks(ids: readonly string[]): Promise<Task[]>
  /** The highest number of any task key in storage, whether the index knows it or not; 0 for none. */
  highestTask(): Promise<number>
  deleteTask(id: string): Promise<void>
  /** The highest number of any feature key in storage; 0 for none. */
  highestFeature(): Promise<number>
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

export function createBoardStore(storage: ModuleStorageService, root: string): BoardStore {
  const scope = { workspaceRoot: root }

  const get = async (key: string): Promise<unknown> => {
    const result = await storage.get({ key, ...scope })
    if (!result.ok) fail(result, `read ${key}`)
    return result.found ? result.value : undefined
  }
  const set = async (key: string, value: unknown): Promise<void> => {
    const result = await storage.set({ key, value, ...scope })
    if (!result.ok) {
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
      index.rows.push(rowOf(task))
      index.nextTask = Math.max(index.nextTask, Number(task.id.slice(1)) + 1)
    }
    for (const key of featureKeys) {
      const feature = values[key] as Feature | undefined
      if (!feature) continue
      index.features.push({ id: feature.id, name: feature.name, archived: feature.archived })
      index.nextFeature = Math.max(index.nextFeature, Number(feature.id.slice(1)) + 1)
    }
    return index
  }

  return {
    root,
    async readIndex() {
      const value = (await get(INDEX_KEY)) as BoardIndex | undefined
      if (value && value.version === 1 && Array.isArray(value.rows)) return value
      return rebuild()
    },
    async writeIndex(index) {
      await set(INDEX_KEY, index)
    },
    async readTask(id) {
      return ((await get(taskKey(id))) as Task | undefined) ?? null
    },
    async readTasks(ids) {
      if (ids.length === 0) return []
      const values = await getMany(ids.map(taskKey))
      return ids.map((id) => values[taskKey(id)] as Task | undefined).filter((task): task is Task => task !== undefined)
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
      await set(INDEX_KEY, index)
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
