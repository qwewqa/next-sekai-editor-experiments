export const realSetTimeout = globalThis.setTimeout
export const realClearTimeout = globalThis.clearTimeout
const realSetImmediate = globalThis.setImmediate
const realDateNow = Date.now
const realPerformanceNow = performance.now.bind(performance)

type TimerEntry = {
    id: number
    at: number
    seq: number
    fn: (...args: unknown[]) => void
    args: unknown[]
    unrefd: boolean
    cancelled: boolean
}

type FakeTimerHandle = {
    readonly id: number
    unref: () => FakeTimerHandle
    ref: () => FakeTimerHandle
    hasRef: () => boolean
    refresh: () => FakeTimerHandle
    [Symbol.toPrimitive]: () => number
}

export type FakeClock = {
    install: () => void
    restore: () => void
    driveUntil: <T>(promise: Promise<T>) => Promise<T>
}

let activeClock: FakeClock | undefined

export const isFakeClockActive = () => activeClock !== undefined

/** Yields one event-loop turn without advancing fake timers when the fake clock is active. */
export const nextTurn = () =>
    new Promise<void>((resolve) => {
        if (activeClock) realSetImmediate(resolve)
        else realSetTimeout(resolve, 1)
    })

/**
 * Single-step event-loop-drained fake clock for the save fault matrix.
 * Fires one earliest timer at a time and drains microtasks + `setImmediate` turns (plus a brief
 * real libuv turn before advancing virtual time past a long delay so in-flight WebCrypto / Blob
 * completions settle before timeouts fire).
 */
export const createFakeClock = (): FakeClock => {
    let nowMs = realDateNow()
    let perfMs = realPerformanceNow()
    let nextId = 1
    let nextSeq = 1
    const timers = new Map<number, TimerEntry>()
    let mutations = 0

    const earliest = (): TimerEntry | undefined => {
        let best: TimerEntry | undefined
        for (const entry of timers.values()) {
            if (entry.cancelled || entry.unrefd) continue
            if (!best || entry.at < best.at || (entry.at === best.at && entry.seq < best.seq))
                best = entry
        }
        return best
    }

    const drainImmediate = async () => {
        for (let idle = 0; idle < 3;) {
            const before = mutations
            await new Promise<void>((resolve) => realSetImmediate(resolve))
            if (mutations !== before) idle = 0
            else idle++
        }
    }

    const clock: FakeClock = {
        install() {
            activeClock = clock
            globalThis.setTimeout = ((
                fn: (...args: unknown[]) => void,
                delay?: number,
                ...args: unknown[]
            ) => {
                const ms = Number.isFinite(delay) ? Math.max(0, Number(delay)) : 0
                const entry: TimerEntry = {
                    id: nextId++,
                    at: perfMs + ms,
                    seq: nextSeq++,
                    fn,
                    args,
                    unrefd: false,
                    cancelled: false,
                }
                timers.set(entry.id, entry)
                mutations++
                const handle: FakeTimerHandle = {
                    id: entry.id,
                    unref() {
                        entry.unrefd = true
                        return handle
                    },
                    ref() {
                        entry.unrefd = false
                        return handle
                    },
                    hasRef: () => !entry.unrefd,
                    refresh() {
                        if (!entry.cancelled) {
                            entry.at = perfMs + ms
                            entry.seq = nextSeq++
                            mutations++
                        }
                        return handle
                    },
                    [Symbol.toPrimitive]: () => entry.id,
                }
                return handle as unknown as ReturnType<typeof setTimeout>
            }) as typeof setTimeout

            globalThis.clearTimeout = ((handle: unknown) => {
                const id =
                    typeof handle === 'number'
                        ? handle
                        : handle && typeof handle === 'object' && 'id' in handle
                          ? Number((handle as { id: unknown }).id)
                          : Number.NaN
                const entry = timers.get(id)
                if (entry) {
                    entry.cancelled = true
                    timers.delete(id)
                    mutations++
                }
            }) as typeof clearTimeout

            Date.now = () => Math.floor(nowMs)
            performance.now = () => perfMs
        },

        restore() {
            timers.clear()
            globalThis.setTimeout = realSetTimeout
            globalThis.clearTimeout = realClearTimeout
            Date.now = realDateNow
            performance.now = realPerformanceNow
            if (activeClock === clock) activeClock = undefined
        },

        async driveUntil<T>(promise: Promise<T>): Promise<T> {
            let settled = false
            let value!: T
            let rejection: unknown
            let rejected = false
            void promise.then(
                (v) => {
                    settled = true
                    value = v
                },
                (err: unknown) => {
                    settled = true
                    rejected = true
                    rejection = err
                },
            )

            while (!settled) {
                await drainImmediate()
                if (settled) break

                let next = earliest()
                if (!next) {
                    // Waiting on libuv thread-pool work (WebCrypto / Blob I/O): yield briefly.
                    await new Promise<void>((resolve) => realSetTimeout(resolve, 1))
                    continue
                }

                if (next.at > perfMs + 5) {
                    // Before jumping virtual time past a long timer, let any in-flight WebCrypto or
                    // Blob read finish on libuv so fast operations never trigger false timeouts.
                    const before = mutations
                    await new Promise<void>((resolve) => realSetTimeout(resolve, 4))
                    await drainImmediate()
                    if (settled) break
                    if (mutations !== before) continue
                    next = earliest()
                    if (!next) continue
                }

                timers.delete(next.id)
                next.cancelled = true
                const delta = Math.max(0, next.at - perfMs)
                perfMs += delta
                nowMs += delta
                mutations++
                next.fn(...next.args)
            }

            if (rejected) throw rejection
            return value
        },
    }

    return clock
}

export const withFakeClock = async <T>(fn: (clock: FakeClock) => Promise<T>): Promise<T> => {
    const clock = createFakeClock()
    clock.install()
    try {
        return await fn(clock)
    } finally {
        clock.restore()
    }
}
