// The board's header: its name and project, and the switch that lets agents
// pick up Ready tasks by themselves.

import { Heading, Row, Stack, Switch, Text, read } from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { pickUpRefusal, pickUpSaving, setPickUp } from './state'

export function BoardHeader({ view }: { view: BoardView }) {
  const saving = read(pickUpSaving)
  const refusal = read(pickUpRefusal)
  const { pickUpReady, maxAgents } = view.settings
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="md" wrap>
        <Row gap="sm" align="center">
          <Heading level={2}>Sprint Engine</Heading>
          <Text muted>{view.project}</Text>
        </Row>
        <Switch
          label={`Agents pick up ready tasks, ${maxAgents} at a time`}
          checked={saving ?? pickUpReady}
          onChange={(on) => setPickUp(on)}
        />
      </Row>
      {refusal ? <Text tone="warning">{refusal}</Text> : null}
    </Stack>
  )
}
