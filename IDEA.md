# Sprint Engine

A task board for BuildDog that agents keep up to date themselves. The README
explains the board, the tools and the permissions; this page is the short
brief for an agent that works on the extension.

## What it does

- One board for the server, with five lanes: Triage, Ready, In progress, In
  review and Done. Each task belongs to a project. The projects, and the
  features of the chosen one, are listed beside the board with their
  progress, and each viewer chooses which it shows. A board opened from
  inside a project starts on that project.
- The board is a surface panel that the worker owns, so every BuildDog
  client draws it, and every change, an agent's included, shows on every
  open board at once. A card moves by drag or by keyboard, and a task opens
  in a drawer to be read and edited.
- Agents record their own work with seven `sprint_*` MCP tools, and a skill
  tells them when to use each one.
- When the board's setting is on, a task that enters Ready starts a chat for
  it, within a limit of agents at once. Tasks can wait for a start time or
  for a plan limit to reset, and the same check starts both.
- Sending a task back from review sends the owner's note to the chat.
- A task moves to Done when its pull request merges, which BuildDog watches
  for it within its limits for one extension.
- A chat of the board's that a plan limit stopped is told to carry on once
  the limit resets.

## What it needs from BuildDog

- The worker tier, running in the background, with MCP tools and a skill.
- `tools:contribute`, `storage:own`, `workspace:read`, `conversation:own`,
  `pull-requests:read` and `limits:read`. The README says why each one is
  needed.

## Out of scope

- Specifications, roles, gates and breaking up tasks.
- A board of its own for each project. One board for the server, with a
  filter by project, shows everything that the agents are doing in one place.
