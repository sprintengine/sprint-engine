// The task's drawer. Pressing a card opens it over the board, titled with the
// task's title. Inside, in this order and with no labels: the agent's one-line
// question while the task is In review, the body as Markdown, the links, and
// the log of notes, newest first. BuildDog's drawer closes with its own close
// button, Escape and a click on its scrim.

import {
  AgentIcon,
  Box,
  Callout,
  Drawer,
  Icon,
  Link,
  Markdown,
  RelativeTime,
  Row,
  Spinner,
  Stack,
  Text,
  read,
} from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import { oneLine, type TaskRow } from '../model'
import {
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
import { closeTask, detail, detailError, focusChat, openTask } from './task-state'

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

function DetailBody({ id }: { id: string }) {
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
  return (
    <Stack gap="lg">
      {error?.id === id ? <Text tone="danger">{error.message}</Text> : null}
      {task.lane === 'in_review' && task.review ? (
        <Callout tone="warning">
          <Text>{oneLine(task.review, REVIEW_MAX)}</Text>
        </Callout>
      ) : null}
      {body.text.trim() ? (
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

/** The title that the drawer shows: the task's, from its detail once read, else from its card. */
function titleOf(id: string | null, view: BoardView): string {
  if (!id) return 'Task'
  const shown = read(detail)
  if (shown?.id === id) return oneLine(shown.detail.task.title, DRAWER_TITLE_MAX) || id
  const row: TaskRow | undefined = view.lanes.flatMap((lane) => lane.tasks).find((each) => each.id === id)
  return oneLine(row?.title ?? '', DRAWER_TITLE_MAX) || id
}

export function TaskDrawer({ view }: { view: BoardView }) {
  const id = read(openTask)
  // Drawn while closed too, so that it can slide shut.
  return (
    <Drawer title={titleOf(id, view)} open={id !== null} onClose={() => closeTask(id)}>
      {id ? <DetailBody id={id} /> : null}
    </Drawer>
  )
}
