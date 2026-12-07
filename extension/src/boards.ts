// Which board a call is about.
//
// A board belongs to a project. A call names a workspace (a surface passes the
// one it was opened in, and a tool call's metadata carries the calling chat's),
// and BuildDog's workspace context answers that workspace's folder. A chat
// started in a worktree works on the same board as the person's own checkout.
//
// The SDK does not say which project a workspace belongs to, and a worktree's
// workspace may report the worktree's own folder. BuildDog's storage keeps one
// store per project whichever checkout asks, so the board must name the
// project the same way, or the board's lock would not cover two chats in two
// checkouts of one project. `projectRootOf` follows a worktree's `.git` file
// to its main checkout, as BuildDog does for its store.
//
// The extension also keeps, in its global store, the list of boards it has
// seen, so that a merged pull request and the start-up check can reach every
// board without a window open.

import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import type { ModuleStorageService, WorkspaceContextService } from '@builddog/extension-sdk'

import { OpError } from './errors'
import { StoreError } from './store'

const BOARDS_KEY = 'boards'

export type Boards = {
  /** The board (its project folder) for a workspace. */
  rootFor(workspaceId: string): Promise<string>
  /** The board for a tool call, from its workspace, or the only open project when the call names none. */
  rootForCall(workspaceId: string | undefined): Promise<string>
  /** Every board this extension has seen. */
  all(): Promise<string[]>
  /** An open workspace of the board's project, preferring `hint` while it is still open. */
  workspaceFor(root: string, hint: string | undefined): Promise<string | null>
}

/** The main checkout of the project a folder is in: the folder itself unless it is a git worktree. */
export function projectRootOf(folder: string): string {
  const gitPath = join(folder, '.git')
  try {
    if (!lstatSync(gitPath).isFile()) return folder
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!pointer?.[1]) return folder
    const gitDir = resolve(folder, pointer[1])
    const common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim())
    return basename(common) === '.git' ? dirname(common) : common
  } catch {
    return folder
  }
}

export function createBoards(
  storage: ModuleStorageService,
  workspaces: WorkspaceContextService | undefined,
  projectOf: (folder: string) => string = projectRootOf,
): Boards {
  // One read for every caller: two calls side by side must share one set, or
  // the second one's write would drop the first one's board.
  let known: Promise<Set<string>> | null = null

  const load = (): Promise<Set<string>> => {
    known ??= (async () => {
      const result = await storage.get({ key: BOARDS_KEY })
      if (!result.ok) {
        known = null
        throw new StoreError(result.code, `The list of boards could not be read: ${result.message}`)
      }
      const value = result.found ? (result.value as { roots?: unknown }) : undefined
      const roots = Array.isArray(value?.roots) ? value.roots.filter((root): root is string => typeof root === 'string') : []
      return new Set(roots)
    })()
    return known
  }

  const remember = async (root: string): Promise<void> => {
    const roots = await load()
    if (roots.has(root)) return
    roots.add(root)
    const saved = await storage.set({ key: BOARDS_KEY, value: { roots: [...roots] } })
    if (!saved.ok) {
      // Forget it again, so that the next call tries to save it once more.
      roots.delete(root)
      throw new StoreError(saved.code, `The board could not be remembered: ${saved.message}`)
    }
  }

  const context = (): WorkspaceContextService => {
    if (!workspaces) throw new OpError('unavailable', 'This BuildDog does not tell extensions about its workspaces.')
    return workspaces
  }

  const rootFor = async (workspaceId: string): Promise<string> => {
    const view = await context().get(workspaceId)
    if (!view) {
      throw new OpError('unavailable', 'BuildDog does not know that workspace yet. Try again in a moment.')
    }
    if (!view.folderPath) throw new OpError('not_allowed', 'This workspace has no project folder, so it has no board.')
    const root = projectOf(view.folderPath)
    await remember(root)
    return root
  }

  return {
    rootFor,
    async rootForCall(workspaceId) {
      if (workspaceId) return rootFor(workspaceId)
      const open = await context().list()
      const roots = [...new Set(open.map((entry) => entry.folderPath).filter((path): path is string => !!path).map(projectOf))]
      if (roots.length === 1) {
        await remember(roots[0] as string)
        return roots[0] as string
      }
      throw new OpError(
        'not_allowed',
        'This call does not say which project it is for. Call the tool from a chat in BuildDog, in the project whose board you mean.',
      )
    },
    async all() {
      return [...(await load())]
    },
    async workspaceFor(root, hint) {
      const service = context()
      if (hint) {
        const view = await service.get(hint)
        if (view?.folderPath && projectOf(view.folderPath) === root) return hint
      }
      const open = await service.list()
      // The main checkout's own workspace first, then any worktree of it.
      const exact = open.find((entry) => entry.folderPath === root)
      return exact?.id ?? open.find((entry) => entry.folderPath && projectOf(entry.folderPath) === root)?.id ?? null
    },
  }
}
