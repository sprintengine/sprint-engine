// The board's panel, which the worker owns and every BuildDog client draws.
//
// The board is one for the server: it holds every project's tasks, and each
// viewer chooses what it shows (see board.ts). A viewer opened from inside a
// project starts on that project, and one press on "Every project" shows them
// all. The viewer's choice is its filter, kept in its own `/view` and here.
//
// BuildDog keeps a panel's shared model for each workspace that a viewer opens
// it from, and has no way to share one model between workspaces. So the
// worker builds the board once and writes it into the model of every
// workspace that has viewers, each with the cards of its own viewers' filters.
// A workspace that nobody views any more is forgotten, and loads afresh when a
// viewer comes back.
//
// A card's move is drawn at once by the viewer and sent on release. The worker
// applies it to the store, or refuses it with a sentence, and the card goes
// back. An agent's change through the tools commits to the store like the
// owner's, and the launcher hears every commit, so it reaches every open board.
//
// The builders are used rather than JSX, because BuildDog loads a worker from
// source with its types stripped and does not compile JSX in it.

import { AsyncResource } from 'node:async_hooks'

import {
  action,
  AgentIcon,
  AgentPicker,
  Board,
  BoardCard,
  Box,
  bind,
  Button,
  call,
  DateTimeInput,
  Dialog,
  Drawer,
  definePanel,
  each,
  Icon,
  IconButton,
  Input,
  type JsonObject,
  Lane,
  Link,
  List,
  ListItem,
  Markdown,
  Menu,
  MenuItem,
  RelativeTime,
  Row,
  Select,
  Stack,
  StackedProgress,
  type SurfaceActionEvent,
  type SurfaceNode,
  type SurfacePanel,
  Switch,
  Text,
  Textarea,
} from '@builddog/extension-sdk/surfaces'

import {
  archivedView,
  type BoardState,
  type CardModel,
  type Keep,
  countsFor,
  DETAIL_BUDGET,
  detailView,
  EDIT_BUDGET,
  EVERY,
  editOf,
  fittedModel,
  NO_BOARD_AGENT,
  projectFilter,
  projectKey,
  boardAgent,
  picksUp,
  projectOfFilter,
} from './board'
import { LANE_LOOK, pullRequestNumber } from './cards'
import { chatTarget } from './detail'
import type { Engine, Guard } from './engine'
import { OpError } from './errors'
import type { Launcher } from './launcher'
import { DEFAULT_SETTINGS, LANE_TITLES, LANES, type Lane as LaneId, LIMITS, type TaskRow } from './model'
import type { Owner, OwnerAnswer, StartInput, TaskDetail } from './owner'
import type { Projects } from './projects'
import type { LimitSource } from './sources'

export const PANEL_ID = 'board'

/** The longest description that the edit's field takes. */
const EDIT_MAX = 16_000

type Value = JsonObject[string]
type Event = SurfaceActionEvent<JsonObject>

const equals = (a: Value | ReturnType<typeof bind> | ReturnType<typeof call>, b: Value | ReturnType<typeof bind> | ReturnType<typeof call>) =>
  call('equals', { a, b })
const not = (value: ReturnType<typeof bind> | ReturnType<typeof call>) => call('not', { value })
const both = (...values: Array<ReturnType<typeof bind> | ReturnType<typeof call>>) => call('and', { values })
const filled = (path: string) => not(equals(bind(path), ''))
/** Whether the viewer may change the board. A viewer that may only look is refused every action, so it is shown none. */
const may = bind('/view/canOperate')

// --- The layout ------------------------------------------------------------

/** One card, drawn from an item of its lane, for the viewers whose filter it is in. */
function card(): SurfaceNode {
  const id = bind('id')
  return BoardCard({
    cardId: id,
    title: bind('title'),
    description: bind('line'),
    draggable: both(may, bind('task')),
    visible: call('includes', { list: bind('in'), value: bind('/view/filter') }),
    selected: equals(id, bind('/view/open')),
    onPress: action('task.open', { context: { id } }),
    children: [
      AgentIcon({ cli: bind('agent/cli'), model: bind('agent/model'), visible: bind('hasAgent') }),
      Icon({ name: 'lifecycle-in-progress', tone: 'accent', label: 'An agent is working on it now', visible: bind('working') }),
      Icon({ name: bind('pullRequest/icon'), label: bind('pullRequest/label'), visible: bind('hasPullRequest') }),
      Text({ text: bind('text'), visible: bind('hasText') }),
      // While every project is shown, a card says which one it belongs to. Only then does the model hold the name.
      Text({ text: bind('project'), muted: true, visible: equals(bind('/view/filter'), EVERY) }),
      Icon({ name: 'mockup', label: 'It links to a mock-up', visible: bind('mockup') }),
      RelativeTime({ at: bind('since'), format: bind('sinceFormat'), muted: true, visible: bind('hasSince') }),
      Menu({
        label: 'Actions for this task',
        visible: both(may, bind('task')),
        children: [
          MenuItem({ label: 'Archive', onSelect: action('task.archive', { context: { id } }) }),
          MenuItem({ label: 'Delete…', tone: 'danger', onSelect: action('task.askDelete', { context: { id, title: bind('title') } }) }),
        ],
      }),
    ],
  })
}

/** A row of the filter: every project, a project, or a feature of the chosen project. */
function filterItem(visible: ReturnType<typeof call>): SurfaceNode {
  return ListItem({
    title: bind('name'),
    description: bind('words'),
    current: equals(bind('key'), bind('/view/filter')),
    onPress: action('board.filter', { context: { key: bind('key') } }),
    disabled: not(may),
    visible,
    children: StackedProgress({
      label: bind('words'),
      labelHidden: true,
      done: bind('done'),
      inReview: bind('inReview'),
      inProgress: bind('inProgress'),
      remaining: bind('remaining'),
    }),
  })
}

const header = Row({
  justify: 'between',
  align: 'center',
  gap: 'md',
  wrap: true,
  children: [
    Box({
      grow: true,
      maxWidth: 480,
      visible: may,
      children: Input({
        label: 'Add a task',
        labelHidden: true,
        placeholder: 'Add a task to Triage',
        maxLength: LIMITS.title,
        value: bind('/view/draft'),
        onSubmit: action('task.add'),
      }),
    }),
    Row({
      gap: 'md',
      align: 'center',
      wrap: true,
      children: [
        Text({ text: NO_BOARD_AGENT, muted: true, visible: not(bind('/settings/hasCli')) }),
        AgentPicker({
          label: 'Agent for the board’s tasks',
          // Each viewer's own copy, as with the switch below.
          cli: bind('/view/agent/cli'),
          model: bind('/view/agent/model'),
          disabled: not(may),
          onChange: action('settings.agent'),
        }),
        Switch({
          label: bind('/settings/pickUpLabel'),
          // Each viewer's own copy, which the worker writes again when a change is refused, since a switch keeps what it was set to.
          checked: bind('/view/pickUp'),
          disabled: call('or', { values: [not(bind('/settings/hasCli')), not(may), not(bind('/view/canStart'))] }),
          onChange: action('settings.pickUp'),
        }),
        // BuildDog refuses every action of a viewer that may only look, opening the archive too.
        IconButton({ icon: 'lifecycle-archived', label: 'Archived tasks', variant: 'ghost', visible: may, onPress: action('archive.open') }),
      ],
    }),
  ],
})

const side = Stack({
  gap: 'sm',
  children: [
    List({
      label: 'Projects',
      children: each('/filters', 'key', filterItem(call('or', { values: [not(bind('feature')), equals(bind('project'), bind('/view/project'))] }))),
    }),
    Input({
      label: 'Add a feature',
      labelHidden: true,
      placeholder: 'Add a feature',
      maxLength: LIMITS.featureName,
      value: bind('/view/featureDraft'),
      visible: both(filled('/view/project'), may),
      onSubmit: action('feature.add'),
    }),
  ],
})

// A lane's cards are its template alone, so that BuildDog draws a move ahead
// of the worker's answer, and its count follows the move.
const board = Board({
  label: 'Tasks',
  onMove: action('board.move'),
  children: LANES.map((lane) =>
    Lane({
      laneId: lane,
      title: LANE_TITLES[lane],
      icon: LANE_LOOK[lane].icon,
      emptyText: LANE_LOOK[lane].emptyText,
      count: bind(`/view/counts/${lane}`),
      children: each(`/lanes/${lane}`, 'id', card()),
    }),
  ),
})

const task = (path: string) => bind(`/view/task/${path}`)
const taskId = task('id')
const editing = bind('/view/editing')
const required = (path: string, message: string) => [{ condition: call('required', { value: bind(path) }), message }]

const taskPane = Stack({
  gap: 'md',
  visible: equals(bind('/view/mode'), 'task'),
  children: [
    Text({ text: task('project'), muted: true }),
    Text({ text: task('review'), weight: 'medium', visible: task('hasReview') }),
    Stack({
      gap: 'sm',
      visible: both(task('inReview'), not(editing), may),
      children: [
        Textarea({
          label: 'What the agent should change',
          labelHidden: true,
          placeholder: 'Tell the agent what to change, then send it back',
          rows: 3,
          maxLength: LIMITS.note,
          value: bind('/view/reply'),
        }),
        Row({
          gap: 'sm',
          children: [
            Button({ text: 'Done', variant: 'solid', tone: 'accent', onPress: action('task.done', { context: { id: taskId } }) }),
            Button({
              text: 'Send back',
              variant: 'outline',
              checks: required('/view/reply', 'Write what the agent should change first.'),
              disabled: not(bind('/view/canSend')),
              onPress: action('task.sendBack', { context: { id: taskId, note: bind('/view/reply') } }),
            }),
          ],
        }),
      ],
    }),
    Text({ text: bind('/view/notice'), tone: 'warning', visible: filled('/view/notice') }),
    Markdown({ content: task('body'), visible: both(task('hasBody'), not(editing)) }),
    Text({ text: 'The rest of the description is not shown here.', muted: true, visible: both(task('bodyCut'), not(editing)) }),
    Stack({
      gap: 'sm',
      visible: editing,
      children: [
        Input({
          label: 'Title',
          labelHidden: true,
          maxLength: LIMITS.title,
          value: bind('/view/edit/title'),
          checks: required('/view/edit/title', 'A task needs a title.'),
        }),
        Textarea({ label: 'Description', labelHidden: true, rows: 12, maxLength: EDIT_MAX, value: bind('/view/edit/body') }),
        Row({
          gap: 'sm',
          children: [
            Button({
              text: 'Save',
              variant: 'solid',
              tone: 'accent',
              checks: required('/view/edit/title', 'A task needs a title.'),
              onPress: action('task.editSave', { context: { id: taskId, title: bind('/view/edit/title'), body: bind('/view/edit/body') } }),
            }),
            Button({ text: 'Cancel', variant: 'ghost', onPress: action('task.editCancel', { context: { id: taskId } }) }),
          ],
        }),
      ],
    }),
    Row({
      gap: 'sm',
      visible: both(task('live'), not(editing), may),
      children: [
        Button({ text: 'Edit', icon: 'edit', variant: 'outline', onPress: action('task.editStart', { context: { id: taskId } }) }),
        Button({ text: 'Archive', icon: 'lifecycle-archived', variant: 'ghost', onPress: action('task.archive', { context: { id: taskId } }) }),
      ],
    }),
    Row({
      gap: 'sm',
      visible: both(task('archived'), may),
      children: [
        Button({ text: 'Restore', variant: 'outline', onPress: action('task.restore', { context: { id: taskId } }) }),
        Button({
          text: 'Delete…',
          variant: 'ghost',
          tone: 'danger',
          onPress: action('task.askDelete', { context: { id: taskId, title: task('title') } }),
        }),
      ],
    }),
    Select({
      label: 'When it starts',
      labelHidden: true,
      options: task('startOptions'),
      value: task('start'),
      visible: task('showStart'),
      disabled: call('or', { values: [not(may), not(bind('/view/canStart'))] }),
      onChange: action('task.start', { context: { id: taskId } }),
    }),
    DateTimeInput({
      label: 'Start at',
      labelHidden: true,
      value: task('startAt'),
      min: task('startMin'),
      visible: both(task('showStart'), equals(task('start'), 'at')),
      disabled: call('or', { values: [not(may), not(bind('/view/canStart'))] }),
      onChange: action('task.startAt', { context: { id: taskId } }),
    }),
    Row({
      gap: 'sm',
      align: 'center',
      visible: task('live'),
      children: [
        AgentPicker({
          label: 'Agent for this task',
          cli: task('agent/cli'),
          model: task('agent/model'),
          disabled: not(may),
          onChange: action('task.agent', { context: { id: taskId } }),
        }),
        Button({
          text: 'Use the board’s agent',
          variant: 'ghost',
          visible: both(task('hasOwnAgent'), may),
          onPress: action('task.agentClear', { context: { id: taskId } }),
        }),
      ],
    }),
    Stack({
      gap: 'xs',
      children: [
        Stack({
          gap: 'xs',
          children: each(
          '/view/task/links',
          'key',
          Row({
            gap: 'sm',
            align: 'center',
            children: [
              AgentIcon({ cli: bind('agent/cli'), model: bind('agent/model'), visible: bind('isAgent') }),
              Icon({ name: bind('icon'), label: bind('label'), visible: not(bind('isAgent')) }),
              Link({ text: bind('text'), href: bind('href'), visible: bind('isHref') }),
              Link({ text: bind('text'), onPress: call('openChat', { id: bind('chat') }), visible: bind('isChat') }),
              Text({ text: bind('text'), visible: bind('isText') }),
            ],
          }),
          ),
        }),
        Text({ text: task('hiddenLinks'), muted: true, visible: task('hasHiddenLinks') }),
        Input({
          label: 'Add a link',
          labelHidden: true,
          placeholder: 'Add a link',
          maxLength: LIMITS.url,
          value: bind('/view/link'),
          visible: both(task('live'), may),
          onSubmit: action('task.link', { context: { id: taskId } }),
        }),
      ],
    }),
    Stack({
      gap: 'xs',
      visible: may,
      children: [
        Textarea({ label: 'A note', labelHidden: true, placeholder: 'Write a note', rows: 2, maxLength: LIMITS.note, value: bind('/view/note') }),
        Row({
          justify: 'end',
          children: Button({
            text: 'Add the note',
            variant: 'outline',
            checks: required('/view/note', 'Write the note first.'),
            onPress: action('task.note', { context: { id: taskId, text: bind('/view/note'), seen: task('logSize') } }),
          }),
        }),
      ],
    }),
    Stack({
      gap: 'sm',
      children: [
        Stack({
          gap: 'sm',
          children: each(
          '/view/task/notes',
          'key',
          Stack({
            gap: 'xs',
            children: [
              Row({
                gap: 'sm',
                align: 'center',
                children: [
                  AgentIcon({ cli: bind('cli'), visible: bind('isAgent') }),
                  Text({ text: bind('who'), weight: 'medium', visible: not(bind('isAgent')) }),
                  RelativeTime({ at: bind('at'), muted: true }),
                ],
              }),
              Text({ text: bind('text') }),
            ],
          }),
          ),
        }),
        Text({ text: task('hiddenNotes'), muted: true, visible: task('hasHiddenNotes') }),
      ],
    }),
  ],
})

const archivePane = Stack({
  gap: 'sm',
  visible: equals(bind('/view/mode'), 'archive'),
  children: [
    List({
      label: 'Archived tasks',
      children: each(
        '/view/archived',
        'id',
        ListItem({ title: bind('title'), description: bind('project'), onPress: action('task.open', { context: { id: bind('id') } }) }),
      ),
    }),
    Text({ text: bind('/view/archivedMore'), muted: true, visible: filled('/view/archivedMore') }),
  ],
})

export const boardLayout = Stack({
  gap: 'md',
  children: [
    header,
    Row({
      gap: 'lg',
      align: 'start',
      children: [Box({ width: 240, shrink: false, children: side }), Box({ grow: true, minWidth: 0, children: board })],
    }),
    Drawer({ title: bind('/view/title'), open: bind('/view/drawer'), onClose: action('drawer.close'), children: [taskPane, archivePane] }),
    Dialog({
      title: 'Delete this task?',
      open: bind('/view/confirm'),
      confirmLabel: 'Delete',
      confirmTone: 'danger',
      cancelLabel: 'Keep it',
      onConfirm: action('task.delete', { context: { id: bind('/view/deleting/id') } }),
      children: Text({ text: bind('/view/deleting/words') }),
    }),
  ],
})

// --- The worker's side -------------------------------------------------------

export type BoardPanelDeps = {
  engine: Engine
  launcher: Launcher
  owner: Owner
  projects: Projects
  limits: LimitSource
  now: () => number
  log: (message: string) => void
}

/** What a viewer's drawer shows: a task, with the marks of an edit while one is open, or the archive. */
type Drawn = { kind: 'task'; id: string; edit?: { titleWas: string; bodyMark: string } } | { kind: 'archive' }

const asJson = (value: unknown): JsonObject => value as JsonObject
const textOf = (value: Value | undefined): string => (typeof value === 'string' ? value : '')
const isLane = (value: unknown): value is LaneId => typeof value === 'string' && (LANES as readonly string[]).includes(value)
const HOUR = 3_600_000
/** How long the same add or note from one viewer counts as a second press of the first, when the press names no revision. */
const REPEAT_MS = 5_000
/** How long a press is remembered by its revision, which is only to keep the list short. */
const PRESS_KEPT_MS = 60_000
const CREATE_REFUSED = 'This would start an agent, which needs the right to create chats in BuildDog. This window does not have it.'
const OPERATE_REFUSED = 'This would stop or message the chat that works on this task, which needs the right to operate chats in BuildDog. This window does not have it.'
/** How many of the tasks that a viewer just added or moved its lanes keep drawn. */
const KEPT = 10

export type BoardPanel = ReturnType<typeof createBoardPanel>

export function createBoardPanel(deps: BoardPanelDeps) {
  const { engine, launcher, owner, projects } = deps

  /** The project of each workspace that the board was opened from. */
  const homes = new Map<string, string>()
  /** Each viewer's filter, once it chose one; before that, its workspace's project. */
  const filters = new Map<string, string>()
  const drawers = new Map<string, Drawn>()
  /** The workspaces whose shared model was loaded. */
  const rooms = new Set<string | null>()
  /** What each viewer was last sent at a path that only the worker writes, so that an unchanged value is not sent again. */
  const told = new Map<string, Map<string, string>>()
  /**
   * The adds and notes that each viewer made lately. A press that is sent
   * twice, such as a second Enter before the field was emptied, carries the
   * same text at the same revision of the model, and is refused rather than
   * done twice. A second real add comes after the viewer drew the first one,
   * which changed the model, and a second real note names the longer log that
   * the viewer saw, so both go in, however soon. Only a press that names no
   * revision falls back to counting a repeat within a few seconds.
   */
  const recent = new Map<string, number>()
  const again = (event: Event, what: string): boolean => {
    const now = deps.now()
    for (const [key, until] of recent) if (now > until) recent.delete(key)
    const marked = Number.isFinite(event.revision)
    const key = marked ? `${event.viewer.id}\n${event.revision}\n${what}` : `${event.viewer.id}\n${what}`
    if (recent.has(key)) return true
    recent.set(key, now + (marked ? PRESS_KEPT_MS : REPEAT_MS))
    return false
  }
  const forgetPress = (event: Event, what: string): void => {
    recent.delete(`${event.viewer.id}\n${event.revision}\n${what}`)
    recent.delete(`${event.viewer.id}\n${what}`)
  }
  /** Runs a press that `again` let through, and forgets it unless it was done, even when the operation throws, so that it may be tried again. */
  const pressed = async <R>(event: Event, what: string, run: () => Promise<OwnerAnswer<R>>): Promise<OwnerAnswer<R>> => {
    let answer: OwnerAnswer<R> | undefined
    try {
      answer = await run()
      return answer
    } finally {
      if (!answer?.ok) forgetPress(event, what)
    }
  }
  /** The tasks that each viewer has just added or moved, the newest last, which its lanes draw even when they are cut. */
  const kept = new Map<string, string[]>()
  const keepFor = (viewerId: string, id: string): void => {
    const ids = (kept.get(viewerId) ?? []).filter((each) => each !== id)
    kept.set(viewerId, [...ids, id].slice(-KEPT))
  }
  /** For each filter of a room, the tasks that its viewers keep: what they just added or moved, and what their drawers show. */
  const keepOf = (workspaceId: string | null): Keep => {
    const keep = new Map<string, Set<string>>()
    for (const viewer of panel.viewers(workspaceId)) {
      const drawn = drawers.get(viewer.id)
      const ids = [...(kept.get(viewer.id) ?? []), ...(drawn?.kind === 'task' ? [drawn.id] : [])]
      if (ids.length === 0) continue
      const filter = filterOf(viewer.id, workspaceId)
      const set = keep.get(filter) ?? new Set<string>()
      for (const id of ids) set.add(id)
      keep.set(filter, set)
    }
    return keep
  }
  let state: BoardState = { rows: [], features: [], projects: [], settings: DEFAULT_SETTINGS, working: new Set(), now: deps.now() }

  const readBoard = async (): Promise<BoardState> => {
    const [index, settings, activity] = await Promise.all([engine.readIndex(), engine.settings(), launcher.activity()])
    // A project is listed while it has tasks or features, or while the board is open in one of its workspaces.
    const viewed = [...rooms].flatMap((workspaceId) => {
      const project = workspaceId === null ? undefined : homes.get(workspaceId)
      return project ? [project] : []
    })
    const known = [...new Set([...index.rows.map((row) => row.project), ...index.features.map((feature) => feature.project), ...viewed])]
    return { rows: index.rows, features: index.features, projects: known, settings, working: new Set(activity.working), now: deps.now() }
  }

  const homeFilter = (workspaceId: string | null): string => {
    const project = workspaceId === null ? undefined : homes.get(workspaceId)
    return project ? projectFilter(project) : EVERY
  }
  const filterOf = (viewerId: string, workspaceId: string | null): string => filters.get(viewerId) ?? homeFilter(workspaceId)
  const projectKeyOf = (filter: string): string => {
    if (filter.startsWith('p:')) return filter.slice(2)
    const project = projectOfFilter(filter, state)
    return project ? projectKey(project) : ''
  }
  const known = (filter: string): boolean => filter === EVERY || projectOfFilter(filter, state) !== null

  // --- Writing a viewer's view -------------------------------------------------

  /** Whether a viewer is still subscribed; one that has left is written nothing more. */
  const present = (viewerId: string): boolean => panel.viewers().some((viewer) => viewer.id === viewerId)

  const put = (viewerId: string, path: string, value: Value): void => {
    if (!present(viewerId)) return
    const json = JSON.stringify(value)
    if (told.get(viewerId)?.get(path) === json) return
    panel.view(viewerId).write(path, value)
    // Recorded only once it was written, so that a write that failed is sent again next time.
    let mine = told.get(viewerId)
    if (!mine) {
      mine = new Map()
      told.set(viewerId, mine)
    }
    mine.set(path, json)
  }
  const forget = (viewerId: string, path: string): void => {
    told.get(viewerId)?.delete(path)
  }

  const showDetail = (viewerId: string, detail: TaskDetail, drawn: Extract<Drawn, { kind: 'task' }>): void => {
    const view = detailView(
      detail,
      state,
      deps.limits.supported(),
      drawn.edit ? { withBody: false, budget: DETAIL_BUDGET - EDIT_BUDGET } : {},
    )
    put(viewerId, '/view/task', asJson(view))
    put(viewerId, '/view/title', view.title)
  }

  const closeDrawer = (viewerId: string): void => {
    drawers.delete(viewerId)
    forget(viewerId, '/view/task')
    if (!present(viewerId)) return
    const view = panel.view(viewerId)
    view.write('/view/drawer', false)
    view.write('/view/open', '')
    view.write('/view/editing', false)
    view.remove('/view/edit')
  }

  /** Draws a viewer's drawer again from the store; `fresh` sends it even when it seems unchanged, to take back what the viewer changed in it. */
  const redraw = async (viewerId: string, workspaceId: string | null, fresh = false): Promise<void> => {
    const drawn = drawers.get(viewerId)
    if (!drawn) return
    if (drawn.kind === 'archive') {
      const { rows, more } = archivedView(state, filterOf(viewerId, workspaceId))
      put(viewerId, '/view/archived', asJson(rows) as unknown as Value)
      put(viewerId, '/view/archivedMore', more)
      return
    }
    const answer = await owner.run('task.detail', { id: drawn.id })
    // The viewer may have closed the drawer, or opened another task, meanwhile.
    if (drawers.get(viewerId) !== drawn) return
    if (!answer.ok) {
      closeDrawer(viewerId)
      return
    }
    if (fresh) forget(viewerId, '/view/task')
    showDetail(viewerId, answer.result, drawn)
  }

  /** Workspaces that have no project folder, which show every project and are not asked again. */
  const homeless = new Set<string>()
  /** Workspaces whose project could not be told, said once each. */
  const unknown = new Set<string>()

  /**
   * Finds the project of a workspace that the board is open in. A workspace
   * that BuildDog does not know yet, or whose lookup failed, is asked again at
   * the next publish; until then it shows every project. Answers true when the
   * project was found now.
   */
  const findHome = async (workspaceId: string | null): Promise<boolean> => {
    if (workspaceId === null || homes.has(workspaceId) || homeless.has(workspaceId)) return false
    try {
      const project = await projects.projectFor(workspaceId)
      homes.set(workspaceId, project)
      unknown.delete(workspaceId)
      // The board's chats for this project start from the workspace that the owner opened the board from.
      await engine.rememberHome(project, workspaceId, true)
      return true
    } catch (error) {
      if (error instanceof OpError && error.code === 'not_allowed') homeless.add(workspaceId)
      if (!unknown.has(workspaceId)) {
        unknown.add(workspaceId)
        deps.log(`Sprint Engine could not tell the project of a workspace: ${error instanceof Error ? error.message : String(error)}`)
      }
      return false
    }
  }

  // --- Publishing ---------------------------------------------------------------
  //
  // One publish runs at a time. A change while one runs marks the board dirty,
  // and the publish runs once more, so the last change is always drawn.

  let running: Promise<void> | null = null
  let dirty = false
  // BuildDog ends a call when it answers, and refuses anything that work set
  // going by that call asks of it afterwards. A publish reads the board after
  // the call that set it going (an agent's tool call, a viewer's action or a
  // panel's load) may have answered, so it runs as the worker's own work. The
  // panel is made in `activate`, and a background worker's own work may call
  // BuildDog at any time.
  const ownWork = new AsyncResource('sprint-board')

  const publishOnce = async (): Promise<void> => {
    if (rooms.size === 0) return
    // What belonged to viewers that have gone is dropped first, so that the board is read without them.
    const live = new Set(panel.viewers().map((viewer) => viewer.id))
    for (const map of [filters, drawers, told, kept]) for (const id of [...map.keys()]) if (!live.has(id)) map.delete(id)
    for (const workspaceId of [...rooms]) {
      if (panel.viewers(workspaceId).length > 0 || !panel.forget(workspaceId)) continue
      rooms.delete(workspaceId)
      // Its project is asked again when the board is next opened there.
      if (workspaceId !== null) {
        homes.delete(workspaceId)
        homeless.delete(workspaceId)
        unknown.delete(workspaceId)
      }
    }
    if (rooms.size === 0) return
    // A workspace whose project was not known when the board opened there is asked again. Its viewers that chose no filter move to it.
    for (const workspaceId of rooms) {
      if (!(await findHome(workspaceId))) continue
      const filter = homeFilter(workspaceId)
      for (const viewer of panel.viewers(workspaceId)) {
        if (filters.has(viewer.id) || !present(viewer.id)) continue
        try {
          const view = panel.view(viewer.id)
          view.write('/view/filter', filter)
          view.write('/view/project', projectKeyOf(filter))
        } catch (error) {
          deps.log(`Sprint Engine could not draw the board for one viewer: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    state = await readBoard()
    for (const workspaceId of rooms) {
      const wanted = [homeFilter(workspaceId), ...panel.viewers(workspaceId).map((viewer) => filterOf(viewer.id, workspaceId))]
      try {
        panel.model(workspaceId).replace(asJson(fittedModel(state, wanted, keepOf(workspaceId))))
      } catch {
        // The model is still loading, and its load reads the board itself.
      }
    }
    // One viewer that cannot be written to, or that leaves meanwhile, does not keep the others from being drawn.
    for (const viewer of panel.viewers()) {
      if (!present(viewer.id)) continue
      try {
        put(viewer.id, '/view/counts', countsFor(state.rows, filterOf(viewer.id, viewer.workspaceId)))
        put(viewer.id, '/view/pickUp', picksUp(state.settings))
        put(viewer.id, '/view/agent', boardAgent(state.settings))
        await redraw(viewer.id, viewer.workspaceId)
      } catch (error) {
        deps.log(`Sprint Engine could not draw the board for one viewer: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const publish = (): Promise<void> => {
    dirty = true
    running ??= ownWork.runInAsyncScope(async () => {
      try {
        while (dirty) {
          dirty = false
          try {
            await publishOnce()
          } catch (error) {
            deps.log(`Sprint Engine could not draw the board: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      } finally {
        running = null
      }
    })
    return running
  }

  /** Answers an owner's operation: true when it was done, else the action is refused with its sentence. */
  const done = <R>(answer: OwnerAnswer<R>, event: Event): answer is { ok: true; result: R } => {
    if (answer.ok) return true
    event.edit.refuse(answer.message)
    return false
  }

  // --- Rights to chats -----------------------------------------------------------
  //
  // The board's queue creates chats, and sends to or stops them, as the
  // worker's own work, which BuildDog no longer checks against the viewer who
  // pressed. So a press that leads to a chat being created needs the right to
  // create chats, and one that sends to or stops a chat that the board started
  // needs the right to operate chats, unless the viewer is the person at the
  // machine. What a change does to a chat depends on the task at that moment,
  // so the check runs under the board's lock, as the change's guard, where no
  // other viewer's press can change the task between the check and the change.

  const holds = (event: Event, grant: 'conversation:create' | 'conversation:operate'): boolean =>
    event.viewer.invoker.clientId === 'owner' || event.viewer.invoker.grants.includes(grant)
  /** Refuses the press unless the viewer may create chats; true when it was refused. */
  const refusedCreate = (event: Event): boolean => {
    if (holds(event, 'conversation:create')) return false
    event.edit.refuse(CREATE_REFUSED)
    return true
  }
  /** Whether a chat that the board started works on the task, or is being started for it. */
  const boardChat = (task: Pick<TaskRow, 'holder' | 'launch'>): boolean => Boolean(task.holder?.ownChat) || (task.launch !== undefined && !task.launch.failed)

  /** The guard of a change that may start, stop or message a chat, for a viewer without both rights to chats. */
  const chatGuard = async (event: Event, change: { kind: 'move'; to: LaneId } | { kind: 'archive' | 'restore' | 'sendBack' }): Promise<Guard | undefined> => {
    const create = holds(event, 'conversation:create')
    const operate = holds(event, 'conversation:operate')
    if (create && operate) return undefined
    // Turning pick-up on is itself refused to such a viewer, so the setting read here is the owner's.
    const { pickUpReady } = await engine.settings()
    const needCreate = (): void => {
      if (!create) throw new OpError('not_allowed', CREATE_REFUSED)
    }
    const needOperate = (): void => {
      if (!operate) throw new OpError('not_allowed', OPERATE_REFUSED)
    }
    return (task) => {
      const starts = pickUpReady || task.start !== undefined
      if (change.kind === 'move') {
        if (change.to === 'ready' && task.lane !== 'ready' && starts) needCreate()
        if ((change.to === 'ready' || change.to === 'triage') && task.lane !== change.to && boardChat(task)) needOperate()
      } else if (change.kind === 'archive') {
        if (!task.archived && task.lane !== 'done' && boardChat(task)) needOperate()
      } else if (change.kind === 'restore') {
        if (task.archived && task.lane === 'ready' && starts) needCreate()
      } else if (task.holder?.ownChat) needOperate()
      // A task that no chat holds goes back to Ready.
      else if (!task.holder && starts) needCreate()
    }
  }
  const guarded = (guard: Guard | undefined): { guard?: Guard } => (guard ? { guard } : {})

  /**
   * Where a card that a viewer dropped goes: before the card that it was
   * dropped in front of, which the worker finds under the board's lock. A card
   * dropped below the last one goes just after the last card that this
   * viewer's filter draws in the lane, rather than after every task that its
   * lane hides, where the viewer would no longer see it. Done keeps the newest
   * first, so a place there means nothing.
   */
  const placeOf = (event: Event, id: string, lane: LaneId, beforeCardId: Value | undefined): Record<string, string | number> => {
    if (lane === 'done') return {}
    // The card that says how many tasks a cut lane hides is always its last, so a drop before it is a drop below the last task.
    if (typeof beforeCardId === 'string' && beforeCardId !== id && !beforeCardId.startsWith('more:')) return { before: beforeCardId }
    const filter = filterOf(event.viewer.id, event.workspaceId)
    const cards = (event.model.read(`/lanes/${lane}`) ?? []) as unknown as CardModel[]
    const drawn = cards.filter((card) => card.task && card.id !== id && card.in.includes(filter))
    const last = drawn.at(-1)
    // A lane that this viewer draws empty takes the card at its end.
    return last ? { after: last.id } : { index: state.rows.length }
  }

  /** The project and feature that a viewer adds to: the one it shows, else its own workspace's project. */
  const addingTo = (event: Event): { project?: string; feature?: string } => {
    const filter = filterOf(event.viewer.id, event.workspaceId)
    const project = projectOfFilter(filter, state) ?? (event.workspaceId ? homes.get(event.workspaceId) : undefined)
    const feature = filter.startsWith('f:') ? state.features.find((each) => each.id === filter.slice(2))?.name : undefined
    return { ...(project ? { project } : {}), ...(feature ? { feature } : {}) }
  }

  // --- The actions --------------------------------------------------------------

  const actions: Record<string, (event: Event) => Promise<void>> = {
    async 'board.filter'(event) {
      const key = textOf(event.context.key)
      if (!known(key)) return event.edit.refuse('That project is no longer on the board.')
      filters.set(event.viewer.id, key)
      await publish()
      event.view.write('/view/filter', key)
      event.view.write('/view/project', projectKeyOf(key))
    },

    async 'board.move'(event) {
      const move = event.context.$event
      if (!move || typeof move !== 'object' || Array.isArray(move)) return event.edit.refuse('That move could not be read.')
      const id = textOf(move.cardId)
      const to = move.toLaneId
      if (!isLane(to)) return event.edit.refuse('That lane is not on the board.')
      const row = (await engine.readIndex()).rows.find((each) => each.id === id)
      if (!row || row.archived) return event.edit.refuse(`Task ${id} is no longer on the board, so it was not moved.`)
      const from = move.fromLaneId
      const rights = await chatGuard(event, { kind: 'move', to })
      // Another viewer may archive the task meanwhile, so that is checked again under the lock.
      const guard: Guard = (task) => {
        if (task.archived) throw new OpError('conflict', `Task ${task.id} is archived now, so it was not moved.`)
        rights?.(task)
      }
      const answer = await owner.run('task.move', { id, lane: to, ...placeOf(event, id, to, move.beforeCardId), ...(isLane(from) ? { from } : {}) }, { guard })
      if (!done(answer, event)) return
      keepFor(event.viewer.id, id)
      await publish()
    },

    async 'task.add'(event) {
      const title = textOf(event.context.$event).trim()
      if (!title) return event.edit.refuse('Write a title for the task first.')
      const { project, feature } = addingTo(event)
      const press = `add\n${project ?? ''}\n${title}`
      if (again(event, press)) return event.edit.refuse(`“${title}” was just added.`)
      const answer = await pressed(event, press, () => owner.run('task.add', { title, ...(feature ? { feature } : {}) }, project ? { project } : {}))
      if (!done(answer, event)) return
      keepFor(event.viewer.id, answer.result.id)
      event.view.remove('/view/draft')
      await publish()
    },

    async 'feature.add'(event) {
      const name = textOf(event.context.$event).trim()
      if (!name) return event.edit.refuse('Write a name for the feature first.')
      const { project } = addingTo(event)
      if (!project) return event.edit.refuse('Choose a project first, then add a feature to it.')
      const answer = await owner.run('feature.add', { name }, { project })
      if (!done(answer, event)) return
      event.view.remove('/view/featureDraft')
      await publish()
    },

    async 'task.open'(event) {
      // The card that says how many tasks a lane hides opens nothing.
      if (textOf(event.context.id).startsWith('more:')) return
      const answer = await owner.run('task.detail', { id: event.context.id })
      if (!done(answer, event)) return
      const drawn: Drawn = { kind: 'task', id: answer.result.task.id }
      drawers.set(event.viewer.id, drawn)
      forget(event.viewer.id, '/view/task')
      forget(event.viewer.id, '/view/archived')
      event.view.remove('/view/archived')
      showDetail(event.viewer.id, answer.result, drawn)
      const { view } = event
      view.write('/view/open', drawn.id)
      view.write('/view/mode', 'task')
      view.write('/view/editing', false)
      view.write('/view/notice', '')
      view.remove('/view/edit')
      view.write('/view/drawer', true)
    },

    async 'drawer.close'(event) {
      closeDrawer(event.viewer.id)
    },

    async 'archive.open'(event) {
      drawers.set(event.viewer.id, { kind: 'archive' })
      forget(event.viewer.id, '/view/archived')
      // A view holds 32 KiB, so it holds the archive or a task, never both.
      forget(event.viewer.id, '/view/task')
      event.view.remove('/view/task')
      await redraw(event.viewer.id, event.workspaceId)
      put(event.viewer.id, '/view/title', 'Archived tasks')
      const { view } = event
      view.write('/view/open', '')
      view.write('/view/mode', 'archive')
      view.write('/view/drawer', true)
    },

    async 'task.archive'(event) {
      const guard = await chatGuard(event, { kind: 'archive' })
      if (!done(await owner.run('task.archive', { id: event.context.id, archived: true }, guarded(guard)), event)) return
      await publish()
    },

    async 'task.restore'(event) {
      const guard = await chatGuard(event, { kind: 'restore' })
      if (!done(await owner.run('task.archive', { id: event.context.id, archived: false }, guarded(guard)), event)) return
      await publish()
    },

    async 'task.askDelete'(event) {
      const id = textOf(event.context.id)
      const title = textOf(event.context.title) || id
      event.view.write('/view/deleting', { id, words: `“${title}” goes for good, with its notes and links.` })
      event.view.write('/view/confirm', true)
    },

    async 'task.delete'(event) {
      const guard = await chatGuard(event, { kind: 'archive' })
      const answer = await owner.run('task.delete', { id: event.context.id }, guarded(guard))
      event.view.write('/view/confirm', false)
      if (!done(answer, event)) return
      const drawn = drawers.get(event.viewer.id)
      if (drawn?.kind === 'task' && drawn.id === answer.result.id) closeDrawer(event.viewer.id)
      await publish()
    },

    async 'task.done'(event) {
      if (!done(await owner.run('task.move', { id: event.context.id, lane: 'done', from: 'in_review' }), event)) return
      event.view.remove('/view/reply')
      await publish()
    },

    async 'task.sendBack'(event) {
      // The note goes to the chat that holds the task; a task that no chat holds goes back to Ready, where the board may start one.
      const guard = await chatGuard(event, { kind: 'sendBack' })
      const answer = await owner.run('task.send-back', { id: event.context.id, note: event.context.note }, guarded(guard))
      if (!done(answer, event)) return
      event.view.remove('/view/reply')
      event.view.write('/view/notice', answer.result.delivered ? '' : (answer.result.reason ?? ''))
      await publish()
    },

    async 'task.note'(event) {
      const text = textOf(event.context.text).trim()
      if (!text) return event.edit.refuse('Write the note first.')
      // The log that the viewer saw tells a second real note from the same press sent twice.
      const press = `note\n${textOf(event.context.id)}\n${String(event.context.seen ?? '')}\n${text}`
      if (again(event, press)) return event.edit.refuse('That note was just added.')
      const answer = await pressed(event, press, () => owner.run('task.note', { id: event.context.id, text }))
      if (!done(answer, event)) return
      event.view.remove('/view/note')
      await publish()
    },

    async 'task.link'(event) {
      const url = textOf(event.context.$event).trim()
      if (!url) return event.edit.refuse('Paste the address of the link first.')
      const kind = chatTarget(url) ? 'chat' : pullRequestNumber(url) !== null ? 'pull_request' : 'other'
      if (!done(await owner.run('task.link', { id: event.context.id, kind, url }), event)) return
      event.view.remove('/view/link')
      await publish()
    },

    async 'task.start'(event) {
      const choice = event.context.$event
      // A start at a set time begins on the next whole hour, which the owner then changes.
      const start: StartInput | undefined =
        choice === 'none'
          ? null
          : choice === 'now'
            ? { kind: 'now' }
            : choice === 'reset'
              ? { kind: 'reset' }
              : choice === 'at'
                ? { kind: 'at', at: Math.ceil((deps.now() + 1) / HOUR) * HOUR }
                : undefined
      if (start === undefined) return event.edit.refuse('That start is not one that the board knows.')
      if (start !== null && refusedCreate(event)) {
        await redraw(event.viewer.id, event.workspaceId, true)
        return
      }
      const answer = await owner.run('task.set-start', { id: event.context.id, start })
      if (!answer.ok) await redraw(event.viewer.id, event.workspaceId, true)
      if (!done(answer, event)) return
      await publish()
    },

    async 'task.startAt'(event) {
      const at = event.context.$event
      const start: StartInput = typeof at === 'number' ? { kind: 'at', at } : null
      if (start !== null && refusedCreate(event)) {
        await redraw(event.viewer.id, event.workspaceId, true)
        return
      }
      const answer = await owner.run('task.set-start', { id: event.context.id, start })
      if (!answer.ok) await redraw(event.viewer.id, event.workspaceId, true)
      if (!done(answer, event)) return
      await publish()
    },

    async 'task.agent'(event) {
      const choice = event.context.$event
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return event.edit.refuse('That agent could not be read.')
      const answer = await owner.run('task.set-agent', {
        id: event.context.id,
        cli: choice.cli,
        ...(typeof choice.model === 'string' ? { model: choice.model } : {}),
      })
      if (!answer.ok) await redraw(event.viewer.id, event.workspaceId, true)
      if (!done(answer, event)) return
      await publish()
    },

    async 'task.agentClear'(event) {
      if (!done(await owner.run('task.set-agent', { id: event.context.id }), event)) return
      await publish()
    },

    async 'task.editStart'(event) {
      const answer = await owner.run('task.detail', { id: event.context.id })
      if (!done(answer, event)) return
      const edit = editOf(answer.result)
      if (!edit) return event.edit.refuse('This task’s description is too long to edit on the board.')
      const drawn: Drawn = { kind: 'task', id: answer.result.task.id, edit: { titleWas: edit.titleWas, bodyMark: edit.bodyMark } }
      drawers.set(event.viewer.id, drawn)
      event.view.write('/view/edit', edit.draft)
      forget(event.viewer.id, '/view/task')
      showDetail(event.viewer.id, answer.result, drawn)
      event.view.write('/view/editing', true)
    },

    async 'task.editSave'(event) {
      const drawn = drawers.get(event.viewer.id)
      if (drawn?.kind !== 'task' || !drawn.edit || drawn.id !== event.context.id) return event.edit.refuse('Open the task again to edit it.')
      const answer = await owner.run('task.edit', {
        id: drawn.id,
        title: textOf(event.context.title).trim(),
        body: textOf(event.context.body),
        titleWas: drawn.edit.titleWas,
        bodyMark: drawn.edit.bodyMark,
      })
      if (!done(answer, event)) return
      drawers.set(event.viewer.id, { kind: 'task', id: drawn.id })
      event.view.write('/view/editing', false)
      event.view.remove('/view/edit')
      forget(event.viewer.id, '/view/task')
      await publish()
    },

    async 'task.editCancel'(event) {
      const drawn = drawers.get(event.viewer.id)
      if (drawn?.kind === 'task') drawers.set(event.viewer.id, { kind: 'task', id: drawn.id })
      event.view.write('/view/editing', false)
      event.view.remove('/view/edit')
      await redraw(event.viewer.id, event.workspaceId, true)
    },

    async 'settings.agent'(event) {
      const choice = event.context.$event
      if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return event.edit.refuse('That agent could not be read.')
      const answer = await owner.run('settings.set', { cli: choice.cli, ...(typeof choice.model === 'string' ? { model: choice.model } : {}) })
      if (!done(answer, event)) {
        // The picker keeps what was chosen in it, so it is set back to the board's own agent.
        forget(event.viewer.id, '/view/agent')
        put(event.viewer.id, '/view/agent', boardAgent(await engine.settings()))
        return
      }
      await publish()
    },

    async 'settings.pickUp'(event) {
      const on = event.context.$event
      if (typeof on !== 'boolean') return event.edit.refuse('That switch could not be read.')
      const answer = on && refusedCreate(event) ? null : await owner.run('settings.set', { pickUpReady: on })
      if (answer === null || !done(answer, event)) {
        // The switch keeps what it was set to, so it is set back to the board's own setting.
        forget(event.viewer.id, '/view/pickUp')
        put(event.viewer.id, '/view/pickUp', picksUp(await engine.settings()))
        return
      }
      await publish()
    },
  }

  const panel: SurfacePanel<JsonObject> = definePanel<JsonObject, JsonObject>({
    id: PANEL_ID,
    layout: boardLayout,
    async load(workspaceId): Promise<JsonObject> {
      rooms.add(workspaceId)
      await findHome(workspaceId)
      state = await readBoard()
      const wanted: string[] = [homeFilter(workspaceId), ...panel.viewers(workspaceId).map((viewer) => filterOf(viewer.id, workspaceId))]
      // What changed while this model loaded, and the cards of its filter in the other workspaces, go out once it has.
      queueMicrotask(() => {
        void panel
          .model(workspaceId)
          .ready()
          .then(
            () => publish(),
            () => {},
          )
      })
      return asJson(fittedModel(state, wanted, keepOf(workspaceId)))
    },
    view(opening) {
      const filter = homeFilter(opening.workspaceId)
      const { invoker } = opening
      return {
        canOperate: invoker.clientId === 'owner' || invoker.grants.includes('extension:operate'),
        // The controls that start an agent, or send to its chat, are disabled for a viewer that may not.
        canStart: invoker.clientId === 'owner' || invoker.grants.includes('conversation:create'),
        canSend: invoker.clientId === 'owner' || invoker.grants.includes('conversation:operate'),
        filter,
        project: projectKeyOf(filter),
        counts: countsFor(state.rows, filter),
        pickUp: picksUp(state.settings),
        agent: boardAgent(state.settings),
        drawer: false,
        mode: 'task',
        title: 'Sprint board',
        open: '',
        editing: false,
        confirm: false,
        deleting: { id: '', words: '' },
        notice: '',
        archivedMore: '',
      }
    },
    actions,
  })

  return {
    panel,
    /** Something on the board changed: every open board draws it. */
    changed(): void {
      void publish()
    },
    /** Resolves once the board's last change is drawn and sent. For tests. */
    async settled(): Promise<void> {
      while (running) await running
      await panel.settled()
    },
  }
}
