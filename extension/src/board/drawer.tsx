// The task's drawer. Pressing a card opens it over the board, titled with the
// task's title. Inside, in this order and with no labels: the agent's one-line
// question while the task is In review, the body as Markdown, the links, and
// the log of notes, newest first. BuildDog's drawer closes with its own close
// button, Escape and a click on its scrim.
//
// The owner's less common actions are in a menu at the top of the drawer:
// editing the title and the body, moving the task to another lane, archiving
// it and deleting it. A task in review has its answer under the links: Done,
// or Send back with a note.

import {
  AgentIcon,
  AgentPicker,
  Box,
  Button,
  Callout,
  DateTimeInput,
  Dialog,
  Drawer,
  Icon,
  IconButton,
  Input,
  Link,
  List,
  ListItem,
  Markdown,
  Menu,
  MenuItem,
  RelativeTime,
  Row,
  Select,
  Spinner,
  Stack,
  Text,
  Textarea,
  read,
} from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { LANE_TITLES, LANES, LIMITS, oneLine, type Task, type TaskRow } from '../model'
import {
  BODY_EDIT_MAX,
  bodyToDraw,
  DRAWER_TITLE_MAX,
  hiddenLinkWords,
  hiddenNoteWords,
  type LinkPart,
  linksOf,
  type NotePart,
  notesOf,
  REVIEW_MAX,
} from './detail'
import {
  archived,
  archiveOpen,
  archiveTask,
  askDelete,
  cancelEdit,
  chooseStart,
  chooseStartTime,
  closeDelete,
  closeDrawer,
  confirmDelete,
  deleting,
  detail,
  detailError,
  editBody,
  editing,
  editTitle,
  focusChat,
  markDone,
  moveTask,
  openTask,
  openTaskDrawer,
  readAt,
  reply,
  saveEdit,
  sendBack,
  setTaskAgent,
  type StartChoice,
  startChoice,
  startEdit,
  useBoardAgent,
  writeReply,
} from './task-state'
import { agentSaving } from './state'
import { ARCHIVED_SHOWN, CARD_LINE_MAX, cardTitle, hiddenArchivedWords } from './view'

function LinkRow({ part }: { part: LinkPart }) {
  const mark =
    part.mark.kind === 'agent' ? (
      <AgentIcon cli={part.mark.cli} {...(part.mark.model ? { model: part.mark.model } : {})} />
    ) : (
      <Icon name={part.mark.name} label={part.mark.label} />
    )
  const { target } = part
  const words =
    target.kind === 'href' ? (
      <Link href={target.href}>{part.text}</Link>
    ) : target.kind === 'chat' ? (
      <Link onPress={() => focusChat(target.chat)}>{part.text}</Link>
    ) : (
      <Text muted truncate>
        {part.text}
      </Text>
    )
  return (
    <Row gap="xs" align="center">
      {mark}
      {words}
    </Row>
  )
}

function NoteRow({ note }: { note: NotePart }) {
  return (
    <Row gap="sm" align="start">
      <Box width={64} shrink={false}>
        <RelativeTime at={note.at} format="short" muted />
      </Box>
      {note.who.kind === 'agent' ? <AgentIcon cli={note.who.cli} /> : <Text weight="medium">{note.who.text}</Text>}
      <Text>{note.text}</Text>
    </Row>
  )
}

/** The drawer's menu: the owner's less common actions on the task. */
function TaskMenu({ task }: { task: Task }) {
  const title = oneLine(task.title, DRAWER_TITLE_MAX) || task.id
  if (task.archived) {
    return (
      <Menu label="Actions for this task">
        <IconButton icon="more" label="Actions for this task" variant="ghost" />
        <MenuItem label="Bring back from the archive" icon="refresh" onSelect={() => archiveTask(task.id, false)} />
        <MenuItem label="Delete for good…" icon="delete" tone="danger" onSelect={() => askDelete(task, title)} />
      </Menu>
    )
  }
  return (
    <Menu label="Actions for this task">
      <IconButton icon="more" label="Actions for this task" variant="ghost" />
      <MenuItem label="Edit the title and body" icon="edit" onSelect={() => startEdit(task.id, task.title, task.body)} />
      {task.cli && (task.lane === 'triage' || task.lane === 'ready') ? (
        <MenuItem label="Use the board’s agent" onSelect={() => useBoardAgent(task.id)} />
      ) : null}
      {LANES.filter((lane) => lane !== task.lane).map((lane) => (
        <MenuItem key={lane} label={`Move to ${LANE_TITLES[lane]}`} onSelect={() => moveTask(task.id, lane)} />
      ))}
      <MenuItem label="Archive" icon="lifecycle-archived" onSelect={() => archiveTask(task.id, true)} />
      <MenuItem label="Delete…" icon="delete" tone="danger" onSelect={() => askDelete(task, title)} />
    </Menu>
  )
}

/** The form for the title and the body, in the body's place. A body too long for a Textarea keeps its text and is not edited here. */
function EditForm({ task, draft }: { task: Task; draft: { title: string; body: string; bodyMark?: string } }) {
  const bodyEditable = draft.bodyMark !== undefined
  const save = () => saveEdit(task.id)
  return (
    <Stack gap="sm">
      <Input label="Title" labelHidden maxLength={LIMITS.title} value={draft.title} onChange={(text) => editTitle(task.id, text)} onSubmit={save} />
      {bodyEditable ? (
        <Textarea
          label="Body"
          labelHidden
          placeholder="What the work is and why, in Markdown"
          rows={12}
          maxLength={BODY_EDIT_MAX}
          value={draft.body}
          onChange={(text) => editBody(task.id, text)}
          onSubmit={save}
        />
      ) : (
        <Text muted>The body is too long to edit here.</Text>
      )}
      <Row justify="end" gap="sm">
        <Button variant="ghost" onPress={() => cancelEdit(task.id)}>
          Cancel
        </Button>
        <Button tone="accent" onPress={save}>
          Save
        </Button>
      </Row>
    </Stack>
  )
}

/** The owner's answer to a task in review: Done, or Send back with a note, which wakes the chat that holds it. */
function ReviewAnswer({ id }: { id: string }) {
  const draft = read(reply)
  const text = draft?.id === id ? draft.text : ''
  return (
    <Stack gap="sm">
      <Textarea
        label="Answer the agent"
        labelHidden
        placeholder="Answer the agent"
        rows={3}
        maxLength={LIMITS.note}
        value={text}
        onChange={(value) => writeReply(id, value)}
        onSubmit={() => sendBack(id)}
      />
      <Row justify="end" gap="sm">
        <Button variant="outline" onPress={() => markDone(id)}>
          Done
        </Button>
        <Button tone="accent" disabled={!text.trim()} onPress={() => sendBack(id)}>
          Send back
        </Button>
      </Row>
    </Stack>
  )
}

/** The three starts that a task can have, each said as a plain sentence. */
export const START_WORDS: Record<Exclude<StartChoice, 'none'>, string> = {
  now: 'Start it as soon as an agent is free',
  at: 'Start it at a set time',
  reset: 'Start it when its plan limit resets',
}

/**
 * A task without a start of its own, as a plain sentence that is true for the
 * lane that it is in and for the board's switch: a task in Triage never
 * starts by itself, and one in Ready starts only when the board picks up tasks.
 */
export function noStartWords(lane: Task['lane'], pickUpReady: boolean): string {
  if (lane === 'triage') return 'Leave it in Triage'
  return pickUpReady ? 'Start it when the board picks it up' : 'Wait until the board picks up tasks'
}

/**
 * What starts a task in Triage or Ready: its agent, chosen with BuildDog's
 * own picker, and when it starts. A task without an agent of its own runs on
 * the board's, so the picker shows the board's until the person chooses. A
 * start at the limit's reset is offered only for a CLI whose limits BuildDog
 * reports. The time field offers no moment before the drawer last read the
 * task.
 */
function StartRow({ task, view }: { task: Task; view: BoardView }) {
  const { settings } = view
  const saving = read(agentSaving)
  const own = task.cli ? { cli: task.cli, ...(task.model ? { model: task.model } : {}) } : null
  const board = settings.cli ? { cli: settings.cli, ...(settings.model ? { model: settings.model } : {}) } : null
  const shown = saving?.for === task.id ? saving : (own ?? board)
  const now = read(readAt)
  const rule = task.start
  const fromRule: StartChoice = !rule ? 'none' : rule.kind === 'reset' ? 'reset' : rule.at <= now ? 'now' : 'at'
  const value = read(startChoice)?.id === task.id ? 'at' : fromRule
  const resetKnown = shown !== null && view.limitClis.includes(shown.cli)
  const options = [
    { value: 'none', label: noStartWords(task.lane, settings.pickUpReady) },
    ...(['now', 'at', 'reset'] as const).map((choice) => ({
      value: choice,
      label: START_WORDS[choice],
      ...(choice === 'reset' && !resetKnown ? { disabled: true } : {}),
    })),
  ]
  return (
    <Stack gap="sm">
      <Row gap="sm" align="center" wrap>
        <AgentPicker label="Agent for this task" {...(shown ?? {})} onChange={(choice) => setTaskAgent(task.id, choice)} />
        <Select
          label="When this task starts"
          labelHidden
          value={value}
          options={options}
          onChange={(choice) => chooseStart(task.id, choice as StartChoice)}
        />
      </Row>
      {value === 'at' ? (
        <DateTimeInput
          label="Start time"
          labelHidden
          value={rule?.kind === 'at' && rule.at > now ? rule.at : null}
          min={Math.ceil(now / 60_000) * 60_000}
          onChange={(at) => chooseStartTime(task.id, at)}
        />
      ) : null}
    </Stack>
  )
}

function DetailBody({ id, view }: { id: string; view: BoardView }) {
  const shown = read(detail)
  const error = read(detailError)
  if (!shown || shown.id !== id) {
    if (error?.id === id) return <Text tone="danger">{error.message}</Text>
    return <Spinner label="Reading the task" />
  }
  const { task } = shown.detail
  const body = bodyToDraw(task.body)
  const { links, hidden: hiddenLinks } = linksOf(shown.detail)
  const { notes, hidden: hiddenNotes } = notesOf(task.log, task.logDropped)
  const draft = read(editing)
  const inReview = task.lane === 'in_review' && !task.archived
  return (
    <Stack gap="lg">
      <Row justify="end">
        <TaskMenu task={task} />
      </Row>
      {error?.id === id ? <Text tone="danger">{error.message}</Text> : null}
      {inReview && task.review ? (
        <Callout tone="warning">
          <Text>{oneLine(task.review, REVIEW_MAX)}</Text>
        </Callout>
      ) : null}
      {draft?.id === id && !task.archived ? (
        <EditForm task={task} draft={draft} />
      ) : body.text.trim() ? (
        <Stack gap="xs">
          <Markdown content={body.text} />
          {body.cut ? <Text muted>The rest of the body is too long to show here.</Text> : null}
        </Stack>
      ) : null}
      {links.length > 0 ? (
        <Stack gap="xs">
          {links.map((part) => (
            <LinkRow key={part.key} part={part} />
          ))}
          {hiddenLinks > 0 ? <Text muted>{hiddenLinkWords(hiddenLinks)}</Text> : null}
        </Stack>
      ) : null}
      {(task.lane === 'triage' || task.lane === 'ready') && !task.archived ? <StartRow task={task} view={view} /> : null}
      {inReview ? <ReviewAnswer id={id} /> : null}
      {notes.length > 0 ? (
        <Stack gap="sm">
          {notes.map((note) => (
            <NoteRow key={note.key} note={note} />
          ))}
          {hiddenNotes > 0 ? <Text muted>{hiddenNoteWords(hiddenNotes)}</Text> : null}
        </Stack>
      ) : null}
    </Stack>
  )
}

/**
 * The archived tasks, the most recently changed first. Pressing one opens it
 * in the drawer, where its menu brings it back or deletes it for good, and
 * each row has the same two actions as a context menu.
 */
function ArchiveList() {
  const shown = read(archived)
  if (!shown) return <Spinner label="Reading the archived tasks" />
  if ('error' in shown) return <Text tone="danger">{shown.error}</Text>
  if (shown.rows.length === 0) return <Text muted>Nothing is archived.</Text>
  const rows = shown.rows.slice(0, ARCHIVED_SHOWN)
  const hidden = shown.rows.length - rows.length
  return (
    <Stack gap="sm">
      <List label="Archived tasks">
        {rows.map((row) => {
          const title = cardTitle(row)
          return (
            <ListItem key={row.id} title={title} onPress={() => openTaskDrawer(row.id)}>
              <RelativeTime at={row.updatedAt} format="short" muted />
              <Menu label="Actions for this task">
                <MenuItem label="Bring back from the archive" onSelect={() => archiveTask(row.id, false)} />
                <MenuItem label="Delete for good…" tone="danger" onSelect={() => askDelete(row, title)} />
              </Menu>
            </ListItem>
          )
        })}
      </List>
      {hidden > 0 ? <Text muted>{hiddenArchivedWords(hidden)}</Text> : null}
    </Stack>
  )
}

/** The title that the drawer shows: the task's, from its detail once read, else from its card; or the archive's. */
function titleOf(id: string | null, view: BoardView): string {
  if (!id) return 'Archived tasks'
  const shown = read(detail)
  if (shown?.id === id) return oneLine(shown.detail.task.title, DRAWER_TITLE_MAX) || id
  const archivedRows = read(archived)
  const rows: TaskRow[] = [...view.lanes.flatMap((lane) => lane.tasks), ...(archivedRows && 'rows' in archivedRows ? archivedRows.rows : [])]
  const row = rows.find((each) => each.id === id)
  return oneLine(row?.title ?? '', DRAWER_TITLE_MAX) || id
}

/**
 * The one drawer of the panel: a task's detail, or the list of archived
 * tasks. A task opened from the list closes back to it.
 */
export function TaskDrawer({ view }: { view: BoardView }) {
  const id = read(openTask)
  const listing = read(archiveOpen)
  // Drawn while closed too, so that it can slide shut.
  return (
    <Drawer title={titleOf(id, view)} open={id !== null || listing} onClose={() => closeDrawer(id)}>
      {id ? <DetailBody id={id} view={view} /> : listing ? <ArchiveList /> : null}
    </Drawer>
  )
}

/** The dialog that confirms a delete, from the drawer's menu, a card's or the archive. */
export function DeleteDialog() {
  const asked = read(deleting)
  return (
    <Dialog
      title={asked ? `Delete “${oneLine(asked.title, CARD_LINE_MAX) || asked.id}” for good?` : 'Delete this task for good?'}
      open={asked?.open === true}
      onClose={() => closeDelete(asked?.id ?? null)}
      confirmLabel="Delete"
      confirmTone="danger"
      onConfirm={confirmDelete}
      cancelLabel="Keep it"
    >
      <Text>
        {asked?.stopsChat
          ? 'Its body, links and notes go with it, and it cannot be brought back. The chat that the board started for it is stopped too.'
          : 'Its body, links and notes go with it, and it cannot be brought back.'}
      </Text>
    </Dialog>
  )
}
