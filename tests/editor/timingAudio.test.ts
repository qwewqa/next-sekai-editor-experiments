import assert from 'node:assert/strict'
import { setMaxListeners } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'
import 'vue'
import { createPlayerAudio } from '../../src/playerAudio'
import {
    clearTimingClickCache,
    computeTimingMixGains,
    getTimingClickBuffers,
    renderTimingClickSamples,
} from '../../src/timingClicks'

// Stub editor modules that player.ts imports at load time.
const here = (path: string) => new URL(path, import.meta.url).href
const stubs: Record<string, string> = {
    [here('../../src/history/index.ts')]:
        `import { shallowRef } from 'vue'; export const state = shallowRef({ bgm: { offset: 0 } })`,
    [here('../../src/history/bgm.ts')]:
        `import { computed } from 'vue'; import { state } from './index.ts'; export const playbackBgm = computed(() => state.value.bgm)`,
    [here('../../src/history/bpms.ts')]:
        `import { shallowRef } from 'vue'; export const bpms = shallowRef([])`,
    [here('../../src/history/store.ts')]:
        `import { shallowRef } from 'vue'; export const store = shallowRef({})`,
    [here('../../src/settings.ts')]:
        'export const settings = { playBgmVolume: 100, playSfxVolume: 100, timingBgmVolume: 40, timingClickVolume: 80, playPreviewDuration: 200 }',
    [here('../../src/preview/assets/index.ts')]: `
        import { shallowRef } from 'vue'
        export const sfxSlots = []
        export const assetSession = {
            slots: { effect: shallowRef({ state: 'ready', value: undefined }) },
            ensure() {},
        }
        export const setAudioDecoder = () => {}
    `,
}
registerHooks({
    load: (url, context, next) =>
        url in stubs
            ? { format: 'module', shortCircuit: true, source: stubs[url] }
            : next(url, context),
})

type SetterLog = string[]

class MockParam {
    value = 1
    events: {
        method: 'set' | 'ramp' | 'target' | 'cancel'
        value?: number
        time: number
        tc?: number
    }[] = []
    setValueAtTime(value: number, time: number) {
        this.value = value
        this.events.push({ method: 'set', value, time })
    }
    linearRampToValueAtTime(value: number, time: number) {
        this.value = value
        this.events.push({ method: 'ramp', value, time })
    }
    setTargetAtTime(value: number, time: number, tc: number) {
        this.value = value
        this.events.push({ method: 'target', value, time, tc })
    }
    cancelScheduledValues(time: number) {
        this.events.push({ method: 'cancel', time })
    }
}

class MockBufferSource {
    private _buffer: AudioBuffer | null = null
    private _loop = false
    private _loopStart = 0
    private _loopEnd = 0
    readonly playbackRate: MockParam
    readonly detune: MockParam
    readonly setterOrder: SetterLog = []
    onended: (() => void) | null = null
    starts: number[][] = []
    stops: (number | undefined)[] = []
    connectedTo: unknown[] = []
    disconnects = 0

    constructor() {
        const order = this.setterOrder
        const rateParam = new MockParam()
        const origRateSet = Object.getOwnPropertyDescriptor(MockParam.prototype, 'value')
        this.playbackRate = new Proxy(rateParam, {
            set(target, prop, val, receiver) {
                if (prop === 'value') order.push('playbackRate')
                return origRateSet
                    ? Reflect.set(target, prop, val, receiver)
                    : ((target.value = val as number), true)
            },
        })
        const detuneParam = new MockParam()
        this.detune = new Proxy(detuneParam, {
            set(target, prop, val) {
                if (prop === 'value') order.push('detune')
                target.value = val as number
                return true
            },
        })
    }

    get buffer() {
        return this._buffer
    }
    set buffer(val: AudioBuffer | null) {
        this.setterOrder.push('buffer')
        this._buffer = val
    }

    get loop() {
        return this._loop
    }
    set loop(val: boolean) {
        this.setterOrder.push('loop')
        this._loop = val
    }

    get loopStart() {
        return this._loopStart
    }
    set loopStart(val: number) {
        this.setterOrder.push('loopStart')
        this._loopStart = val
    }

    get loopEnd() {
        return this._loopEnd
    }
    set loopEnd(val: number) {
        this.setterOrder.push('loopEnd')
        this._loopEnd = val
    }

    connect(dest: unknown) {
        this.connectedTo.push(dest)
    }
    disconnect() {
        this.disconnects++
    }
    start(...args: number[]) {
        this.starts.push(args)
    }
    stop(when?: number) {
        this.stops.push(when)
    }
}

class MockGain {
    readonly gain = new MockParam()
    connectedTo: unknown[] = []
    disconnects = 0
    constructor(_context: unknown, options?: GainOptions) {
        if (options?.gain !== undefined) this.gain.value = options.gain
    }
    connect(dest: unknown) {
        this.connectedTo.push(dest)
    }
    disconnect() {
        this.disconnects++
    }
}

class MockAudioBuffer {
    private readonly channels: Float32Array[]
    readonly duration: number
    constructor(
        readonly numberOfChannels: number,
        readonly length: number,
        readonly sampleRate: number,
    ) {
        this.duration = length / sampleRate
        this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
    }
    getChannelData(index: number) {
        return this.channels[index]!
    }
}

class MockAudioContext extends EventTarget {
    currentTime = 10
    state: AudioContextState = 'running'
    sampleRate = 48000
    destination = { kind: 'destination' }
    sources: MockBufferSource[] = []
    gains: MockGain[] = []
    resumes = 0
    static current: MockAudioContext

    constructor() {
        super()
        setMaxListeners(0, this)
        MockAudioContext.current = this
    }
    createBuffer(channels: number, length: number, sampleRate: number) {
        return new MockAudioBuffer(channels, length, sampleRate) as unknown as AudioBuffer
    }
    createBufferSource() {
        const src = new MockBufferSource()
        this.sources.push(src)
        return src as unknown as AudioBufferSourceNode
    }
    resume() {
        this.resumes++
        this.state = 'running'
        return Promise.resolve()
    }
    close() {
        this.state = 'closed'
        return Promise.resolve()
    }
}

const allGains: MockGain[] = []
class TrackingGain extends MockGain {
    constructor(context: unknown, options?: GainOptions) {
        super(context, options)
        allGains.push(this)
    }
}

const mockDoc = Object.assign(new EventTarget(), {
    visibilityState: 'visible' as DocumentVisibilityState,
})
Object.assign(globalThis, {
    AudioContext: MockAudioContext,
    GainNode: TrackingGain,
    document: mockDoc,
    window: new EventTarget(),
})

const player = await import('../../src/player')
const playbackContext = MockAudioContext.current

test('computeTimingMixGains guarantees songGain + clickGain <= 1 across all slider pairs', () => {
    for (let bgm = 0; bgm <= 100; bgm += 5) {
        for (let click = 0; click <= 100; click += 5) {
            const { songGain, clickGain } = computeTimingMixGains(bgm, click)
            assert.ok(songGain >= 0 && songGain <= 1, `songGain in range for (${bgm}, ${click})`)
            assert.ok(clickGain >= 0 && clickGain <= 1, `clickGain in range for (${bgm}, ${click})`)
            assert.ok(
                songGain + clickGain <= 1 + 1e-12,
                `sum <= 1 for (${bgm}, ${click}): ${songGain + clickGain}`,
            )
            if (bgm + click <= 100) {
                assert.ok(Math.abs(songGain - bgm / 100) < 1e-12)
                assert.ok(Math.abs(clickGain - click / 100) < 1e-12)
            } else {
                assert.ok(Math.abs(songGain + clickGain - 1) < 1e-12)
                assert.ok(Math.abs(songGain / (bgm / (bgm + click)) - 1) < 1e-12)
            }
        }
    }

    // Default 40/60 pair produces exact 0.40 / 0.60 with zero attenuation.
    assert.deepEqual(computeTimingMixGains(40, 60), { songGain: 0.4, clickGain: 0.6 })
    // Clamps out-of-range and non-finite inputs safely.
    assert.deepEqual(computeTimingMixGains(-10, Number.NaN), { songGain: 0, clickGain: 0 })
    assert.deepEqual(computeTimingMixGains(150, 150), { songGain: 0.5, clickGain: 0.5 })
})

test('renderTimingClickSamples synthesizes normalized percussive clicks and omits partials above 0.45 * sampleRate', () => {
    const beat48 = renderTimingClickSamples(48000, 'beat')
    const downbeat48 = renderTimingClickSamples(48000, 'downbeat')
    assert.equal(beat48.length, Math.round(0.045 * 48000))
    assert.equal(downbeat48.length, Math.round(0.08 * 48000))

    const peakOf = (arr: Float32Array) => {
        let peak = 0
        for (const v of arr) peak = Math.max(peak, Math.abs(v))
        return peak
    }
    assert.ok(Math.abs(peakOf(beat48) - 0.7) < 1e-5, `beat peak = ${peakOf(beat48)}`)
    assert.ok(Math.abs(peakOf(downbeat48) - 1.0) < 1e-5, `downbeat peak = ${peakOf(downbeat48)}`)
    // Raised-cosine attack starts at 0 and release ends near 0.
    assert.equal(beat48[0], 0)
    assert.equal(downbeat48[0], 0)
    assert.ok(Math.abs(beat48[beat48.length - 1]!) < 1e-3)
    assert.ok(Math.abs(downbeat48[downbeat48.length - 1]!) < 1e-3)

    // At 8000 Hz, 0.45 * 8000 = 3600 Hz: downbeat omits 4690 Hz partial but still renders 2960 Hz normalized to 1.0.
    const downbeat8k = renderTimingClickSamples(8000, 'downbeat')
    assert.ok(Math.abs(peakOf(downbeat8k) - 1.0) < 1e-5)

    // At 4000 Hz, 0.45 * 4000 = 1800 Hz: both partials exceed Nyquist guard -> clean silence, no NaN.
    const beat4k = renderTimingClickSamples(4000, 'beat')
    assert.equal(peakOf(beat4k), 0)
    assert.ok(beat4k.every((v) => Number.isFinite(v)))
})

test('getTimingClickBuffers caches per sampleRate and rebuilds when sampleRate changes', () => {
    clearTimingClickCache()
    const ctxA = new MockAudioContext()
    ctxA.sampleRate = 48000
    const first = getTimingClickBuffers(ctxA as unknown as BaseAudioContext)
    const second = getTimingClickBuffers(ctxA as unknown as BaseAudioContext)
    assert.equal(first, second)

    const ctxB = new MockAudioContext()
    ctxB.sampleRate = 44100
    const third = getTimingClickBuffers(ctxB as unknown as BaseAudioContext)
    assert.notEqual(third, first)
    assert.equal(third.sampleRate, 44100)
})

test('createPlayerAudio uses createBufferSource and assigns buffer before playbackRate and loop setters', () => {
    const ctx = new MockAudioContext()
    const buffer = ctx.createBuffer(1, 48000, 48000)
    const audio = createPlayerAudio(
        ctx as unknown as BaseAudioContext,
        { buffer, playbackRate: 0.75, loop: true, loopStart: 0.2, loopEnd: 0.8 },
        80,
        () => {},
    )
    const src = ctx.sources.at(-1)!
    assert.equal(audio.source, src as unknown as AudioBufferSourceNode)
    assert.equal(src.setterOrder[0], 'buffer', 'buffer must be assigned before loop/playbackRate')
    assert.deepEqual(src.setterOrder, ['buffer', 'playbackRate', 'loop', 'loopStart', 'loopEnd'])
    assert.equal(src.buffer, buffer)
    assert.equal(src.playbackRate.value, 0.75)
    assert.equal(src.loop, true)
    assert.equal(src.loopStart, 0.2)
    assert.equal(src.loopEnd, 0.8)
    audio.stop()
})

test('rescheduleClicks cancels only unstarted future clicks and de-duplicates within 20 ms', (t) => {
    clearTimingClickCache()
    let tick: () => void = () => {}
    t.mock.method(globalThis, 'setInterval', (cb: () => void) => {
        tick = cb
        return 1
    })
    t.mock.method(globalThis, 'clearInterval', () => {})
    t.mock.method(globalThis, 'setTimeout', () => 1)
    t.mock.method(globalThis, 'clearTimeout', () => {})

    const ctx = playbackContext
    ctx.currentTime = 10
    ctx.state = 'running'
    ctx.sources = []
    allGains.length = 0

    const songBuffer = ctx.createBuffer(1, 48000 * 10, 48000)
    let beats = [
        { timeS: 0.0, isDownbeat: true },
        { timeS: 0.08, isDownbeat: false },
    ]
    const handle = player.startBpmPreviewPlayer({
        buffer: songBuffer,
        startTimeS: 0,
        beats: () => beats,
        clicksEnabled: () => true,
        onFailure: () => assert.fail('unexpected failure'),
    })

    // Epoch starts at 10 + 0.2 = 10.2. First look-ahead tick at 10.15 queues click 0 at 10.2;
    // second tick at 10.205 finds click 0 already sounding and queues click 1 at 10.28.
    ctx.currentTime = 10.15
    tick()
    ctx.currentTime = 10.205
    tick()
    const clickSources = ctx.sources.filter((s) => s.buffer !== songBuffer)
    assert.equal(clickSources.length, 2)
    const sounding = clickSources[0]!
    const future = clickSources[1]!
    assert.equal(sounding.starts[0]?.[0], 10.2)
    assert.equal(future.starts[0]?.[0], 10.28)
    // Click buffers always play at playbackRate = 1.
    assert.equal(sounding.playbackRate.value, 1)

    // Edit beats: put one beat 10 ms after the sounding click (10.210 -> must be skipped by 20 ms dedup)
    // and one beat at 10.250 (50 ms after -> must be scheduled).
    beats = [
        { timeS: 0.01, isDownbeat: false },
        { timeS: 0.05, isDownbeat: false },
    ]
    handle.rescheduleClicks()

    assert.equal(sounding.stops.length, 0, 'already-sounding click must not be stopped')
    assert.equal(sounding.disconnects, 0, 'already-sounding click must stay connected to decay')
    assert.equal(future.stops.length, 1, 'unstarted future click must be canceled')
    assert.equal(future.disconnects, 1)

    const scheduledAfter = ctx.sources
        .filter((s) => s.buffer !== songBuffer)
        .slice(2)
        .map((s) => s.starts[0]?.[0])
    assert.deepEqual(scheduledAfter, [10.25])

    handle.stop(true)
})

test('startBpmPreviewPlayer supports live setVolumes, setTapMuted, setScrubbing, seek, EOF wrap, and 500 ms interruption grace', (t) => {
    clearTimingClickCache()
    const timers: { cb: () => void; ms: number; cleared: boolean }[] = []
    t.mock.method(globalThis, 'setInterval', () => 1)
    t.mock.method(globalThis, 'clearInterval', () => {})
    t.mock.method(globalThis, 'setTimeout', (cb: () => void, ms: number) => {
        const entry = { cb, ms, cleared: false }
        timers.push(entry)
        return timers.length
    })
    t.mock.method(globalThis, 'clearTimeout', (id: number) => {
        const entry = timers[id - 1]
        if (entry) entry.cleared = true
    })

    const ctx = playbackContext
    ctx.currentTime = 20
    ctx.state = 'running'
    ctx.sources = []
    allGains.length = 0

    const songBuffer = ctx.createBuffer(1, 48000 * 10, 48000)
    let interrupted = 0
    // Start within 50 ms of EOF (9.97 s of 10 s): must wrap cleanly to 0 s.
    const handle = player.startBpmPreviewPlayer({
        buffer: songBuffer,
        startTimeS: 9.97,
        beats: () => [{ timeS: 0.0, isDownbeat: true }],
        clicksEnabled: () => true,
        bgmVolume: () => 40,
        clickVolume: () => 60,
        onInterrupted: () => interrupted++,
        onFailure: () => assert.fail('unexpected failure'),
    })

    const songSrc0 = ctx.sources.find((s) => s.buffer === songBuffer)!
    assert.equal(songSrc0.starts[0]?.[1], 0, 'EOF start within 50 ms wraps to 0')

    const clickBus = allGains[0]!
    const songGainNode = allGains[1]!
    assert.equal(clickBus.gain.value, 0.6)

    // Live setVolumes updates both gains without restarting the song epoch.
    const countBeforeMix = ctx.sources.filter((s) => s.buffer === songBuffer).length
    handle.setVolumes(80, 80) // 0.8 + 0.8 = 1.6 -> k = 0.625 -> 0.5 / 0.5
    assert.equal(ctx.sources.filter((s) => s.buffer === songBuffer).length, countBeforeMix)
    assert.equal(clickBus.gain.events.at(-1)?.method, 'target')
    assert.ok(Math.abs((clickBus.gain.events.at(-1)?.value ?? 0) - 0.5) < 1e-12)
    assert.ok(Math.abs((songGainNode.gain.events.at(-1)?.value ?? 0) - 0.5) < 1e-12)

    // setTapMuted mutes click bus without altering song gain.
    const songEventsBeforeTap = songGainNode.gain.events.length
    handle.setTapMuted(true)
    assert.equal(clickBus.gain.events.at(-1)?.value, 0)
    assert.equal(songGainNode.gain.events.length, songEventsBeforeTap)
    handle.setTapMuted(false)
    assert.ok(Math.abs((clickBus.gain.events.at(-1)?.value ?? 0) - 0.5) < 1e-12)

    // setScrubbing fades song and silences clicks without creating a new epoch; seek starts one epoch.
    handle.setScrubbing(true)
    assert.equal(ctx.sources.filter((s) => s.buffer === songBuffer).length, countBeforeMix)
    assert.equal(songGainNode.gain.events.at(-1)?.value, 0)
    assert.equal(clickBus.gain.events.at(-1)?.value, 0)

    handle.seek(3.5)
    const songSourcesAfterSeek = ctx.sources.filter((s) => s.buffer === songBuffer)
    assert.equal(songSourcesAfterSeek.length, countBeforeMix + 1)
    assert.equal(songSourcesAfterSeek.at(-1)?.starts[0]?.[1], 3.5)

    // Transient non-running state while visible waits 500 ms; recovering before 500 ms keeps playback alive.
    mockDoc.visibilityState = 'visible'
    ctx.state = 'suspended'
    ctx.dispatchEvent(new Event('statechange'))
    assert.equal(interrupted, 0)
    const graceTimer = timers.find((entry) => entry.ms === 500 && !entry.cleared)
    assert.ok(graceTimer, 'arms 500 ms interruption grace timer')

    ctx.state = 'running'
    ctx.dispatchEvent(new Event('statechange'))
    assert.equal(graceTimer.cleared, true, 'recovery cancels grace timer')
    assert.equal(interrupted, 0)

    // Persistent interruption > 500 ms stops cleanly and notifies onInterrupted.
    ctx.state = 'interrupted' as AudioContextState
    ctx.dispatchEvent(new Event('statechange'))
    const secondGrace = timers.filter((entry) => entry.ms === 500 && !entry.cleared).at(-1)
    assert.ok(secondGrace)
    secondGrace.cb()
    assert.equal(interrupted, 1)
})

test('first Play on a suspended pre-gesture AudioContext with async resume() unlocks and schedules clicks cleanly', async (t) => {
    clearTimingClickCache()
    let tick: () => void = () => {}
    const timers: { cb: () => void; ms: number; cleared: boolean }[] = []
    t.mock.method(globalThis, 'setInterval', (cb: () => void) => {
        tick = cb
        return 1
    })
    t.mock.method(globalThis, 'clearInterval', () => {})
    t.mock.method(globalThis, 'setTimeout', (cb: () => void, ms: number) => {
        const entry = { cb, ms, cleared: false }
        timers.push(entry)
        return timers.length
    })
    t.mock.method(globalThis, 'clearTimeout', (id: number) => {
        const entry = timers[id - 1]
        if (entry) entry.cleared = true
    })

    // Replace active context by putting the current one in 'closed' state so startBpmPreviewPlayer
    // creates a fresh suspended AudioContext at currentTime = 0 (simulating Safari cold start).
    playbackContext.state = 'closed'
    let resolveResume!: () => void
    const origResume = MockAudioContext.prototype.resume
    const origState = Object.getOwnPropertyDescriptor(MockAudioContext.prototype, 'state')
    let createdCount = 0
    class SuspendedStartContext extends MockAudioContext {
        constructor() {
            super()
            createdCount++
            this.state = 'suspended'
            this.currentTime = 0
        }
        override resume() {
            this.resumes++
            return new Promise<void>((resolve) => {
                resolveResume = () => {
                    this.state = 'running'
                    this.dispatchEvent(new Event('statechange'))
                    resolve()
                }
            })
        }
    }
    const prevAudioContext = globalThis.AudioContext
    Object.assign(globalThis, { AudioContext: SuspendedStartContext })
    t.after(() => {
        Object.assign(globalThis, { AudioContext: prevAudioContext })
        MockAudioContext.prototype.resume = origResume
        if (origState) Object.defineProperty(MockAudioContext.prototype, 'state', origState)
    })

    allGains.length = 0
    const songBuffer = playbackContext.createBuffer(1, 48000 * 10, 48000)
    let failed = 0
    const handle = player.startBpmPreviewPlayer({
        buffer: songBuffer,
        startTimeS: 0,
        beats: () => [
            { timeS: 0.0, isDownbeat: true },
            { timeS: 0.5, isDownbeat: false },
        ],
        clicksEnabled: () => true,
        onFailure: () => failed++,
    })

    assert.equal(createdCount, 1)
    const freshCtx = MockAudioContext.current
    assert.equal(freshCtx.state, 'suspended')
    assert.equal(freshCtx.currentTime, 0)

    // Adjusting volumes while suspended must use setValueAtTime on clickBus (never setTargetAtTime at t = 0)
    // and retain a single clean preroll attack on songGain (no duplicate setValueAtTime at identical time).
    const clickBus = allGains[0]!
    const songGain = allGains[1]!
    handle.setVolumes(60, 40)
    assert.equal(clickBus.gain.events.at(-1)?.method, 'set')
    assert.equal(
        clickBus.gain.events.some((e) => e.method === 'target'),
        false,
    )
    assert.deepEqual(songGain.gain.events.slice(-2), [
        { method: 'set', value: 0, time: 0.2 },
        { method: 'ramp', value: 0.6, time: 0.2 + 0.005 },
    ])

    // Async resume() settles and advances audio clock; clicks schedule cleanly with zero failure.
    resolveResume()
    await Promise.resolve()
    freshCtx.currentTime = 0.15
    tick()

    const clickSources = freshCtx.sources.filter((s) => s.buffer !== songBuffer)
    assert.equal(clickSources.length, 1)
    assert.equal(clickSources[0]?.starts[0]?.[0], 0.2)
    assert.equal(failed, 0)

    handle.stop(true)
})

test('reaching EOF while scrubbing does not fire onEnded or prevent subsequent seek from resuming', (t) => {
    clearTimingClickCache()
    t.mock.method(globalThis, 'setInterval', () => 1)
    t.mock.method(globalThis, 'clearInterval', () => {})
    t.mock.method(globalThis, 'setTimeout', () => 1)
    t.mock.method(globalThis, 'clearTimeout', () => {})

    const ctx = MockAudioContext.current
    ctx.state = 'running'
    ctx.currentTime = 30
    ctx.sources = []

    const songBuffer = ctx.createBuffer(1, 48000 * 10, 48000)
    let endedCount = 0
    const handle = player.startBpmPreviewPlayer({
        buffer: songBuffer,
        startTimeS: 9.5,
        beats: () => [{ timeS: 0, isDownbeat: true }],
        clicksEnabled: () => true,
        onEnded: () => endedCount++,
        onFailure: () => assert.fail('unexpected failure'),
    })

    const initialSrc = ctx.sources.find((s) => s.buffer === songBuffer)!
    handle.setScrubbing(true)
    // Natural EOF fires while user is still scrubbing near EOF.
    initialSrc.onended?.()
    assert.equal(endedCount, 0, 'onEnded must not fire while scrubbing')

    // Releasing scrub via seek starts a fresh song epoch cleanly.
    handle.seek(4.0)
    const songSources = ctx.sources.filter((s) => s.buffer === songBuffer)
    assert.equal(songSources.length, 2)
    assert.equal(songSources.at(-1)?.starts[0]?.[1], 4.0)
    assert.equal(endedCount, 0)

    handle.stop(true)
})

test('createPlayerAudio preserves future linear ramps on a suspended OfflineAudioContext', () => {
    const prevCurrent = MockAudioContext.current
    const offline = Object.assign(new MockAudioContext(), {
        state: 'suspended' as AudioContextState,
        currentTime: 0,
        startRendering: () => Promise.resolve(playbackContext.createBuffer(1, 1, 48000)),
    })
    MockAudioContext.current = prevCurrent
    const buffer = offline.createBuffer(1, 4800, 48000)
    const audio = createPlayerAudio(
        offline as unknown as BaseAudioContext,
        { buffer },
        20,
        () => {},
    )
    const gain = audio.node.gain as unknown as MockParam
    audio.setVolume(100, 0.01)
    audio.setVolume(40, 0.012)

    assert.deepEqual(gain.events, [
        { method: 'cancel', time: 0.01 },
        { method: 'set', value: 0.2, time: 0.01 },
        { method: 'ramp', value: 1, time: 0.015 },
        { method: 'cancel', time: 0.012 },
        { method: 'ramp', value: 0.52, time: 0.012 },
        { method: 'ramp', value: 0.4, time: 0.017 },
    ])
})
