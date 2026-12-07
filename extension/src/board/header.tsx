// The board's header: its name and project, and the switch that lets agents
// pick up Ready tasks by themselves.
//
// The worker refuses pick-up until the board has a default CLI, because it
// checks that CLI's plan limit before it starts a chat. The board's agent is
// chosen with BuildDog's agent picker, which the catalogue does not have yet,
// so until then a board without a CLI shows the switch off and disabled, and
// `BoardAgent` says why in the place where the picker will go.

import { Heading, Row, Stack, Switch, Text, read } from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { pickUpRefusal, pickUpSaving, setPickUp } from './state'

/** Where the board's agent picker will go. For now it only says, on a board without a CLI, why pick-up is off. */
function BoardAgent({ settings }: { settings: BoardView['settings'] }) {
  if (settings.cli) return null
  return <Text muted>The board’s agent cannot be chosen yet, so agents do not pick up tasks by themselves.</Text>
}

export function BoardHeader({ view }: { view: BoardView }) {
  const saving = read(pickUpSaving)
  const refusal = read(pickUpRefusal)
  const { pickUpReady, maxAgents, cli } = view.settings
  const label = `Agents pick up ready tasks, ${maxAgents} at a time`
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="md" wrap>
        <Row gap="sm" align="center">
          <Heading level={2}>Sprint Engine</Heading>
          <Text muted>{view.project}</Text>
        </Row>
        <Row gap="md" align="center" wrap>
          <BoardAgent settings={view.settings} />
          {cli ? (
            <Switch label={label} checked={saving ?? pickUpReady} onChange={(on) => setPickUp(on)} />
          ) : (
            <Switch label={label} checked={false} disabled />
          )}
        </Row>
      </Row>
      {refusal ? <Text tone="warning">{refusal}</Text> : null}
    </Stack>
  )
}
