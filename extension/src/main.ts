// The worker. BuildDog loads this file in a Node process of its own and calls
// `activate` with a `studio` for this extension.

import { getModuleStorage, type MainHost, WorkspaceContextToken } from '@builddog/extension-sdk'

import { createBoards } from './boards'
import { createEngine } from './engine'
import { createTools } from './tools'

export function activate(studio: MainHost): void {
  const storage = getModuleStorage(studio)
  const engine = createEngine({ storage, now: () => Date.now() })
  const boards = createBoards(storage, studio.getService(WorkspaceContextToken))

  studio.registerMcpTools(
    createTools({
      engine,
      boards,
      chatInfo: async () => ({ ownChat: false }),
      beforeTake: async () => {},
    }),
  )
}
