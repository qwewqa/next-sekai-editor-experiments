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
    trackIo: <T>(promise: Promise<T>) => Promise<T>
}

let activeClock: FakeClock | undefined

export const isFakeClockActive = () => activeClock !== undefined

/** Registers an external async I/O promise with the active fake clock's barrier, if any. */
export const trackAsyncIo = <T>(promise: Promise<T>): Promise<T> =>
    activeClock ? activeClock.trackIo(promise) : promise

/** Yields one event-loop turn without advancing fake timers when the fake clock is active. */
export const nextTurn = () =>
    new Promise<void>((resolve) => {
        if (activeClock) realSetImmediate(resolve)
        else realSetTimeout(resolve, 1)
    })

/**
 * Single-step event-loop-drained fake clock for the save fault matrix.
 * Fires one earliest timer at a time after draining microtasks, `setImmediate` turns, and
 * an explicit refcount barrier for in-flight libuv WebCrypto / Blob I/O so slow CI runners
 * never advance virtual time past timeouts while async I/O is still in flight.
 */
export const createFakeClock = (): FakeClock => {
    let nowMs = realDateNow()
    let perfMs = realPerformanceNow()
    let nextId = 1
    let nextSeq = 1
    const timers = new Map<number, TimerEntry>()
    let mutations = 0
    let pendingIo = 0
    const ioWaiters = new Set<() => void>()

    const realBlobArrayBuffer = Blob.prototype.arrayBuffer
    const realBlobText = Blob.prototype.text
    const realBlobBytes =
        typeof Blob.prototype.bytes === 'function' ? Blob.prototype.bytes : undefined
    const realSubtleDigest = crypto.subtle.digest.bind(crypto.subtle)

    const trackIo = <T>(promise: Promise<T>): Promise<T> => {
        pendingIo++
        mutations++
        const done = () => {
            pendingIo--
            mutations++
            if (pendingIo === 0) {
                for (const wake of ioWaiters) wake()
                ioWaiters.clear()
            }
        }
        promise.then(done, done)
        return promise
    }

    const waitForIo = () =>
        pendingIo === 0
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                  ioWaiters.add(resolve)
              })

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
        trackIo,

        install() {
            activeClock = clock
            Blob.prototype.arrayBuffer = function (this: Blob) {
                return trackIo(realBlobArrayBuffer.call(this))
            }
            Blob.prototype.text = function (this: Blob) {
                return trackIo(realBlobText.call(this))
            }
            if (realBlobBytes) {
                Blob.prototype.bytes = function (this: Blob) {
                    return trackIo(realBlobBytes.call(this))
                }
            }
            crypto.subtle.digest = ((algorithm: AlgorithmIdentifier, data: BufferSource) =>
                trackIo(realSubtleDigest(algorithm, data))) as typeof crypto.subtle.digest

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
            ioWaiters.clear()
            pendingIo = 0
            Blob.prototype.arrayBuffer = realBlobArrayBuffer
            Blob.prototype.text = realBlobText
            if (realBlobBytes) Blob.prototype.bytes = realBlobBytes
            crypto.subtle.digest = realSubtleDigest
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

                if (pendingIo > 0) {
                    await waitForIo()
                    continue
                }

                const next = earliest()
                if (!next) {
                    await new Promise<void>((resolve) => realSetImmediate(resolve))
                    if (!settled && !earliest() && pendingIo === 0) {
                        await new Promise<void>((resolve) => realSetTimeout(resolve, 1))
                    }
                    continue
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
