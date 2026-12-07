# Sprint Engine

Sprint Engine is a task board for BuildDog that agents keep up to date
themselves. It has five lanes, and the features of the project are listed
beside it with how far along each one is. Agents record their own work on it
through tools that the extension gives them, and the board can start an agent
on every task you mark Ready.

It is deliberately small. There are no specifications, no architect, no roles,
no breaking up of tasks and no gates. The agent that takes a task plans it,
tests it and checks it by itself; the board only records what is being done,
by whom, and what needs you.

## The board

A task has a title, which is the only thing it needs. It can also have a
Markdown body, a feature, links (to a pull request, a mock-up, a chat or
anything else), a log of notes, the chat that holds it, a
start time, a CLI and model of its own, and a one-line question for you while
it is in review. Tasks can be archived.

The five lanes mean this:

- **Triage** holds ideas that nobody has committed to yet. Agents add what
  they notice here, and you decide on it.
- **Ready** holds tasks that an agent may take. Only you put tasks here.
- **In progress** holds tasks that a chat is working on. A task whose pull
  request is open stays here.
- **In review** holds only what you must look at. An agent puts a task here
  and says in one line what it asks you.
- **Done** holds finished work. A task moves here by itself when its pull
  request merges. No agent can move a task out of Done, so for agents a fix
  after Done is a new task. You can still move a task out of Done yourself.

A feature is a named group of tasks. The board counts each feature's tasks in
every lane, so a surface can draw its progress.

## How agents record their work

The extension gives every agent in BuildDog seven tools, and a skill that
tells agents to record their work and how. Each call is linked to the chat
that made it, from the call's own metadata, so an agent never has to say which
project it means, and the chat that takes a task is recorded as its holder.

| Tool | What it is for |
| --- | --- |
| `sprint_list` | Lists the board as short rows: id, title, lane, feature, holder and any question for you. It never returns bodies, so it is cheap. It takes `lane`, `feature`, `text` and `includeDone`, all optional. Done is left out unless asked for. |
| `sprint_get` | Reads one task in full, with its body, links and log. It takes `id`. |
| `sprint_add` | Records a task. It takes `title`, and optionally `body`, `feature`, `lane` and `links`. An agent adds to Triage, or to In progress when it is doing the work itself, and then its chat holds the task. Agents cannot add to Ready. |
| `sprint_take` | Takes a Ready task, so that the calling chat holds it. It takes `id`, or no id for the next Ready task in your order. Taking is atomic: two agents can never hold one task. |
| `sprint_note` | Adds a note to a task's log. It takes `id` and `text`. |
| `sprint_link` | Attaches a link. It takes `id`, `kind` (`pull_request`, `mockup`, `chat` or `other`), `url` and an optional `title`. It is refused on a task that another chat holds. Addresses of the app's own chats are refused, because the holder is recorded from the call. |
| `sprint_review` | Moves a task to In review with a one-line question for you. It takes `id` and `request`. Only the chat that holds the task can do this. |

Task ids look like `t12`. The tools also accept `12`, `#12` and `T12`.

Every argument is checked. A call with a missing or wrong argument, or one the
tool does not take, is answered with a sentence that says what to change.

A chat that BuildDog started proves who it is with its launch token. Any
other caller, such as an agent in a plain terminal, only claims its ids. Such
a caller can list and read the board, and it can add a task to Triage with a
title and a body. It cannot give that task links or a feature, hold a task,
add a note or a link, or ask for review. Its entries in a task's
log say that BuildDog could not verify it. An agent's entries always read as
an agent's, whatever its chat is called.

## Ready starts agents

The board has a setting, off by default, that lets agents pick up Ready tasks.
When it is on and a task enters Ready, the board starts a chat for it in a
fresh worktree, on the task's own CLI and model, or else the board's. The
chat's first message tells the agent to take that task with `sprint_take` and
work it. The task's body reaches the agent as the answer of that tool, not as
part of the instructions.

The board checks a CLI's plan limit before it starts a chat, so it needs to
know the CLI. Pick-up can be turned on only once the board has a default CLI,
and a task that names no CLI on a board without one is not started. Its log
says why. A BuildDog that is too old to start a chat in a worktree of its own
would start every chat in the same checkout. On such a BuildDog, the board
starts no chats by itself and says so on the task.

At most a set number of these chats work at once; the default is three. The
other Ready tasks wait, in your order, and start as the board's chats finish
their turns. A chat counts while it is starting, working or waiting for an
approval.

You can also say when a task starts: as soon as an agent is free, at a set
time, or when its plan limit resets (see below). A task with a start stays in
Ready until then, and no agent can take it early. When its time comes, it
starts like any other Ready task: within the number of agents at once, and
not while its CLI is at its plan limit. A start can be set only when the task
or the board names a CLI, and a set time cannot be in the past. A start is
your explicit wish for that task, so it starts even when the board does not
pick up Ready tasks by itself. A task in Triage that you give a start moves
to Ready, because only a Ready task starts.

When the board cannot start a chat, it says why in the task's log and does not
try again until you move the task out of Ready and back. It also tries again
when you choose a CLI for the task or for the board, and when BuildDog starts,
because the cause may have gone away by then.

When you move a task back to Ready or Triage, or archive it, while a chat that
the board started holds it, the board stops that chat, even when it is idle
between turns. A chat that also holds another task is not stopped, because
that would end its work on both. It is told instead that you took the task
away and that it must stop working on it. The chat keeps its
place among the number of agents until BuildDog confirms that it stopped.
Until then, no agent can take the task and the board starts no chat for it, so
a retry never runs beside the chat it replaces.

## Plan limits

Plan limits run out: a session window, a weekly window, sometimes one model
metered on its own. The board never starts a chat on a CLI and model whose
limit is reached. The task stays in Ready and records until when it waits, so
a card can show the reset time. Two minutes after the reset, if the limit has
lifted, it starts by itself, still within the number of agents at once.

You can also set a task to start when the limit resets, even when the limit
is not reached yet, to spend what is left of the current window on other
work. Such a task waits for the soonest reset among the windows of the whole
plan, which is the session window as a rule. This choice is offered only for
the CLIs whose limits BuildDog reports. Today those are Claude Code and Codex
on a subscription, once BuildDog has heard from them; a CLI on an API key has
no limits that BuildDog can see.

The board reads the limits from BuildDog's usage limits service. When the
worker starts, it starts no chat until BuildDog has answered its first
reading, so a task on a CLI that is at its limit never starts in that
moment.

## When a limit stops one of the board's chats

A chat that meets its limit while it is working stops its turn. Its task
stays In progress and is marked as waiting, with the reset time when it is
known. BuildDog can resume such a chat by itself, but only when you turn
that on, so the board resumes its own chats. Once the limit for the chat's
CLI and model has reset, two minutes after the reset as for a waiting start,
the board sends the chat one short message to carry on with its task, and
the task's log says so. It does this at most once for each time a limit
stops the chat, and it remembers the stop when BuildDog is closed through
the reset. A chat that holds more than one task gets one message that names
all of them, and each task's log records it.

A chat that a limit stopped gives up its place among the number of agents at
once. Its resume is a start like any other: it waits for a free place, and
it goes ahead of the Ready tasks that would start a new chat. While it
waits, its card says "Waits for a free agent".

The board leaves the chat alone in these cases:

- BuildDog has a resume scheduled for it, because you turned that on or
  pressed Resume at reset in the chat.
- The chat works again by itself, or BuildDog's notice went away before the
  reset because you wrote to the chat or dismissed the notice. The task's log
  says that the notice went away, so the board left the chat alone.
- The chat was no longer running when the limit reset, for instance because
  it was stopped while BuildDog was open. The task's log says so.
- Its task left In progress, for instance to In review or the archive.

When a later window still holds the chat back, such as a weekly limit behind
the session one, the board waits for that window's reset. Some stops give no
reset time, and a chat can meet its limit again within three minutes of the
board's message, which means that the limit had not really lifted. In both cases the board waits until BuildDog has read the
limits again since the stop and that reading shows the limit lifted, so a
plan that still refuses turns does not get a message every few minutes. The board can send
messages only to chats that it started, so a task that one of your own chats
holds is never resumed by the board.

The board checks for start times and resets when BuildDog starts and every
minute after that, so a time or a reset that passed while BuildDog was closed
is caught as soon as it opens. It does not use scheduled agents for this,
because a scheduled agent would start its chat whether or not a place is free
and whether or not the limit really lifted.

## Sending a task back

When you send a task back from review with a note, the note is added to the
task's log and the task goes back to In progress. If the board started the
chat that holds the task, the note is also sent to that chat as a new message.
BuildDog lets an extension send messages only to chats it started, so a task
that one of your own chats took gets the note in its log only; the agent reads
it the next time it calls `sprint_get`, which the skill tells it to do. A task
that no chat holds goes back to Ready.

## Done on merge

The board asks BuildDog to watch the pull requests of every task that is
neither Done nor archived. When BuildDog says that one merged, every task
that links it moves to Done, and the log says so. A merge moves a task only
once. If you move a task out of Done after its pull request merged, the
board leaves it where you put it.

BuildDog reads pull requests on GitHub with your own `gh`, on its own
schedule, so the board never asks GitHub anything itself. A watch first
answers with where the pull request stands, so when BuildDog starts and the
board watches again, a pull request that merged while BuildDog was closed
moves its task then. A pull request on another forge is never watched, and
its task moves only when you move it.

BuildDog lets one extension watch at most 50 pull requests at once, and pays
for each first read out of 30 reads of GitHub every ten minutes. The board
keeps within that:

- It watches each pull request once, however many tasks link it.
- It lets go of a pull request when its task is done, archived or deleted,
  and as soon as the pull request merges or closes, because BuildDog stops
  reading it then. A merge is remembered for good. A pull request that
  closed is asked about again when a task links it anew, and otherwise at
  most once an hour, three at a time. BuildDog does not read a closed pull
  request from GitHub again, so asking costs nothing, and it finds a reopen
  or a merge only when BuildDog has learnt of it some other way.
- With more than 50 to watch, it watches those of the tasks in progress
  first, then In review, Ready and Triage.
- When BuildDog refuses a watch, the task stays where it is, and the board
  asks again at its next check, a minute later.

## Where the board is kept

Each project has its own board, in the extension's storage for that project.
BuildDog keeps that storage outside the project's folder, so it never shows in
`git status`. A chat working in a worktree reaches the same board as your own
checkout.

Each task is one stored value, and so is each feature. Beside them an index
keeps one short row per task, so listing the board reads one value and never a
task's body. Archived tasks have their rows in a value of their own. A lost
index is rebuilt from the tasks.

BuildDog caps one stored value at 1 MB, so a task stays well under it. A task
keeps at most 20 links, of which at most 10 are pull requests, and a pull
request's address is an https address of at most 300 characters. A task's log
keeps its 200 most recent notes and says how many older ones were dropped. The
index grows with the number of tasks that are not archived. When it is full,
the board says so, and archiving tasks in Done makes room. The list of
archived tasks has the same cap. When it is full, deleting archived tasks for
good makes room.

A change writes the task first and the index second. If the second write
fails, or the worker stops between the two, the task's own record wins: the
next read of that task repairs its row, and a new task never takes the id of
one that the index lost. The first time the worker reaches a board after it
starts, it also compares the index with the stored tasks and features. It adds
a row for each record that the index lacks, and drops each row whose record is
gone.

## How a take stays atomic

BuildDog runs one worker process for the extension, but it hands that process
each call as it arrives, so two agents calling `sprint_take` at the same
moment run side by side. Every change to a board therefore runs under a lock
that belongs to that board, inside the worker: the change reads the task,
decides, writes the task and the index, and only then lets the next change to
that board begin. The second of two takes reads the task after the first one
saved its holder, and is refused. A chat the board is starting for a task is
recorded under the same lock, and a take that names that task waits for it.

The guarantee holds within one running BuildDog. Two BuildDog apps running at
once against one project would each run a worker, and the storage service
offers no conditional write that could settle a race between them.

## The worker runs in the background

The board has to hear things that no tool call carries: one of its chats
finishing a turn, which frees a place for the next Ready task; a pull request
merging; a plan limit resetting. An on-demand worker is stopped after five idle
minutes, and its listeners stop with it. The other way to hear chats finish is
an event that needs permission to read every chat on the machine. A background
worker needs no more than the chats it started.

## Permissions

| Permission | Why the board needs it |
| --- | --- |
| `tools:contribute` | To give agents the seven `sprint_*` tools. |
| `storage:own` | To keep each project's board in the extension's own storage. |
| `workspace:read` | To find the project of the workspace a call comes from, and a workspace to start chats in. |
| `conversation:own` | To start chats for Ready tasks, send them your notes, see whether they are still working, and tell them to carry on after a plan limit resets. |
| `pull-requests:read` | To have BuildDog watch the pull requests that tasks link, so that a task moves to Done when its pull request merges. |
| `limits:read` | To read your plans' limits, so that the board starts no chat on a CLI and model at its limit, can start a task when a limit resets, and can see that a limit stopped one of its chats. |

It asks for nothing else. It never reads your own chats, and it never runs
agents with looser permissions than you chose. Without `pull-requests:read`,
no task moves to Done by itself. Without `limits:read`, nothing waits for a
plan limit, and a start at the limit's reset is refused with a sentence that
says why.

## For a surface

The board is drawn by a surface that calls the worker's methods. Each method
takes the `workspaceId` the surface is open in:

- `board.get` (read) answers the project's name, the lanes with their tasks,
  the features with their counts per lane, the settings, how many chats are
  working and on which tasks, and which CLIs may wait for a limit to reset.
  Each task's row carries what a card shows: its latest written note, whether
  it links a mock-up, and when it entered its lane.
- `board.archived` (read) answers the rows of the archived tasks, the most
  recently changed first.
- `task.get` (read) answers one task in full. `task.detail` (read) answers
  the same task with what only the worker knows: the pull requests that
  closed without a merge, and the name of the chat that holds it when the
  board started that chat.
- `task.add`, `task.edit`, `task.move` (with a lane and a place in it),
  `task.archive`, `task.delete` (for good; a task that is not archived yet
  is archived first, which stops the chat that the board started for it),
  `task.note`, `task.link`, `task.send-back`, `task.set-start` (now, a time
  that is not in the past, the limit's reset, or none) and `task.set-agent`
  (a CLI and model, or none to follow the board's).
- `feature.list` (read), `feature.add` and `feature.edit`.
- `settings.get` (read) and `settings.set`.

Three of these guard against a surface that has not caught up. `task.edit`
takes `titleWas`, the title that the owner started editing from, and
`bodyMark`, a short mark of the body that they started from, and refuses to
change a field that has changed since. `task.move`
takes `from`, the lane that the owner saw the task in, for a move that only
makes sense from there, and refuses it once the task has left that lane.
`task.send-back` is refused unless the task is still in review and not
archived. Each refusal is a conflict that says where the task stands now.

The worker pushes `board.changed` with the board's short name after every
change, and when a linked pull request closes without a merge or opens
again, and the surface reads the board again. The types of every method are
in `extension/src/methods.ts` as `SprintMethods`.

## The board panel

The board is a panel drawn with BuildDog's own components, so it looks and
moves like the app's own boards in light and dark. Its source is
`extension/src/panel.tsx`, with its parts in `extension/src/board/`.

- The header has the board's name, the project, the board's agent, the
  switch that lets agents pick up Ready tasks, with how many may work at
  once, and a button that lists the archived tasks. The board's agent is the
  CLI and model that a task without its own runs on, and it is chosen with
  BuildDog's own agent picker. The worker turns pick-up on only for a board
  with a default CLI, so a board without one shows the switch off and
  disabled. Its picker then stands on BuildDog's first runtime, which the
  board has not chosen, so a short sentence beside it says what to do.
- The features are listed beside the board. Everything comes first, then
  each feature with how many of its tasks are done and a bar of done, in
  review, in progress and the rest. Pressing a feature shows only its tasks,
  and a task added while a feature is shown belongs to it. A field under the
  list adds a feature. The list draws at most 40 features, in the order they
  were added, and a sentence under it says how many more there are. The
  feature that the board shows is always drawn. A feature's name is cut to
  60 characters on its row.
- The five lanes each have their stage's glyph, their count, and words that
  say what an empty lane means. A card moves by drag, or by Option and an
  arrow key (Alt off macOS), to any lane, Done included, because the owner
  may move a task anywhere. A field at the foot of Triage adds a task.
- A lane draws at most 50 cards, and Done draws the 20 tasks that entered
  it last, newest first. Each lane's count is its real total, and its foot
  says how many tasks it does not show. BuildDog refuses a render of more
  than 5,000 nodes or 512 KiB, and the board and the task's drawer are one
  render, so a board of every card would pass both. A card's title and
  supporting line are cut to 120 characters, and the agent's names to 64,
  so that no card can carry enough to break the limit. The full text stays
  in the task.
- A card shows the title and one supporting line: the question for you in
  review, why the board could not start a chat for it, or else its latest
  note. Its footer shows the agent's CLI as its mark with the model in the
  tooltip, a working mark while one of the board's chats works on it, the
  pull request's mark and number, a mark when it links a mock-up, when it
  starts or until when it waits for a plan limit, and how long it has been in
  its lane. A card shows the agent's mark only, never its name in words.
- A card has a context menu, opened with a right-click, Shift+F10 or the
  context menu key: move the task to any other lane, archive it, or delete
  it.

The panel draws a move or an add from its own state at once, and sends it to
the worker. Moves go one at a time, in order. It reads the board again on
every `board.changed`, and keeps drawing what the worker has not confirmed
yet on top of what it read, so a card never jumps back while it is saved. A
move that the worker refuses puts the card back and says why in a toast.

### The task's drawer

Pressing a card opens BuildDog's drawer over the board, titled with the
task's title. It closes with its own close button, Escape, or a click beside
it. Inside, in this order and with no labels:

- the agent's one-line question, while the task is In review;
- the body, as rendered Markdown;
- the links: the chat that holds the task, with its agent's mark, then each
  pull request with its number and a mark that says whether it is open,
  merged or closed, then mock-ups, chats and any other address. Pressing a
  chat brings it forward in BuildDog's window. Other links open as links;
- for a task in Triage or Ready, its agent, chosen with BuildDog's picker,
  and when it starts: as soon as an agent is free, at a set time, or when
  its plan limit resets. The picker shows the board's agent until you choose
  one for the task. The limit's reset is offered only for a CLI whose limits
  BuildDog reports. A fourth choice takes the start back, and says what the
  task does then: a task in Triage stays there, and one in Ready starts when
  the board picks up tasks;
- for a task In review, your answer: Done moves it to Done, and Send back
  saves your note in its log and moves it back. The worker wakes the chat
  that holds it when the board started that chat, and a toast says when the
  note could not reach a chat;
- the log of notes, newest first, each with how long ago it was written.

The drawer's menu holds the less common actions: editing the title and the
body, moving the task to any other lane, archiving it and deleting it. For a
task in Triage or Ready that has an agent of its own, it also puts the task
back on the board's agent. A delete asks first, in a dialog, because it
cannot be undone, and the dialog says when the delete also stops the chat
that the board started for the task. A body longer
than 16,384 characters, which is the most that BuildDog's text area holds,
keeps its text, and only the title can be edited then.

The picker also reports an effort for the model. The board does not keep it,
because BuildDog's conversation service cannot start a chat with an effort
yet.

The drawer is drawn over the board in the same render, so it draws at most
20,000 characters of the body, 10 links and the 30 newest notes, each cut
short, with a sentence for the rest. The full text stays in the task.

The button in the header opens the drawer on the archived tasks, the most
recently changed first. Pressing one opens it in the drawer, where its menu
brings it back or deletes it for good, and closing it goes back to the list.
Each row has the same two actions as a context menu. The list draws the 100
most recently changed tasks, with a sentence for the rest.

The panel keeps the drawer's task, or the open archive, for the workspace,
so it opens again as you left it.

The board is a panel and not also a door. A door cannot be drawn with
components, so it would need a second board drawn in HTML. A door also opens
outside any workspace, and the board belongs to the project of the workspace
that it is open in.

## Working on it

The SDK is not on npm yet, so the repository carries a packed copy in
`vendor/`, and `package.json` depends on that file. The copy is temporary.
Once `@builddog/extension-sdk` is published on npm, `package.json` will depend
on the published version and `vendor/` will be deleted.

```sh
npm install
npm run check   # typecheck, lint, tests, then the SDK's check of the extension
npm run dev     # load the extension into the BuildDog on this machine, and reload on save
```

The tests run against the SDK's fake host, which keeps BuildDog's rules for
permissions, storage and chats.

## Licence

MIT, the same licence as BuildDog's extension SDK, so that code moves freely
between the two. See `LICENSE`.
