import assert from 'node:assert/strict'
import { setMaxListeners } from 'node:events'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import 'vue'
import type { BpmPreviewPlayerOptions } from '../../src/player'
import { createPlayerAudio } from '../../src/playerAudio'
import {
    clearTimingClickCache,
    computeTimingMixGains,
    getTimingClickBuffers,
    renderTimingClickSamples,
    TIMING_PLAYBACK_SPEEDS,
    type PreviewBeat,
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
    readonly playbackRate = { value: 1 }
    readonly detune = { value: 0 }
    loop = false
    loopStart = 0
    loopEnd = 0
    onended: (() => void) | null = null
    starts: number[][] = []
    stops: (number | undefined)[] = []
    disconnects = 0
    output?: MockGain
    private audio: AudioBuffer | null = null

    get buffer() {
        return this.audio
    }
    set buffer(value: AudioBuffer | null) {
        // WebKit needs the buffer before any non-default rate or loop bounds.
        assert.equal(this.playbackRate.value, 1, 'playbackRate set before buffer')
        assert.equal(this.detune.value, 0, 'detune set before buffer')
        assert.equal(this.loop, false, 'loop set before buffer')
        assert.equal(this.loopStart, 0, 'loopStart set before buffer')
        assert.equal(this.loopEnd, 0, 'loopEnd set before buffer')
        this.audio = value
    }
    connect(dest: MockGain) {
        this.output = dest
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
    constructor(context: MockAudioContext, options?: GainOptions) {
        this.gain.value = options?.gain ?? 1
        context.gains.push(this)
    }
    connect() {}
    disconnect() {}
}

class MockAudioContext extends EventTarget {
    currentTime = 10
    state: AudioContextState = 'running'
    sampleRate = 48_000
    destination = {}
    sources: MockBufferSource[] = []
    gains: MockGain[] = []

    constructor() {
        super()
        setMaxListeners(0, this)
    }
    createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
        const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
        return {
            numberOfChannels,
            length,
            sampleRate,
            duration: length / sampleRate,
            getChannelData: (index: number) => channels[index]!,
        } as unknown as AudioBuffer
    }
    createBufferSource() {
        const src = new MockBufferSource()
        this.sources.push(src)
        return src as unknown as AudioBufferSourceNode
    }
    changeState(state: AudioContextState) {
        this.state = state
        this.dispatchEvent(new Event('statechange'))
    }
    resume() {
        this.state = 'running'
        return Promise.resolve()
    }
    close() {
        this.state = 'closed'
        return Promise.resolve()
    }
}

// Only contexts constructed by the player are active. Standalone buffer tests use MockAudioContext.
class PlaybackContext extends MockAudioContext {
    static current: PlaybackContext
    constructor() {
        super()
        PlaybackContext.current = this
    }
}

Object.assign(globalThis, {
    AudioContext: PlaybackContext,
    GainNode: MockGain,
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    window: new EventTarget(),
})

const player = await import('../../src/player')

const preview = (t: TestContext, currentTime = 10, durationS = 10) => {
    clearTimingClickCache()
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const ctx = PlaybackContext.current
    ctx.currentTime = currentTime
    ctx.state = 'running'
    ctx.sources = []
    ctx.gains = []
    const buffer = ctx.createBuffer(1, durationS * ctx.sampleRate, ctx.sampleRate)
    const start = (options: Partial<Omit<BpmPreviewPlayerOptions, 'buffer'>> = {}) => {
        const handle = player.startBpmPreviewPlayer({
            buffer,
            startTimeS: 0,
            beats: () => [{ timeS: 0, kind: 'section' }],
            clicksEnabled: () => true,
            onFailure: () => assert.fail('unexpected playback failure'),
            ...options,
        })
        t.after(() => handle.stop(true))
        return handle
    }
    // A closed context is replaced on Play, with the same song buffer.
    const songs = () => PlaybackContext.current.sources.filter((s) => s.buffer === buffer)
    const clicks = () => PlaybackContext.current.sources.filter((s) => s.buffer !== buffer)
    const gains = () => {
        const song = songs()[0]!.output
        const bus = PlaybackContext.current.gains.find((gain) => gain !== song)
        assert.ok(song && bus, 'separate song and click gains')
        return { songGain: song.gain, clickGain: bus.gain }
    }
    return { start, ctx, songs, clicks, gains }
}

test('mixing keeps the chosen balance without clipping', () => {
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

test('beat and downbeat clicks have distinct levels and fade to silence', () => {
    const peak = (samples: Float32Array) => samples.reduce((p, v) => Math.max(p, Math.abs(v)), 0)
    for (const [kind, seconds, amplitude] of [
        ['beat', 0.045, 0.7],
        ['downbeat', 0.08, 1],
    ] as const) {
        const samples = renderTimingClickSamples(48_000, kind)
        assert.equal(samples.length, Math.round(seconds * 48_000), kind)
        assert.ok(Math.abs(peak(samples) - amplitude) < 1e-5, kind)
        assert.equal(samples[0], 0, kind)
        assert.ok(Math.abs(samples.at(-1)!) < 1e-3, kind)
    }
    // Only the lower downbeat partial survives at 8 kHz. At 4 kHz neither beat partial fits.
    assert.ok(Math.abs(peak(renderTimingClickSamples(8000, 'downbeat')) - 1) < 1e-5)
    assert.ok(renderTimingClickSamples(4000, 'beat').every((v) => v === 0))
})

test('a change in sample rate rebuilds the cached clicks', () => {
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

test('a WebKit source receives its buffer before playback rate and loop bounds', () => {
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
    assert.equal(src.buffer, buffer)
    assert.equal(src.playbackRate.value, 0.75)
    assert.equal(src.loop, true)
    assert.equal(src.loopStart, 0.2)
    assert.equal(src.loopEnd, 0.8)
    audio.stop()
})

test('editing the grid lets sounding clicks decay and replaces only future clicks', (t) => {
    const { start, ctx, clicks } = preview(t)
    let beats: PreviewBeat[] = [
        { timeS: 0, kind: 'section' },
        // A short bar ends just after the 70 ms window. Keep the accent at the start of the next section.
        { timeS: 0.063, kind: 'bar' },
        { timeS: 0.065, kind: 'beat' },
        { timeS: 0.08, kind: 'section' },
    ]
    const handle = start({ beats: () => beats })

    // The song starts at 10.2. Let the scheduler run before and after the first click.
    ctx.currentTime = 10.15
    t.mock.timers.tick(150)
    ctx.currentTime = 10.205
    t.mock.timers.tick(55)
    const [sounding, future] = clicks()
    assert.deepEqual(
        clicks().map((s) => s.starts[0]?.[0]),
        [10.2, 10.28],
    )
    assert.ok(sounding && future)
    assert.equal(sounding.playbackRate.value, 1)

    // The 10 ms replacement is too close to the sounding click. The 50 ms one should play.
    beats = [
        { timeS: 0.01, kind: 'beat' },
        { timeS: 0.05, kind: 'beat' },
    ]
    handle.rescheduleClicks()
    assert.equal(sounding.stops.length, 0)
    assert.equal(sounding.disconnects, 0)
    assert.equal(future.stops.length, 1)
    assert.equal(future.disconnects, 1)
    assert.deepEqual(
        clicks()
            .slice(2)
            .map((s) => s.starts[0]?.[0]),
        [10.25],
    )
})

for (const playbackRate of TIMING_PLAYBACK_SPEEDS) {
    test(`a delayed tap crosses a loop at ${playbackRate}x`, (t) => {
        const { start, ctx, songs } = preview(t, 12, 5)
        const handle = start({
            startTimeS: 1,
            playbackRate,
            loopRange: { startS: 1, endS: 2 },
            beats: () => [],
            clicksEnabled: () => false,
        })
        ctx.currentTime = songs()[0]!.starts[0]![0]! + 1.25 / playbackRate
        const now = handle.tapPosition(0)
        assert.ok(Math.abs(now.wrapped - 1.25) < 1e-9)
        assert.ok(Math.abs(now.unwrapped - 1.25) < 1e-9)
        const beforeWrap = handle.tapPosition(0.75 / playbackRate)
        assert.ok(Math.abs(beforeWrap.wrapped - 1.5) < 1e-9)
        assert.ok(Math.abs(beforeWrap.unwrapped - 0.5) < 1e-9)
        assert.deepEqual(handle.tapPosition(1.5 / playbackRate), { wrapped: 1, unwrapped: 0 })
        handle.seek(1.75)
        assert.deepEqual(handle.tapPosition(0.5), { wrapped: 1.75, unwrapped: now.unwrapped })
    })
}

test('a speed change near the end of a loop keeps the cue and retimes the next downbeat', (t) => {
    const { start, ctx, songs, clicks } = preview(t)
    const handle = start({
        startTimeS: 1.96,
        playbackRate: 0.25,
        loopRange: { startS: 1, endS: 2 },
        beats: () => [{ timeS: 1, kind: 'section' }],
    })
    const initial = songs()[0]!.starts[0]!
    assert.equal(initial[1], 1.96)
    ctx.currentTime = initial[0]! + 0.08
    handle.setPlaybackRate(0.5)
    const resumed = songs()[1]!.starts[0]!
    assert.ok(Math.abs(resumed[1]! - 1.98) < 1e-9)
    assert.ok(Math.abs(clicks()[0]!.starts[0]![0]! - resumed[0]! - 0.04) < 1e-9)
    ctx.currentTime = resumed[0]! + 0.08
    const now = handle.tapPosition(0)
    assert.ok(Math.abs(now.wrapped - 1.02) < 1e-9)
    assert.ok(Math.abs(now.unwrapped - 0.06) < 1e-9)
})

test('raising click volume schedules the next beat immediately and seeking fades the song', (t) => {
    const { start, ctx, songs, clicks } = preview(t, 12, 5)
    const handle = start({
        beats: () => [{ timeS: 0.5, kind: 'beat' }],
        clickVolume: () => 0,
    })
    const song = songs()[0]!
    const nextBeat = song.starts[0]![0]! + 0.5
    ctx.currentTime = nextBeat - 0.01
    handle.setVolumes(60, 70)
    handle.setVolumes(60, 75)
    assert.deepEqual(
        clicks().map((s) => s.starts[0]?.[0]),
        [nextBeat],
    )

    handle.seek(2)
    assert.deepEqual(song.stops, [ctx.currentTime + 0.005])
    song.onended?.()
    assert.equal(songs().length, 2)
    assert.equal(songs()[1]!.starts[0]?.[1], 2)
    assert.deepEqual(songs()[1]!.stops, [])
})

test('Play wraps near the end and only a seek restarts the song during a scrub', (t) => {
    const { start, songs, gains } = preview(t, 20)
    const handle = start({ startTimeS: 9.97, bgmVolume: () => 40, clickVolume: () => 60 })
    assert.equal(songs()[0]!.starts[0]?.[1], 0, 'the last 50 ms wrap to the start')
    const { songGain, clickGain } = gains()
    assert.equal(clickGain.value, 0.6)
    handle.setVolumes(80, 80)
    assert.equal(songs().length, 1)
    assert.equal(clickGain.events.at(-1)?.method, 'target')
    assert.equal(clickGain.events.at(-1)?.value, 0.5)
    assert.equal(songGain.events.at(-1)?.value, 0.5)

    const beforeTap = songGain.events.length
    handle.setTapMuted(true)
    assert.equal(clickGain.events.at(-1)?.value, 0)
    assert.equal(songGain.events.length, beforeTap)
    handle.setTapMuted(false)
    assert.equal(clickGain.events.at(-1)?.value, 0.5)

    handle.beginScrub()
    assert.equal(songs().length, 1)
    assert.equal(songGain.events.at(-1)?.value, 0)
    assert.equal(clickGain.events.at(-1)?.value, 0)
    handle.seek(3.5)
    assert.equal(songs().length, 2)
    assert.equal(songs()[1]!.starts[0]?.[1], 3.5)
})

test('a brief suspension recovers and the next interruption gets a fresh 500 ms', (t) => {
    const { start, ctx } = preview(t, 20)
    let interrupted = 0
    const handle = start({ onInterrupted: () => interrupted++ })
    handle.seek(3.5)
    ctx.changeState('suspended')
    t.mock.timers.tick(499)
    assert.equal(interrupted, 0)
    ctx.changeState('running')
    ctx.changeState('interrupted' as AudioContextState)
    t.mock.timers.tick(499)
    assert.equal(interrupted, 0, 'the first grace period must have been canceled')
    t.mock.timers.tick(1)
    assert.equal(interrupted, 1)
})

test('volume, speed and loop changes during startup preserve the attack and first click', async (t) => {
    const { start, ctx, gains, songs, clicks } = preview(t)
    ctx.state = 'closed'
    let resolveResume!: () => void
    const resumed = new Promise<void>((resolve) => {
        resolveResume = resolve
    })
    let created = 0
    class SuspendedStartContext extends PlaybackContext {
        constructor() {
            super()
            created++
            this.state = 'suspended'
            this.currentTime = 0
        }
        override resume() {
            return resumed
        }
    }
    Object.assign(globalThis, { AudioContext: SuspendedStartContext })
    t.after(() => {
        Object.assign(globalThis, { AudioContext: PlaybackContext })
    })
    let failed = 0
    const handle = start({
        beats: () => [
            { timeS: 0.0, kind: 'section' },
            { timeS: 0.5, kind: 'beat' },
        ],
        onFailure: () => failed++,
    })
    const fresh = PlaybackContext.current
    assert.equal(created, 1)
    assert.equal(fresh.state, 'suspended')
    assert.equal(fresh.currentTime, 0)
    const { clickGain, songGain } = gains()
    handle.setVolumes(60, 40)
    assert.equal(clickGain.events.at(-1)?.method, 'set')
    assert.ok(!clickGain.events.some((e) => e.method === 'target'))
    assert.deepEqual(songGain.events.slice(-2), [
        { method: 'set', value: 0, time: 0.2 },
        { method: 'ramp', value: 0.6, time: 0.2 + 0.005 },
    ])
    handle.setPlaybackRate(0.25)
    // Audio rendering can start before the main thread receives statechange.
    fresh.currentTime = 0.05
    fresh.changeState('running')
    resolveResume()
    await Promise.resolve()
    handle.setLoopRange({ startS: 0, endS: 1 })
    assert.equal(songs().at(-1)?.starts[0]?.[0], 0.2)
    fresh.currentTime = 0.15
    t.mock.timers.tick(150)
    assert.deepEqual(
        clicks().map((s) => s.starts[0]?.[0]),
        [0.2],
    )
    assert.equal(failed, 0)
})

test('EOF during a scrub leaves the player ready to seek without reporting an end', (t) => {
    const { start, songs } = preview(t, 30)
    let ended = 0
    const handle = start({ startTimeS: 9.5, onEnded: () => ended++ })
    handle.beginScrub()
    songs()[0]!.onended!()
    assert.equal(ended, 0)
    handle.seek(4)
    assert.equal(songs().length, 2)
    assert.equal(songs()[1]!.starts[0]?.[1], 4)
    assert.equal(ended, 0)
})

test('offline rendering preserves overlapping volume ramps while suspended', () => {
    const offline = Object.assign(new MockAudioContext(), {
        state: 'suspended' as AudioContextState,
        currentTime: 0,
        startRendering: () => Promise.resolve(PlaybackContext.current.createBuffer(1, 1, 48000)),
    })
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
