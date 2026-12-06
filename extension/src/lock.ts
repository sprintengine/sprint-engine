// One lock per key, held across awaits.
//
// BuildDog runs one worker process per extension, but it hands that process
// every call as it arrives: two agents calling sprint_take at once run two
// handlers side by side, and each awaits storage. Without a lock both could
// read "nobody holds it" before either writes. Every change to a board runs
// inside `withLock(boardRoot, ...)`, so changes to one board happen one after
// another, while two boards never wait on each other.

export type KeyedLock = <T>(key: string, work: () => Promise<T>) => Promise<T>

export function createKeyedLock(): KeyedLock {
  const tails = new Map<string, Promise<unknown>>()
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const before = tails.get(key) ?? Promise.resolve()
    let release = (): void => {}
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = before.then(() => mine)
    tails.set(key, tail)
    await before
    try {
      return await work()
    } finally {
      release()
      if (tails.get(key) === tail) tails.delete(key)
    }
  }
}
