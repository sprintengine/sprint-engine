// A refusal of a board operation, with a code a surface can branch on and a
// sentence an agent or a person can act on.

export type OpErrorCode = 'not_found' | 'invalid' | 'conflict' | 'not_allowed' | 'unavailable'

export class OpError extends Error {
  readonly code: OpErrorCode
  constructor(code: OpErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export const notFound = (id: string): OpError =>
  new OpError('not_found', `There is no task ${id} on this board. Call sprint_list to see the tasks.`)
