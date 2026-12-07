// The board panel, drawn with BuildDog's own components. It reads the board
// through the worker's `board.get` method when it opens, and again each time
// the worker pushes `board.changed`; between the two it draws the person's
// moves and adds from its own state (see board/state.ts).
//
// The layout is a row: the features, then the board. Pressing a card opens
// the task's drawer over them (see board/drawer.tsx).

import { Box, Callout, EmptyState, type PanelContext, Spinner, Stack, Text, read, worker } from '@builddog/extension-sdk/components'

import { DeleteDialog, TaskDrawer } from './board/drawer'
import { FeatureList } from './board/features'
import { BoardHeader } from './board/header'
import { TaskBoard } from './board/lanes'
import { heard, lanes, loadError, openIn, refresh, shownFeature, snapshot, workspace } from './board/state'
import { heardDetail, readArchived, readDetail } from './board/task-state'
import { LANES } from './model'

export function setup(ctx: PanelContext) {
  openIn(ctx.panel.workspaceId ?? null)
  ctx.subscriptions.push(worker.on('board.changed', heard))
  ctx.subscriptions.push(worker.on('board.changed', heardDetail))
  void refresh()
  // A development reload keeps the drawer open, so what it shows is read again.
  void readDetail()
  void readArchived()
}

export default function SprintBoard() {
  if (!workspace()) return <EmptyState icon="check" title="Open this panel in a project to see its board." />
  const view = read(snapshot)
  const drawn = read(lanes)
  const error = read(loadError)
  if (!view || !drawn) {
    if (error) {
      return (
        <Callout tone="danger" title="The board could not be read.">
          <Text>{error}</Text>
        </Callout>
      )
    }
    return <Spinner label="Reading the board" />
  }
  const shown = shownFeature()
  return (
    <Stack gap="md">
      <BoardHeader view={view} />
      {error ? <Text tone="danger">{error}</Text> : null}
      <Box direction="row" gap="md" align="start">
        <Box width={240} shrink={false}>
          <FeatureList view={view} rows={LANES.flatMap((lane) => drawn[lane])} shown={shown} />
        </Box>
        <Box grow minWidth={0}>
          <TaskBoard view={view} lanes={drawn} shown={shown} />
        </Box>
      </Box>
      <TaskDrawer view={view} />
      <DeleteDialog />
    </Stack>
  )
}
