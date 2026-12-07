// What the task's drawer draws, worked out from the task that the worker's
// `task.detail` answered. Nothing here touches BuildDog or the components
// runtime, so the tests call it directly.
//
// The drawer opens over the board, and BuildDog checks the board and the
// drawer as one render against its limits of 5,000 nodes and 512 KiB. A task
// can hold a body of 100,000 characters, 20 links of 2,000 characters each and
// 200 notes of 4,000, so the drawer cuts what it draws: the body to a length
// that Markdown takes, a bounded number of links and of the newest notes, each
// cut short, with a sentence for the rest. The full text stays in the task.
//
// BuildDog measures a render as the JSON of its props, where a control
// character or a lone half of a surrogate pair is written six characters
// long. So the drawer drops those before it cuts anything, and the costliest
// character left is one that JSON writes two characters long, such as a quote.

import type { IconName } from '@builddog/extension-sdk/components'

import type { TaskDetail } from '../methods'
import { describeWho, type Link, normaliseUrl, type Note, oneLine, type Who } from '../model'
import { pullRequestNumber } from './view'

/** The characters of the body that the drawer draws. */
export const BODY_SHOWN = 20_000
/** The longest body that the drawer can edit: the catalogue's cap on a Textarea's value. */
export const BODY_EDIT_MAX = 16_384
/** The links that the drawer draws, the chat that holds the task included. */
export const LINKS_SHOWN = 10
/** The characters of a link's words. */
export const LINK_TEXT_MAX = 120
/** The newest notes that the drawer draws. */
export const NOTES_SHOWN = 30
/** The characters of a note that the drawer draws. */
export const NOTE_TEXT_MAX = 400
/** The characters of the drawer's title, which is the task's own. */
export const DRAWER_TITLE_MAX = 200
/** The characters of the review request. */
export const REVIEW_MAX = 200
/** The characters of the words that say who wrote a note. */
const WHO_MAX = 120
/** The longest address that a Link takes. */
const HREF_MAX = 2048

/**
 * Text as the drawer draws it on more than one line: without control
 * characters, except the line break and the tab, and without lone halves of a
 * surrogate pair. A carriage return goes too, so a Windows line end becomes a
 * plain one.
 */
export function drawable(text: string): string {
  return text.replace(/(?![\n\t])\p{Cc}|\p{Cs}/gu, '')
}

/** The body as the drawer draws it, and whether it was cut. */
export function bodyToDraw(raw: string): { text: string; cut: boolean } {
  const body = drawable(raw)
  if (body.length <= BODY_SHOWN) return { text: body, cut: false }
  // Cut on a line break where one is near, so that a block of Markdown is not split in its middle.
  let end = BODY_SHOWN
  const lineBreak = body.lastIndexOf('\n', end)
  if (lineBreak > BODY_SHOWN - 2000) end = lineBreak
  // Never split a surrogate pair.
  const code = body.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return { text: body.slice(0, end), cut: true }
}

/** A chat that the person can bring forward: the window's name for it, and its agent. */
export type ChatTarget = { workspaceId: string; agentId: string }

// The app's own address of a chat, which only the owner may link:
// builddog://chat/<environment>/<chat>?agent=<agent>, or, as an older build
// wrote it, builddog://chat/<chat>?agent=<agent>. The chat's id is the
// workspace that the window names it by. Ids are letters, digits, "_" and "-".
const CHAT_ADDRESS = /^builddog:\/\/chat\/(?:[A-Za-z0-9_-]{1,128}\/)?([A-Za-z0-9_-]{1,128})\/?\?agent=([A-Za-z0-9_-]{1,128})$/

/** The chat that an app address names, or null for any other address, or one that names no agent. */
export function chatTarget(url: string): ChatTarget | null {
  const match = CHAT_ADDRESS.exec(url.trim())
  return match ? { workspaceId: match[1] as string, agentId: match[2] as string } : null
}

/** Where pressing a link goes: a web address, a chat in the app, or nowhere that the panel can reach. */
export type LinkTarget = { kind: 'href'; href: string } | { kind: 'chat'; chat: ChatTarget } | { kind: 'none' }

/** One link as the drawer draws it: a mark, the words, and where a press goes. */
export type LinkPart = {
  key: string
  /** The mark before the words: an icon, or the agent of the chat that holds the task. */
  mark: { kind: 'icon'; name: IconName; label: string } | { kind: 'agent'; cli: string; model?: string }
  text: string
  target: LinkTarget
}

function targetOf(url: string): LinkTarget {
  const chat = chatTarget(url)
  if (chat) return { kind: 'chat', chat }
  // An address that holds a character that JSON writes long is not drawn as a link, and only its words are shown.
  if (/^https?:\/\//i.test(url) && url.length <= HREF_MAX && !/\p{Cc}|\p{Cs}/u.test(url)) return { kind: 'href', href: url }
  return { kind: 'none' }
}

const words = (text: string | undefined, fallback: string): string => oneLine(text ?? '', LINK_TEXT_MAX) || oneLine(fallback, LINK_TEXT_MAX)

function linkPart(link: Link, index: number, detail: TaskDetail): LinkPart {
  const key = `link-${index}`
  const target = targetOf(link.url)
  switch (link.kind) {
    case 'pull_request': {
      const number = pullRequestNumber(link.url)
      const merged = detail.task.merged?.includes(normaliseUrl(link.url)) ?? false
      const closed = !merged && detail.closed.includes(link.url)
      const state = merged ? 'merged' : closed ? 'closed' : 'open'
      const name: IconName = merged ? 'pull-request-merged' : closed ? 'pull-request-closed' : 'pull-request'
      const label = merged ? 'Merged pull request' : closed ? 'Closed pull request' : 'Open pull request'
      const numbered = number === null ? null : `#${number}`
      const text = numbered ? (link.title ? `${numbered} ${oneLine(link.title, LINK_TEXT_MAX)}` : `Pull request ${numbered}`) : words(link.title, link.url)
      return { key: `${key}-${state}`, mark: { kind: 'icon', name, label }, text: oneLine(text, LINK_TEXT_MAX), target }
    }
    case 'mockup':
      return { key, mark: { kind: 'icon', name: 'mockup', label: 'Mock-up' }, text: words(link.title, link.url), target }
    case 'chat':
      return { key, mark: { kind: 'icon', name: 'chat', label: 'Chat' }, text: words(link.title, link.url), target }
    default:
      return { key, mark: { kind: 'icon', name: 'link', label: 'Link' }, text: words(link.title, link.url), target }
  }
}

/**
 * The links that the drawer draws, in this order: the chat that holds the
 * task, its pull requests, then its other links as they were added. The chat
 * that holds it is drawn with its agent's mark, and named by its name when the
 * board started it.
 */
export function linksOf(detail: TaskDetail): { links: LinkPart[]; hidden: number } {
  const { task } = detail
  const all: LinkPart[] = []
  if (task.holder) {
    all.push({
      key: 'holder',
      mark: task.holder.cliId
        ? { kind: 'agent', cli: oneLine(task.holder.cliId, 64), ...(task.holder.model ? { model: oneLine(task.holder.model, 64) } : {}) }
        : { kind: 'icon', name: 'chat', label: 'Chat' },
      text: words(detail.chatName, 'Its chat'),
      target: { kind: 'chat', chat: { workspaceId: task.holder.workspaceId, agentId: task.holder.agentId } },
    })
  }
  const order = (link: Link) => (link.kind === 'pull_request' ? 0 : 1)
  const links = task.links.map((link, index) => ({ link, index })).sort((a, b) => order(a.link) - order(b.link) || a.index - b.index)
  for (const { link, index } of links) all.push(linkPart(link, index, detail))
  return { links: all.slice(0, LINKS_SHOWN), hidden: Math.max(0, all.length - LINKS_SHOWN) }
}

/** The sentence under the links for the ones that the drawer does not draw. */
export function hiddenLinkWords(hidden: number): string {
  return `${hidden} more ${hidden === 1 ? 'link is' : 'links are'} not shown.`
}

/** Who wrote a note, as the log draws it: words, or the mark of the agent's CLI. */
export type WhoPart = { kind: 'words'; text: string } | { kind: 'agent'; cli: string }

export function whoOf(who: Who): WhoPart {
  if (who.kind === 'owner') return { kind: 'words', text: 'You' }
  if (who.kind === 'engine') return { kind: 'words', text: 'Sprint Engine' }
  // An agent's entry always reads as an agent's, whatever its chat is called.
  if (who.unverified || !who.cliId) {
    const text = oneLine(describeWho(who).replace(/, in the chat named .*$/, ''), WHO_MAX)
    return { kind: 'words', text: text.charAt(0).toUpperCase() + text.slice(1) }
  }
  return { kind: 'agent', cli: oneLine(who.cliId, 64) }
}

/** One note as the log draws it. */
export type NotePart = { key: string; at: number; who: WhoPart; text: string }

/** The newest notes, newest first, each cut short, and how many older ones the log leaves out. */
export function notesOf(log: readonly Note[], dropped = 0): { notes: NotePart[]; hidden: number } {
  const newest = log.slice(-NOTES_SHOWN).reverse()
  const first = log.length - newest.length
  const notes = newest.map((note, i) => ({
    key: `note-${log.length - 1 - i}`,
    at: note.at,
    who: whoOf(note.who),
    text: oneLine(note.text, NOTE_TEXT_MAX),
  }))
  return { notes, hidden: first + dropped }
}

/** The sentence under the log for the notes that it does not draw. */
export function hiddenNoteWords(hidden: number): string {
  return `${hidden} older ${hidden === 1 ? 'note is' : 'notes are'} not shown.`
}
