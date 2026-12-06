// Which board a call is about.
//
// A board belongs to a project. A call names a workspace (a surface passes the
// one it was opened in, and a tool call's metadata carries the calling chat's),
// and BuildDog's workspace context answers that workspace's project folder.
// For a worktree it answers the project's main checkout, so a chat started in
// a worktree works on the same board as the person's own checkout.
//
// The extension also keeps, in its global store, the list of boards it has
// seen, so that a merged pull request and the start-up check can reach every
// board without a window open.

import type { ModuleStorageService, WorkspaceContextService } from '@builddog/extension-sdk'

import { OpError } from './errors'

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

export function createBoards(storage: ModuleStorageService, workspaces: WorkspaceContextService | undefined): Boards {
  let known: Set<string> | null = null

  const load = async (): Promise<Set<string>> => {
    if (known) return known
    const result = await storage.get({ key: BOARDS_KEY })
    const roots = result.ok && result.found && Array.isArray((result.value as { roots?: unknown })?.roots)
      ? ((result.value as { roots: unknown[] }).roots.filter((root) => typeof root === 'string') as string[])
      : []
    known = new Set(roots)
    return known
  }

  const remember = async (root: string): Promise<void> => {
    const roots = await load()
    if (roots.has(root)) return
    roots.add(root)
    await storage.set({ key: BOARDS_KEY, value: { roots: [...roots] } })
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
    await remember(view.folderPath)
    return view.folderPath
  }

  return {
    rootFor,
    async rootForCall(workspaceId) {
      if (workspaceId) return rootFor(workspaceId)
      const open = await context().list()
      const roots = [...new Set(open.map((entry) => entry.folderPath).filter((path): path is string => !!path))]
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
        if (view?.folderPath === root) return hint
      }
      const open = await service.list()
      return open.find((entry) => entry.folderPath === root)?.id ?? null
    },
  }
}
