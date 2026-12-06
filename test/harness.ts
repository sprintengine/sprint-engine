// One worker against the SDK's fake host, with a clock the test moves and the
// stand-in sources the test drives, for the tests of what the board does by
// itself.

import type { McpConnectionMetadata, McpToolResult } from '@builddog/extension-sdk'
import { createFakeMainHost } from '@builddog/extension-sdk/testing'

import { createWorker } from '../extension/src/main'
import { fakeLimits, fakePullRequests } from './doubles'
import { manifest } from './manifest'

export const ROOT = '/Users/dev/projects/app'

export async function setup(options: { limitClis?: string[] } = {}) {
  let clock = Date.UTC(2026, 11, 7, 9, 0)
  const fake = createFakeMainHost({
    manifest,
    workspaces: [{ id: 'ws-app', name: 'App', folderPath: ROOT, mode: 'standard' }],
    now: () => clock,
  })
  // A chat in a worktree needs a git repository.
  fake.services.workspaces.setGitInfo('ws-app', { branch: 'main', remotes: [] })
  const pullRequests = fakePullRequests()
  const limits = fakeLimits(options.limitClis)
  const worker = createWorker(fake.host, {
    now: () => clock,
    ticking: false,
    timezone: 'UTC',
    sources: { pullRequests, limits },
    // The fake puts a chat's worktree at `<project>-worktrees/<name>`.
    projectOf: (folder) => folder.replace(/-worktrees\/[^/]+$/, ''),
  })
  // The board's surface was opened once, which registers the board.
  await worker.boards.rootFor('ws-app')
  await worker.engine.rememberHome(ROOT, 'ws-app', true)
  return {
    fake,
    worker,
    engine: worker.engine,
    owner: { kind: 'owner' } as const,
    settled: () => worker.launcher.settled(),
    pullRequests,
    limits,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
    chats: () => fake.services.conversations.all(),
  }
}

export const textOf = (result: McpToolResult): string =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')

export const asChat = (ref: { workspaceId: string; agentId: string }, cliId = 'claude-code'): McpConnectionMetadata => ({
  kind: 'studio-agent',
  verified: true,
  cliId,
  ...ref,
})
