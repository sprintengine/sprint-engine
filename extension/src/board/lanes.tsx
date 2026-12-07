// The five lanes and their cards. A card moves by drag, or by Option and an
// arrow key (Alt off macOS); either way the board's onMove hears it once, and
// the panel applies it to its own state before the worker saves it. The owner
// may move a task to any lane, Done included. Triage's foot adds a task.
// Pressing a card opens the task's drawer, and the card stays selected while
// its drawer is open.

import {
  AgentIcon,
  Board,
  BoardCard,
  Icon,
  Input,
  Lane,
  LaneFoot,
  Menu,
  MenuItem,
  RelativeTime,
  Stack,
  Text,
  env,
  read,
  set,
} from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { LANE_TITLES, LANES, type TaskRow } from '../model'
import { addTask, isAddedHere, isShown, moveCard, taskDraft } from './state'
import { archiveTask, askDelete, moveTask, openTask, openTaskDrawer } from './task-state'
import { type CardContext, cardsToDraw, cardTitle, type FooterPart, footerOf, hiddenWords, LANE_LOOK, type Lanes, supportingLine } from './view'

function Part({ part }: { part: FooterPart }) {
  switch (part.kind) {
    case 'agent':
      return <AgentIcon cli={part.cli} {...(part.model ? { model: part.model } : {})} />
    case 'working':
      return <Icon name="lifecycle-in-progress" tone="accent" label={part.label} />
    case 'pull-request':
      return <Icon name={part.merged ? 'pull-request-merged' : 'pull-request'} label={part.label} />
    case 'text':
      return <Text truncate>{part.text}</Text>
    case 'mockup':
      return <Icon name="mockup" label={part.label} />
    case 'since':
      return <RelativeTime at={part.at} format={part.format} muted />
  }
}

/**
 * A card's context menu: moving the task to another lane, archiving it and
 * deleting it. Every card draws one and the render has a limit, so its items
 * have no icons, and its name does not repeat the card's title: the menu
 * opens from the card, which already names the task.
 */
function CardMenu({ row, title }: { row: TaskRow; title: string }) {
  return (
    <Menu label="Actions for this task">
      {LANES.filter((lane) => lane !== row.lane).map((lane) => (
        <MenuItem key={lane} label={`Move to ${LANE_TITLES[lane]}`} onSelect={() => moveTask(row.id, lane)} />
      ))}
      <MenuItem label="Archive" onSelect={() => archiveTask(row.id, true)} />
      <MenuItem label="Delete…" tone="danger" onSelect={() => askDelete(row.id, title)} />
    </Menu>
  )
}

function TaskCard({ row, context, selected }: { row: TaskRow; context: CardContext; selected: boolean }) {
  // A task that the worker has not saved yet has no id of its own, so it
  // cannot move, be opened or have a menu until it has one.
  const saved = !row.id.startsWith('adding-')
  const line = supportingLine(row)
  const title = cardTitle(row)
  return (
    <BoardCard
      id={row.id}
      title={title}
      {...(line ? { description: line } : {})}
      {...(saved ? { draggable: true, onPress: () => openTaskDrawer(row.id), selected } : {})}
    >
      {footerOf(row, context).map((part) => (
        <Part key={part.kind} part={part} />
      ))}
      {saved ? <CardMenu row={row} title={title} /> : null}
    </BoardCard>
  )
}

export function TaskBoard({ view, lanes, shown }: { view: BoardView; lanes: Lanes; shown: string | null }) {
  const selected = read(openTask)
  const context: CardContext = {
    settings: view.settings,
    working: new Set(view.working),
    featureNames: new Map(view.features.map((feature) => [feature.id, feature.name])),
    everyFeature: shown === null,
    now: Date.now(),
    locale: env.locale,
  }
  const titles = new Map(view.lanes.map((lane) => [lane.lane, lane.title]))
  return (
    <Board label={`Tasks of ${view.project}`} onMove={moveCard}>
      {LANES.map((lane) => {
        const all = lanes[lane].filter((row) => isShown(row, shown))
        const { rows, hidden } = cardsToDraw(lane, all, isAddedHere)
        const more = hidden > 0 ? <Text muted>{hiddenWords(lane, hidden)}</Text> : null
        return (
          <Lane
            key={lane}
            id={lane}
            title={titles.get(lane) ?? lane}
            count={all.length}
            icon={LANE_LOOK[lane].icon}
            emptyText={LANE_LOOK[lane].emptyText}
          >
            {rows.map((row) => (
              <TaskCard key={row.id} row={row} context={context} selected={selected === row.id} />
            ))}
            {lane === 'triage' ? (
              <LaneFoot>
                <Stack gap="xs">
                  {more}
                  <Input
                    label="Add a task to Triage"
                    labelHidden
                    placeholder="Add a task"
                    maxLength={200}
                    value={read(taskDraft)}
                    onChange={(text) => set(taskDraft, text)}
                    onSubmit={addTask}
                  />
                </Stack>
              </LaneFoot>
            ) : more ? (
              <LaneFoot>{more}</LaneFoot>
            ) : null}
          </Lane>
        )
      })}
    </Board>
  )
}
