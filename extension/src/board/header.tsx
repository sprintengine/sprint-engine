// The board's header: its name and project, the board's agent, the switch
// that lets agents pick up Ready tasks by themselves, and the button that
// lists the archived tasks in the drawer.
//
// The board's agent is chosen with BuildDog's own agent picker. It is the CLI
// and model that a task without its own runs on. The worker refuses pick-up
// until the board has a default CLI, because it checks that CLI's plan limit
// before it starts a chat. So a board without a CLI shows the switch off and
// disabled. Its picker then stands on the first runtime that BuildDog offers,
// which the board has not chosen, so a sentence beside it says what to do.

import { AgentPicker, Heading, IconButton, Row, Stack, Switch, Text, read } from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { agentSaving, pickUpRefusal, pickUpSaving, setBoardAgent, setPickUp } from './state'
import { openArchive } from './task-state'

/** The words beside the picker while the board has no agent. */
export const NO_BOARD_AGENT = 'Choose the board’s agent so that agents can pick up tasks.'

function BoardAgent({ settings }: { settings: BoardView['settings'] }) {
  const saving = read(agentSaving)
  const shown = saving?.for === 'board' ? saving : settings.cli ? { cli: settings.cli, ...(settings.model ? { model: settings.model } : {}) } : null
  return (
    <Row gap="sm" align="center">
      {shown ? null : <Text muted>{NO_BOARD_AGENT}</Text>}
      <AgentPicker label="Agent for the board’s tasks" {...(shown ?? {})} onChange={(choice) => setBoardAgent(choice)} />
    </Row>
  )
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
          <IconButton icon="lifecycle-archived" label="Archived tasks" variant="ghost" onPress={openArchive} />
        </Row>
      </Row>
      {refusal ? <Text tone="warning">{refusal}</Text> : null}
    </Stack>
  )
}
