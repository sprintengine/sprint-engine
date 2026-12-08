---
name: sprint-engine
description: Record your work on the Sprint Engine board with the sprint_* tools. Use it whenever you start, continue, pause or finish a piece of work in a project that has a board, and when you notice work worth doing later.
---

# Recording your work on the board

The owner keeps one small task board with five lanes: Triage, Ready, In
progress, In review and Done. It holds the tasks of every project, and the
owner reads it to see what every agent is doing, so keep your own tasks on it
up to date. The tools are cheap; use them.

The tools work on the project that your chat works in. `sprint_list` lists
that project's tasks, `sprint_add` adds to it, and `sprint_take` without an id
takes its next Ready task. You cannot take another project's task.

## When you start

- If you were started for a task, the first message names it. Call
  `sprint_take` with that id before anything else. It records that your chat
  holds the task and answers with the task's body, links and notes.
- If you were asked to do something that is not on the board, call
  `sprint_list` to check that nobody has recorded it already, then call
  `sprint_add` with a short title and `lane: "in_progress"`. Your chat holds
  the new task.
- If `sprint_take` says another agent took the task first, do not work on it.
  Say so and stop.

## While you work

- Call `sprint_note` for what a later reader should know: a decision and why
  you made it, something you found, what is left to do, or why you stopped.
  Keep each note to a few sentences. Do not narrate every step.
- When you open a pull request, attach it straight away with `sprint_link`
  and `kind: "pull_request"`. The task moves to Done by itself when that pull
  request merges, so never move a task to Done yourself. Only a pull request
  on GitHub does this.
- Attach a mock-up you made, or another chat you relied on, with
  `sprint_link` as well.
- When you notice work that is worth doing but is not yours now, add it with
  `sprint_add`. It goes to Triage, where the owner decides on it. Do not add
  tasks to Ready: that is the owner's choice.

## When you need the owner

Call `sprint_review` only when the owner must look at something or decide
something before the work can go on: a design choice, an unclear requirement,
a result to approve. Say in one line what you ask. A pull request that only
needs the usual review does not need this: the task stays In progress while
its pull request is open.

When the owner answers, their note comes back to your chat, or, if your chat
was not started by the board, it is added to the task's log. When you come
back to a task, call `sprint_get` and read the end of the log first.

If a plan limit stopped your work and a message tells you that the limit has
reset, carry on with the task from where you stopped. Call `sprint_get` first
if you no longer have the task in front of you.

## What not to do

- Do not plan, split or reorganise tasks on the board. There are no
  sub-tasks, roles or gates: one task is one piece of work.
- Do not work on a task that another chat holds.
- Do not reopen a task in Done. A fix after Done is a new task.
- If `sprint_get` says that a task is archived, or the board says that the
  task does not exist, the owner has taken it off the board. Stop working on
  it, and do not add it again.
