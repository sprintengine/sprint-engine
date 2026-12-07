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

A task can wait for a start time. It stays in Ready until then, and no agent
can take it early. When its time comes, it starts like any other Ready task:
within the number of agents at once, and not while its CLI is at its plan
limit. A start can be set only when the task or the board names a CLI. A
start time is your explicit wish for that task, so it starts even when the
board does not pick up Ready tasks by itself.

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
work. This choice is offered only for the CLIs whose limits BuildDog reports;
today those are Claude Code and Codex.

A chat that meets its limit while it is working is resumed by BuildDog itself
after the reset. The board only marks its task as waiting, with the reset
time when it is known.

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

When an agent links a pull request, the board asks BuildDog to watch it. When
BuildDog says it merged, every task that links it moves to Done, and the log
says so. When BuildDog starts, the board watches the pull request of every
task that is not Done again, and asks where each one stands, so a pull request
that merged while BuildDog was closed is caught up then. A merge moves a task
only once. If you move a task out of Done after its pull request merged, the
board leaves it where you put it.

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
| `conversation:own` | To start chats for Ready tasks, send them your notes, and see whether they are still working. |

It asks for nothing else. It never reads your own chats, and it never runs
agents with looser permissions than you chose.

## For a surface

The board is drawn by a surface that calls the worker's methods. Each method
takes the `workspaceId` the surface is open in:

- `board.get` (read) answers the project's name, the lanes with their tasks,
  the features with their counts per lane, the settings, how many chats are
  working and on which tasks, and which CLIs may wait for a limit to reset.
  Each task's row carries what a card shows: its latest written note, whether
  it links a mock-up, and when it entered its lane.
- `task.get` (read), `task.add`, `task.edit`, `task.move` (with a lane and a
  place in it), `task.archive`, `task.delete` (an archived task, for good),
  `task.note`, `task.link`, `task.send-back`,
  `task.set-start` (a time, the limit's reset, or none) and `task.set-agent`
  (a CLI and model).
- `feature.list` (read), `feature.add` and `feature.edit`.
- `settings.get` (read) and `settings.set`.

The worker pushes `board.changed` with the board's short name after every
change, and the surface reads the board again. The types of every method are
in `extension/src/methods.ts` as `SprintMethods`.

## The board panel

The board is a panel drawn with BuildDog's own components, so it looks and
moves like the app's own boards in light and dark. Its source is
`extension/src/panel.tsx`, with its parts in `extension/src/board/`.

- The header has the board's name, the project, and the switch that lets
  agents pick up Ready tasks, with how many may work at once. The worker
  turns pick-up on only for a board with a default CLI, and the board's agent
  will be chosen with BuildDog's agent picker, which the catalogue does not
  have yet. Until then, a board without a CLI shows the switch off and
  disabled, with a sentence beside it that says why.
- The features are listed beside the board. Everything comes first, then
  each feature with how many of its tasks are done and a bar of done, in
  review, in progress and the rest. Pressing a feature shows only its tasks,
  and a task added while a feature is shown belongs to it. A field under the
  list adds a feature.
- The five lanes each have their stage's glyph, their count, and words that
  say what an empty lane means. A card moves by drag, or by Option and an
  arrow key (Alt off macOS), to any lane, Done included, because the owner
  may move a task anywhere. A field at the foot of Triage adds a task.
- A lane draws at most 100 cards, and Done draws the 50 tasks that entered
  it last, newest first. Each lane's count is its real total, and its foot
  says how many tasks it does not show. BuildDog refuses a render of more
  than 5,000 nodes or 512 KiB, and a board of every card would pass both.
  A card's title and supporting line are cut to 120 characters, and the
  agent's names to 64, so that no card can carry enough to break the limit.
  The full text stays in the task.
- A card shows the title and one supporting line: the question for you in
  review, why the board could not start a chat for it, or else its latest
  note. Its footer shows the agent's CLI as its mark with the model in the
  tooltip, a working mark while one of the board's chats works on it, the
  pull request's mark and number, a mark when it links a mock-up, when it
  starts or until when it waits for a plan limit, and how long it has been in
  its lane.

The panel draws a move or an add from its own state at once, and sends it to
the worker. Moves go one at a time, in order. It reads the board again on
every `board.changed`, and keeps drawing what the worker has not confirmed
yet on top of what it read, so a card never jumps back while it is saved. A
move that the worker refuses puts the card back and says why in a toast.

Pressing a card selects it. The task's detail, with its body, log, links,
send back, agent and start time, will open beside the board for the selected
card. It waits on the catalogue's drawer, menu, dialog, agent picker and time
input.

The board is a panel and not also a door. A door cannot be drawn with
components, so it would need a second board drawn in HTML. A door also opens
outside any workspace, and the board belongs to the project of the workspace
that it is open in.

## Waiting on the SDK

- **Pull request merges.** The board talks to a small interface of its own,
  `PullRequestSource`, in `extension/src/sources.ts`. Until BuildDog's
  extension SDK has the service, a stand-in reports no merges. The one place
  to wire the real service is marked in that file.
- **Plan limits.** The same file has `LimitSource`, with a stand-in that knows
  no limits, so nothing waits until the real service is wired in the same
  place.
- **The task's detail.** It will be drawn with the SDK's drawer, menu,
  dialog, agent and model picker, and time input, beside the board.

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
