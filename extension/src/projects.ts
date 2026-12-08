// Which project a workspace, a call or a viewer of the board is about.
//
// The board is one for the server and holds every project's tasks, and each
// task names its project by the folder of the project's main checkout. A call
// names a workspace (a tool call's metadata carries the calling chat's, and a
// viewer of the board has the one whose pane shows it), and BuildDog's
// workspace context answers that workspace's folder. A chat started in a
// worktree works on the same project as the person's own checkout.
//
// The SDK does not say which project a workspace belongs to, and a worktree's
// workspace may report the worktree's own folder. `projectRootOf` follows a
// worktree's `.git` file to its main checkout, as BuildDog does for its store.
//
// The extension also keeps, in its global store, the list of projects that it
// has seen, so that the board's filter can offer a project with no tasks yet.

import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import type { ModuleStorageService, WorkspaceContextService } from '@builddog/extension-sdk'

import { OpError } from './errors'
import { StoreError } from './store'

const PROJECTS_KEY = 'projects'

export type Projects = {
  /** The project (the folder of its main checkout) of a workspace. */
  projectFor(workspaceId: string): Promise<string>
  /** The project of a tool call, from its workspace, or the only open project when the call names none. */
  projectForCall(workspaceId: string | undefined): Promise<string>
  /** Every project this extension has seen. */
  all(): Promise<string[]>
  /** An open workspace of a project, preferring `hint` while it is still open. */
  workspaceFor(project: string, hint: string | undefined): Promise<string | null>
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

export function createProjects(
  storage: ModuleStorageService,
  workspaces: WorkspaceContextService | undefined,
  projectOf: (folder: string) => string = projectRootOf,
): Projects {
  // One read for every caller: two calls side by side must share one set, or
  // the second one's write would drop the first one's board.
  let known: Promise<Set<string>> | null = null

  const load = (): Promise<Set<string>> => {
    known ??= (async () => {
      const result = await storage.get({ key: PROJECTS_KEY })
      if (!result.ok) {
        known = null
        throw new StoreError(result.code, `The list of projects could not be read: ${result.message}`)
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
    const saved = await storage.set({ key: PROJECTS_KEY, value: { roots: [...roots] } })
    if (!saved.ok) {
      // Forget it again, so that the next call tries to save it once more.
      roots.delete(root)
      throw new StoreError(saved.code, `The project could not be remembered: ${saved.message}`)
    }
  }

  const context = (): WorkspaceContextService => {
    if (!workspaces) throw new OpError('unavailable', 'This BuildDog does not tell extensions about its workspaces.')
    return workspaces
  }

  const projectFor = async (workspaceId: string): Promise<string> => {
    const view = await context().get(workspaceId)
    if (!view) {
      throw new OpError('unavailable', 'BuildDog does not know that workspace yet. Try again in a moment.')
    }
    if (!view.folderPath) throw new OpError('not_allowed', 'This workspace has no project folder, so it has no tasks on the board.')
    const project = projectOf(view.folderPath)
    await remember(project)
    return project
  }

  return {
    projectFor,
    async projectForCall(workspaceId) {
      if (workspaceId) return projectFor(workspaceId)
      const open = await context().list()
      const roots = [...new Set(open.map((entry) => entry.folderPath).filter((path): path is string => !!path).map(projectOf))]
      if (roots.length === 1) {
        await remember(roots[0] as string)
        return roots[0] as string
      }
      throw new OpError(
        'not_allowed',
        'This call does not say which project it is for. Call the tool from a chat in BuildDog, in the project that you mean.',
      )
    },
    async all() {
      return [...(await load())]
    },
    async workspaceFor(project, hint) {
      const service = context()
      if (hint) {
        const view = await service.get(hint)
        if (view?.folderPath && projectOf(view.folderPath) === project) return hint
      }
      const open = await service.list()
      // The main checkout's own workspace first, then any worktree of it.
      const exact = open.find((entry) => entry.folderPath === project)
      return exact?.id ?? open.find((entry) => entry.folderPath && projectOf(entry.folderPath) === project)?.id ?? null
    },
  }
}
