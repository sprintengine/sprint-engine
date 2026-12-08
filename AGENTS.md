# Sprint Engine — a BuildDog extension

This project is a BuildDog extension, written with
`@builddog/extension-sdk`. It never compiles against the app's source: the
SDK is the whole contract.

**Read first:** the extension guide. Call BuildDog's
`extension.guide` tool (on the `sprintengine-studio` MCP server) with topic
`start` before changing anything; its other topics answer "which surface",
"which API", "which permission" and "why won't it load". Without BuildDog's tools
the same topics are the files in `node_modules/@builddog/extension-sdk/guide/`
(after `npm install`). The SDK's own README is
`node_modules/@builddog/extension-sdk/README.md`, and its type declarations in
`node_modules/@builddog/extension-sdk/dist/*.d.ts` are the authority on every
signature. What the extension is for is in `IDEA.md`.

## Layout

| Path                          | What it is                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extension/`                  | The extension, as BuildDog loads it: no build step. `npm run dev` loads this folder where it is, and `npm run pack` packs it                                                          |
| `extension/extension.json`    | What the extension is, what it adds to BuildDog, and the permissions it asks for. Every `entry` and `main` names a source file in `extension/src/`                                    |
| `extension/src/`              | Source, TypeScript as written, all of it run by the worker. `src/main.ts` exports `activate(studio)`; `src/panel.ts` defines the board's surface panel with `definePanel`        |
| `test/`                       | `manifest.ts` hands tests the validated manifest; `*.test.ts` are your tests                                                                                                        |
| `scripts/check-toolchain.mjs` | Is this machine ready: Node, npm, git, the SDK installed, extension.json valid                                                                                                      |

## Commands

```sh
npm install
node scripts/check-toolchain.mjs   # is this machine ready
npm run dev          # load extension/ into the running BuildDog, check it and reload it on every save
npm run check        # typecheck, tests, then builddog-extension check — run before calling anything done
npm test             # test/*.test.ts with node --test, TypeScript loaded as BuildDog loads it
npm run validate     # extension.json as BuildDog reads it
npm run pack         # the folder to publish
npm run keygen       # once: a signing key in ~/.builddog/keys/sprint-engine.key (never in this repo)
npx --no-install builddog-extension add main|mcp|settings|door   # add a part: files, test, contributions, permissions
```

`npm run dev` keeps running: it loads `extension/` into BuildDog as a
development folder and reloads it each time a file in it is saved. The first
time, approve it once in BuildDog (Settings → Extensions). After every reload it
checks the extension (`--check`: the manifest, the worker activated against
the SDK's fake host, each surface's imports) and writes a PNG of each surface
to `extension/.sprintengine/shots/` (`--shot`): open the picture to see what
you drew. `npx --no-install builddog-extension shot` takes one on demand.
`.sprintengine/` is git-ignored, and BuildDog skips dotted folders, so the shots
never ship.

## How the source loads

BuildDog loads the files in `extension/` as they are; nothing is compiled.

- Every file runs in the worker (`main`), in Node. BuildDog strips its types with Node's own
  transpiler, so write only erasable TypeScript (no `enum`, no `namespace`;
  `tsc` refuses them here), and import relative files without an extension.
- The board is a surface panel (`"ui": "surface"`, with no `entry`). The
  worker owns it: `extension/src/panel.ts` builds its layout with the
  builders of `@builddog/extension-sdk/surfaces` (`bind`, `each`, `call`,
  `action` and the components), defines it with `definePanel`, and hands it
  to `studio.registerPanels` when `studio.supports('surface-panels')`. No code
  of the extension runs in a client: a client draws the layout from the
  shared model and its own view, and sends named actions that the panel's
  handlers answer. Use the builders, not JSX, because BuildDog does not
  compile JSX in a worker that loads from source. Read the guide's
  `components` topic, section "Surface panels".
- BuildDog ends a call when it answers, and refuses anything that work set
  going by that call asks of it afterwards. Work that outlives a tool call, a
  viewer's action or a panel's load runs as the worker's own work: it is
  started from `activate`, or run in the panel's `AsyncResource`. The test
  harness refuses late calls as BuildDog does, and `settled()` fails on one.
- `tsc` is the only type check: run `npm run typecheck` (or `npm run check`).

## Tests

Write tests in TypeScript as `test/*.test.ts` with `node:test` and
`node:assert`. `npm test` runs every test file with `node --test`, loading
TypeScript the way BuildDog loads the extension. Import the source extensionless
(`../extension/src/main`) and drive it with `createFakeMainHost` from
`@builddog/extension-sdk/testing`, handing it `manifest` from `./manifest`: it
keeps BuildDog's rules, so a missing permission fails here rather than in
BuildDog. `test/harness.ts` sets the worker up on it. Look at the drawing in
the shots that `npm run dev` writes.

The board's panel is tested whole in `test/panel.test.ts`: `openSurface`
from `@builddog/extension-sdk/testing` opens it in a headless viewer that
runs BuildDog's own surface reader, as a client does. Open two viewers to see
one's change reach the other, `hold()` and `release()` a viewer to stand in
for a slow connection, and read `refusals`, `errors` and `warnings`. A viewer
draws at most 5,000 components and counts the cards that its filter hides,
and a condition that reads a path with no value draws nothing, so the model
stores every value that a condition reads.

## Rules

- Everything the extension adds is declared in `extension/extension.json`:
  the board's panel, the MCP tools and the skill. The worker registers the
  panel and the tools that the manifest declares, and nothing else. Keep
  `tier` the least that carries what it declares, and `permissions` minimal:
  they are shown to the person installing, and BuildDog enforces many of
  them.
- The panel's layout draws only from the data. The shared model of each
  workspace holds what every viewer there sees, within 448 KiB; each viewer's
  own data under `/view` holds its filter, its drawer and its drafts, within
  32 KiB. A change goes through a named action, and its handler either
  returns, which applies it, or calls `edit.refuse` with a sentence. A viewer
  that may only look is refused every action, so its `/view/canOperate` is
  false and the layout hides every control that changes the board.
- Agents are chats: start them with the conversation service in the worker.
  A chat that a person opens from the panel uses the catalogue's `openChat`.
  There is no terminal-agent API.
- Store data with `getModuleStorage(studio)` in the worker, never in files in
  the home folder. Reach secrets and GitHub through the brokers, never by
  holding a token.
- Text an agent or a web page produced is untrusted input: never evaluate it,
  and never let it choose a path, a URL or a command unchecked.
- Never commit `*.key` / `*.pem`.
