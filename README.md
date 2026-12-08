# Sprint Engine

Sprint Engine is a task board for BuildDog that agents keep up to date
themselves. It has five lanes, and the projects on the server are listed
beside it with how far along each one is. There is one board for the server,
and each task belongs to a project. Agents record their own work on it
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

A feature is a named group of tasks within one project. Two projects may each
have a feature of the same name. The board counts each project's and each
feature's tasks in every lane, and draws their progress.

## How agents record their work

The extension gives every agent in BuildDog seven tools, and a skill that
tells agents to record their work and how. Each call is linked to the chat
that made it, from the call's own metadata, so an agent never has to say which
project it means, and the chat that takes a task is recorded as its holder.

| Tool | What it is for |
| --- | --- |
| `sprint_list` | Lists the tasks of the project that the calling chat works in, as short rows: id, title, lane, feature, holder and any question for you. It never returns bodies, so it is cheap. It takes `lane`, `feature`, `text` and `includeDone`, all optional. Done is left out unless asked for. |
| `sprint_get` | Reads one task in full, with its body, links and log. It takes `id`. A chat may read a task of any project. |
| `sprint_add` | Records a task. It takes `title`, and optionally `body`, `feature`, `lane` and `links`. An agent adds to Triage, or to In progress when it is doing the work itself, and then its chat holds the task. Agents cannot add to Ready. |
| `sprint_take` | Takes a Ready task, so that the calling chat holds it. It takes `id`, or no id for the project's next Ready task in your order. A chat cannot take another project's task. Taking is atomic: two agents can never hold one task. |
| `sprint_note` | Adds a note to a task's log. It takes `id` and `text`. It is refused on another project's task. |
| `sprint_link` | Attaches a link. It takes `id`, `kind` (`pull_request`, `mockup`, `chat` or `other`), `url` and an optional `title`. It is refused on a task that another chat holds, and on another project's task. Addresses of the app's own chats are refused, because the holder is recorded from the call. |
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

The board is one for the server, so the number of agents at once counts the
chats of every project. A task's chat starts in a workspace of the task's own
project: the one that the board was last opened from in that project, while it
is open, or else any open workspace of it.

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

There is one board for the server, in the extension's own storage. BuildDog
keeps that storage outside every project's folder, so it never shows in
`git status`. Each task names its project by the folder of the project's main
checkout. A chat working in a worktree belongs to the same project as your own
checkout, and an agent's tools list, add and take only the tasks of the
project that its chat works in. Task ids are one series for the whole board.

Each task is one stored value, and so is each feature. Beside them an index
keeps one short row per task, so listing the board reads one value and never a
task's body. That one index holds the live tasks of every project on the
server, and BuildDog stores a value of at most 1 MB. A full index refuses a
new task with a sentence that asks you to archive tasks in Done. A row takes
about 250 bytes for a task with a short title, so the index holds about 4,000
live tasks, and fewer when their titles are long. Archived tasks have their rows in a value of their own, with the same
limit. A lost index is rebuilt from the tasks.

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
one that the index lost. The first time the worker reads the board after it
starts, it also compares the index with the stored tasks and features. It adds
a row for each record that the index lacks, and drops each row whose record is
gone.

## How a take stays atomic

BuildDog runs one worker process for the extension, but it hands that process
each call as it arrives, so two agents calling `sprint_take` at the same
moment run side by side. Every change to the board therefore runs under one
lock inside the worker: the change reads the task, decides, writes the task
and the index, and only then lets the next change begin. The second of two takes reads the task after the first one
saved its holder, and is refused. A chat the board is starting for a task is
recorded under the same lock, and a take that names that task waits for it.

The guarantee holds within one running BuildDog. Two BuildDog servers running
at once against one storage would each run a worker, and the storage service
offers no conditional write that could settle a race between them.

## The worker runs in the background

The board has to hear things that no tool call carries: one of its chats
finishing a turn, which frees a place for the next Ready task; a pull request
merging; a plan limit resetting. An on-demand worker is stopped after five idle
minutes, and its listeners stop with it. The other way to hear chats finish is
an event that needs permission to read every chat on the machine. A background
worker needs no more than the chats it started.

BuildDog ends a call when it answers, and refuses anything that work set going
by that call asks of it afterwards. The board is drawn again after an agent's
tool call, a viewer's action or the panel's load has changed it, often after
that call has answered. So drawing the board runs as the worker's own work,
which a background worker may do at any time. The test harness refuses such
calls the way BuildDog does, so a test fails if some work outlives its call.

## Permissions

| Permission | Why the board needs it |
| --- | --- |
| `tools:contribute` | To give agents the seven `sprint_*` tools. |
| `storage:own` | To keep the board in the extension's own storage. |
| `workspace:read` | To find the project of the workspace that a call or a viewer comes from, and a workspace to start chats in. |
| `conversation:own` | To start chats for Ready tasks, send them your notes, see whether they are still working, and tell them to carry on after a plan limit resets. |
| `pull-requests:read` | To have BuildDog watch the pull requests that tasks link, so that a task moves to Done when its pull request merges. |
| `limits:read` | To read your plans' limits, so that the board starts no chat on a CLI and model at its limit, can start a task when a limit resets, and can see that a limit stopped one of its chats. |

It asks for nothing else. It never reads your own chats, and it never runs
agents with looser permissions than you chose. Without `pull-requests:read`,
no task moves to Done by itself. Without `limits:read`, nothing waits for a
plan limit, and a start at the limit's reset is refused with a sentence that
says why.

## The board panel

The board is a surface panel. The worker owns it: it builds the layout from
the catalogue's components with the SDK's builders, keeps the data, and
answers every action. Every BuildDog client draws it with its own controls,
in a window, in a browser tab or on a paired device, in light and dark. Its
source is `extension/src/panel.ts`, with what it shows worked out in
`extension/src/board.ts`, `extension/src/cards.ts` and
`extension/src/detail.ts`. The panel's actions run the owner's operations in
`extension/src/owner.ts`, which check what a client sent and refuse with a
sentence.

- The header has a field that adds a task to Triage, the board's agent, the
  switch that lets agents pick up Ready tasks, with how many may work at
  once, and a button that lists the archived tasks. The board's agent is the
  CLI and model that a task without its own runs on, chosen with BuildDog's
  own agent picker. The worker turns pick-up on only for a board with a
  default CLI, so without one the switch is off and disabled, and a short
  sentence beside the picker says what to do.
- Beside the board, "Every project" comes first, then each project by its
  folder's name, each with how many of its tasks are done and a bar of done,
  in review, in progress and the rest. Pressing a row shows only that
  project's tasks. The chosen project's features are listed under it, and
  pressing one shows only its tasks. A field under the list adds a feature to
  the chosen project. A project is listed while it has tasks or features, or
  while the board is open in one of its workspaces.
- A board opened from inside a project starts on that project, and one press
  on "Every project" shows them all. A board opened outside any project shows
  every project. What a viewer shows is its own, so choosing a project in one
  window changes no other window. While every project is shown, each card
  ends with its project's name.
- A task added while a project or a feature is shown goes to it. While every
  project is shown, it goes to the project that the board was opened from,
  and a board opened outside any project asks you to choose one first.
- The five lanes each have their stage's glyph, their count, and words that
  say what an empty lane means. A card moves by drag, or by Option and an
  arrow key (Alt off macOS), to any lane, Done included, because the owner
  may move a task anywhere. Its context menu also moves it to the end of any
  other lane, archives it, or deletes it after asking.
- A card shows the title and one supporting line: the question for you in
  review, why the board could not start a chat for it, or else its latest
  note. Its footer shows the agent's CLI as its mark with the model in the
  tooltip, a working mark while one of the board's chats works on it, the
  pull request's mark and number, a mark when it links a mock-up, when it
  starts or until when it waits for a plan limit, and how long it has been in
  its lane.

A move is drawn at once and sent when you let go. The worker places the card
before the card that it was dropped in front of, and every open board draws
the move. A move that the worker refuses, such as one of a task that an agent
moved meanwhile, puts the card back, and BuildDog shows the worker's
sentence. A change that an agent makes through the tools reaches every open
board in the same way.

Every press names the task that it acts on. A press that is sent twice is
done once. A second add or note of the same text that a window sends before
it has drawn the first one is refused. The worker tells it by the revision of
the board that the window had drawn, and by the length of the log that it
showed, so the same words added again on purpose go in, however soon. A
second Done, move or delete finds the task already changed and is refused
with a sentence that says where it is now.
Starting an agent never makes a press wait: the press records when the task
starts, and the worker's own queue starts the chat.

The board's queue creates chats, and sends to or stops them, as the worker's
own work, so BuildDog does not check that work against the viewer who pressed.
The board checks it instead. A press that would start an agent, such as a
start, turning pick-up on, or a move into Ready while the board picks tasks
up, needs the right to create chats. A press that would stop or message a
chat that the board started, such as Send back, an archive or a move back to
Triage, needs the right to operate chats. Your own windows hold both. A paired
device without them is refused with a sentence, and its start controls are
disabled. The check reads the task under the board's lock, at the moment of
the change.

BuildDog refuses every action of a viewer that may only look, such as a paired
device without leave to change extensions. Such a viewer is shown the board
without the fields, switches, menus and buttons that change it, and its cards
do not move.

### Many tasks

A lane draws its first 50 tasks in your order, and Done draws the 20 that
entered it last. Each lane's count is its real total for what the viewer
shows, and a lane that is cut ends with a line such as "12 more tasks are not
shown." A task that you have just added or moved, or have open in the drawer,
is drawn within those 50 even when its place is further down. A card's title and
supporting line are cut to 120 characters, and the agent's names to 64. The
full text stays in the task.

BuildDog keeps a panel's shared model for each workspace that a viewer opens
it from, and a model holds at most 448 KiB. A viewer draws at most 5,000
components, and it counts the cards that its filter hides. So the worker
builds the board once and writes into the model of each workspace only the
cards of the filters that its viewers use, each card naming the filters that
draw it. A model holds at most 300 cards and 400 KiB. When several viewers' filters
together would hold more, each lane draws fewer cards, down to one.

### The task's drawer

Pressing a card opens BuildDog's drawer over the board, titled with the
task's title. The task's full detail is read when the drawer opens, and goes
into that viewer's own data, never into what every viewer shares. Inside, in
this order and with no labels:

- the name of the task's project;
- the agent's one-line question, and your answer, while the task is In
  review: Done moves it to Done, and Send back saves your note in its log and
  moves it back. The worker wakes the chat that holds it when the board
  started that chat, and the drawer says when the note could not reach a
  chat;
- the body, as rendered Markdown;
- Edit and Archive, or Restore and Delete for an archived task. A delete asks
  first, because it cannot be undone. Edit changes the title and the body in
  place, and a field that someone else changed meanwhile is not overwritten;
- for a task in Triage or Ready, when it starts: as soon as an agent is free,
  at a set time, or when its plan limit resets. A set time starts on the next
  whole hour, and the time field under it changes it. The limit's reset is
  offered only for a CLI whose limits BuildDog reports. A fourth choice takes
  the start back, and says what the task does then;
- its agent, chosen with BuildDog's picker. The picker shows the board's
  agent until you choose one for the task, and a button puts the task back on
  the board's agent;
- the links: the chat that holds the task, with its agent's mark, then each
  pull request with its number and a mark that says whether it is open,
  merged or closed, then mock-ups, chats and any other address. Pressing a
  chat brings it forward in BuildDog's window. A field under them adds a
  link;
- a field that adds your note, then the log of notes, newest first, each with
  how long ago it was written.

A viewer's own data holds at most 32 KiB, so the drawer holds at most 12,000
characters of the body, 10 links and the 30 newest notes, each cut short,
with a sentence for the rest. A long task gives up the end of its body first,
then its older notes, then its last links, until it fits. The drawer holds a
task or the archive's list, never both. While you edit, the body is in the edit's field rather
than shown, and a task whose title and body take more than 16 KiB cannot be
edited on the board. The full text stays in the task.

The button in the header opens the drawer on the archived tasks of what the
viewer shows, the most recently changed first, and pressing one opens it.

The picker also reports an effort for the model. The board does not keep it,
because BuildDog's conversation service cannot start a chat with an effort
yet.

## Working on it

The SDK is not on npm yet, so the repository carries a packed copy in
`vendor/`, and `package.json` depends on that file. The copy is version
4.0.0-beta.1, packed from BuildDog's `feat/extension-surfaces` branch with
`npm ci --ignore-scripts`, then `npm run build` and `npm pack` in
`packages/extension-sdk`. Its version did not change from the copy before it,
so `package-lock.json` carries the new file's integrity, and `npm ci`
installs it rather than an older copy from npm's cache. The copy is temporary.
Once `@builddog/extension-sdk` is published on npm, `package.json` will depend
on the published version and `vendor/` will be deleted.

```sh
npm install
npm run check   # typecheck, lint, tests, then the SDK's check of the extension
npm run dev     # load the extension into the BuildDog on this machine, and reload on save
```

The tests run against the SDK's fake host, which keeps BuildDog's rules for
permissions, storage and chats. The panel's tests open the board in the SDK's
headless viewer, which runs BuildDog's own surface reader as a client does.

## Licence

MIT, the same licence as BuildDog's extension SDK, so that code moves freely
between the two. See `LICENSE`.
