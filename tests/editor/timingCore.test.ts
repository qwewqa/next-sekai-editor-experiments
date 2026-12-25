import assert from 'node:assert/strict'
import test from 'node:test'
import type { Chart } from '../../src/chart'
import { maxBeat } from '../../src/chart/limits'
import { validateChart } from '../../src/chart/validate'
import {
    addSection,
    alignBar,
    audioSToBeatSafe,
    beatToAudioSSafe,
    buildCachedTimingModel,
    buildTimingSuggestions,
    canAutoReplaceDraftOnDetect,
    checkFitWithModel,
    clearCachedTimingModel,
    collectChartNoteBeats,
    computeActiveGridStepBeats,
    computeLoopRangeForAnchor,
    computeNoteShiftSummary,
    computeTapClickReturnDelayS,
    computeTapTempoEstimate,
    createTapTempoSession,
    createTimingDraftHistory,
    deleteSection,
    draftAudioSToBeat,
    draftBeatToAudioS,
    draftToBpmIntegrals,
    dragBarline,
    exportTimingDraftToChart,
    findNearestSoundS,
    formatSectionTimeS,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    getCachedTimingModel,
    getSectionTimeBounds,
    GRID_MIN_BAR_PX,
    GRID_MIN_BEAT_PX,
    GRID_MIN_DIVISION_PX,
    hasCachedTimingModel,
    importChartToTimingDraft,
    isSectionInWeakRegion,
    isTimingDraftEqual,
    nudgeSectionByMs,
    parseDecimalInput,
    parseTimeInput,
    planBpmPreviewClicks,
    previewFitSectionWithModel,
    roundStretchedBpm,
    scaleSection,
    scaleSong,
    setBeat,
    setBpm,
    setCachedTimingModel,
    setMeter,
    setTime,
    snapForBeatEdit,
    snapForLoopHandle,
    snapForTimeEdit,
    snapSuggestionBeat,
    snapTimeToOnset,
    startBar,
    useTimingSuggestion,
    validateTimingDraft,
    WHOLE_BEAT_SNAP_MODEL_TOL_S,
    WORST_ERROR_NOISE_FLOOR_MS,
    type PcmAudioSource,
    type PreviewClickWatermark,
} from '../../src/editor/timing/core'
import {
    SNAP_DIVISIONS,
    type SnapDivision,
    type TimingDraft,
    type TimingSuggestion,
} from '../../src/editor/timing/types'
import { createState } from '../../src/state'
import { DEFAULT_FROZEN_LATENCY_S } from '../../src/tempoDetect/reader/calibration'
import { FPS, TEMPO_CLASSES } from '../../src/tempoDetect/reader/primitives'
import type { InferenceOutput, ReaderV2Result } from '../../src/tempoDetect/types'
import { groupId, note, stageA } from './chartFixture'

function makeChart(overrides: Partial<Chart> = {}): Chart {
    return {
        initialLife: 1000,
        isDynamicStages: false,
        bpms: [{ beat: 0, bpm: 120, meter: 4 }],
        groups: new Map([[groupId, { name: 'Default' }]]),
        stages: new Map([
            [
                stageA,
                { name: 'A', isFromStart: true, isUntilEnd: true, generateSimLines: 'global' },
            ],
        ]),
        cameraEvents: [],
        stageMaskEvents: [],
        stagePivotEvents: [],
        stageStyleEvents: [],
        stageTransformEvents: [],
        timeScales: [],
        slides: [],
        ...overrides,
    }
}

function makeDraft(
    offset: number,
    anchors: readonly { id: string; beat: number; bpm: number; meter: number }[],
): TimingDraft {
    return { offset, anchors }
}

/** Reference 3-section fixture: t_0 = 1.2, t_1 = 28.628571..., t_2 = 54.228571... */
function makeReferenceDraft(): TimingDraft {
    return makeDraft(1.2, [
        { id: 'a0', beat: 0, bpm: 140, meter: 4 },
        { id: 'a1', beat: 64, bpm: 150, meter: 4 },
        { id: 'a2', beat: 128, bpm: 140, meter: 4 },
    ])
}

function makePcmBuffer(samples: Float32Array, sampleRate = 48000): PcmAudioSource {
    return {
        sampleRate,
        length: samples.length,
        duration: samples.length / sampleRate,
        numberOfChannels: 1,
        getChannelData: () => samples,
    }
}

function makeKickBuffer(kickTimesS: readonly number[], durationS = 4, sr = 48000): PcmAudioSource {
    const samples = new Float32Array(Math.round(durationS * sr))
    for (const kickT of kickTimesS) {
        const startSample = Math.round(kickT * sr)
        for (let i = 0; i < 4800 && startSample + i < samples.length; i++) {
            if (startSample + i < 0) continue
            const t = i / sr
            const env = Math.exp(-t * 25)
            const freq = 55 + 180 * Math.exp(-t * 40)
            samples[startSample + i] =
                (samples[startSample + i] ?? 0) + 0.9 * env * Math.sin(2 * Math.PI * freq * t)
        }
    }
    return makePcmBuffer(samples, sr)
}

function makeSyntheticLogits(
    durationS: number,
    beatTimesS: readonly number[],
    barTimesS: readonly number[],
    overrides: Partial<ReaderV2Result> = {},
): InferenceOutput {
    const frames = Math.round(durationS * FPS)
    const tempoFrames = Math.floor(frames / 4)
    const beat = new Float32Array(frames).fill(-6)
    const bar = new Float32Array(frames).fill(-6)
    const tempo = new Float32Array(tempoFrames * TEMPO_CLASSES).fill(0)

    const stamp = (arr: Float32Array, times: readonly number[], peakVal: number) => {
        for (const t of times) {
            const center = (t + DEFAULT_FROZEN_LATENCY_S) * FPS
            const lo = Math.max(0, Math.floor(center) - 3)
            const hi = Math.min(frames - 1, Math.ceil(center) + 3)
            for (let f = lo; f <= hi; f++) {
                const d = f - center
                const val = peakVal - 5 * d * d
                if (val > (arr[f] ?? -6)) arr[f] = val
            }
        }
    }
    stamp(beat, beatTimesS, 6)
    stamp(bar, barTimesS, 7)

    const result: ReaderV2Result = {
        schema: 'reader-v2/1',
        reader: {
            name: 'reader_v2',
            version: '2.0.0',
            code_sha256: 'test',
            model: 'ship_rall_s1',
            calibration_sha256: 'test',
            mode: 'full',
        },
        refused: false,
        reason: null,
        fallback: null,
        confidence: 0.95,
        tempo_alternatives: [],
        sections: [],
        beats: beatTimesS,
        downbeats: barTimesS,
        warnings: [],
        change_candidates: [
            {
                t_s: 16,
                old_bpm: 120,
                new_bpm: 150,
                score: 0.85,
                accepted: false,
                kind: 'step',
                window_s: [15, 17],
            },
        ],
        weak_regions: [],
        ...overrides,
    }

    return {
        result,
        backend: 'wasm',
        elapsedMs: 12,
        logits: {
            beat,
            bar,
            tempo,
            frames,
            tempoFrames,
        },
    }
}

function assertClose(actual: number, expected: number, tol = 1e-5, label = ''): void {
    assert.ok(
        Math.abs(actual - expected) <= tol,
        `${label ? `${label}: ` : ''}expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
    )
}

test('audioSToBeatSafe and beatToAudioSSafe extrapolate before beat 0 without throwing', () => {
    const draft = makeDraft(0.5, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const integrals = draftToBpmIntegrals(draft)

    assert.equal(beatToAudioSSafe(integrals, draft.offset, 0), 0.5)
    assert.equal(beatToAudioSSafe(integrals, draft.offset, -1), 0)
    assert.equal(beatToAudioSSafe(integrals, draft.offset, -2), -0.5)

    assert.equal(audioSToBeatSafe(integrals, draft.offset, 0.5), 0)
    assert.equal(audioSToBeatSafe(integrals, draft.offset, 0), -1)
    assert.equal(audioSToBeatSafe(integrals, draft.offset, -0.5), -2)
    assert.equal(draftBeatToAudioS(draft, -1), 0)
    assert.equal(draftAudioSToBeat(draft, 0), -1)
})

test('parseDecimalInput and parseTimeInput accept decimal, comma, and mm:ss.mmm forms', () => {
    assert.equal(parseDecimalInput('174.25'), 174.25)
    assert.equal(parseDecimalInput('174,25'), 174.25)
    assert.equal(parseDecimalInput(' -12,5 '), -12.5)
    assert.equal(parseDecimalInput('.5'), 0.5)
    assert.equal(parseDecimalInput('1,234.5'), null)
    assert.equal(parseDecimalInput('1.234,5'), null)
    assert.equal(parseDecimalInput(''), null)
    assert.equal(parseDecimalInput('120bpm'), null)

    assertClose(parseTimeInput('01:27.429') ?? NaN, 87.429, 1e-9)
    assertClose(parseTimeInput('1:27.429') ?? NaN, 87.429, 1e-9)
    assertClose(parseTimeInput('1:27,429') ?? NaN, 87.429, 1e-9)
    assertClose(parseTimeInput('87.429') ?? NaN, 87.429, 1e-9)
    assertClose(parseTimeInput('87,429') ?? NaN, 87.429, 1e-9)
    assertClose(parseTimeInput('-0:01.250') ?? NaN, -1.25, 1e-9)
    assertClose(parseTimeInput('\u22121,5') ?? NaN, -1.5, 1e-9)
    assertClose(parseTimeInput('1:02:03.5') ?? NaN, 3723.5, 1e-9)
    assert.equal(parseTimeInput('1:60.000'), null)
    assert.equal(parseTimeInput('1:27.4,2'), null)
    assert.equal(parseTimeInput('1:2:3:4'), null)
    assert.equal(parseTimeInput('abc'), null)

    assert.equal(formatSectionTimeS(87.429), '01:27.429')
    assert.equal(formatSectionTimeS(-1.25), '-00:01.250')
    assert.equal(formatSectionTimeS(59.9999), '01:00.000')
    assert.equal(formatSectionTimeS(-0.0001), '00:00.000')
})

test('importChartToTimingDraft deduplicates equal-beat BPMs, preserves distinct-beat duplicates and double precision', () => {
    const chart = makeChart({
        bpms: [
            { beat: 0, bpm: 100, meter: 4 },
            { beat: 0, bpm: 174.2134, meter: 4 },
            { beat: 8, bpm: 174.2134, meter: 3 },
            { beat: 16, bpm: 174.2134, meter: 4 },
        ],
    })
    const state = createState(chart, 0.0041)
    const draft = importChartToTimingDraft(state)

    assert.equal(draft.offset, 0.0041)
    assert.equal(draft.anchors.length, 3)
    assert.equal(draft.anchors[0]?.bpm, 174.2134)
    assert.equal(draft.anchors[1]?.beat, 8)
    assert.equal(draft.anchors[1]?.meter, 3)
    assert.equal(draft.anchors[2]?.beat, 16)

    const exported = exportTimingDraftToChart(draft, 30)
    assert.equal(exported.offset, 0.0041)
    assert.equal(exported.bpms.length, 3)
    validateChart(makeChart({ bpms: [...exported.bpms] }))
})

test('validateTimingDraft catches broken invariants', () => {
    assert.equal(
        validateTimingDraft(makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])),
        null,
    )
    assert.equal(
        validateTimingDraft(makeDraft(0, [{ id: 'a0', beat: 1, bpm: 120, meter: 4 }])),
        'missingInitialBpm',
    )
    assert.equal(
        validateTimingDraft(
            makeDraft(0, [
                { id: 'a0', beat: 0, bpm: 120, meter: 4 },
                { id: 'a1', beat: maxBeat + 1, bpm: 120, meter: 4 },
            ]),
        ),
        'invalidBeat',
    )
    assert.equal(
        validateTimingDraft(makeDraft(0, [{ id: 'a0', beat: 0, bpm: 0.5, meter: 4 }])),
        'invalidBpm',
    )
})

test('reference table: offset, section time (exact & clean), and ms nudges under Lock off and Lock on', () => {
    const base = makeReferenceDraft()
    const baseTimes = getAnchorTimesS(base)
    assertClose(baseTimes[1] ?? 0, 28.628571, 1e-6)
    assertClose(baseTimes[2] ?? 0, 54.228571, 1e-6)

    // Offset -> 1.21 s
    const offUnlocked = setTime(base, 0, 1.21, false, 'exact')
    assert.equal(offUnlocked.ok, true)
    if (offUnlocked.ok) {
        const times = getAnchorTimesS(offUnlocked.draft)
        assertClose(times[1] ?? 0, 28.638571, 1e-6)
        assertClose(times[2] ?? 0, 54.238571, 1e-6)
        assert.deepEqual(
            offUnlocked.draft.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
    }

    const offLocked = setTime(base, 0, 1.21, true, 'exact')
    assert.equal(offLocked.ok, true)
    if (offLocked.ok) {
        const times = getAnchorTimesS(offLocked.draft)
        assertClose(offLocked.draft.anchors[0]?.bpm ?? 0, 140.05106, 1e-5)
        assertClose(times[1] ?? 0, 28.628571, 1e-6)
        assertClose(times[2] ?? 0, 54.228571, 1e-6)
        assert.deepEqual(
            offLocked.draft.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
    }

    // Section 2 time -> 28.640 s, exact
    const sec2ExactUnlocked = setTime(base, 1, 28.64, false, 'exact')
    assert.equal(sec2ExactUnlocked.ok, true)
    if (sec2ExactUnlocked.ok) {
        assertClose(sec2ExactUnlocked.draft.anchors[0]?.bpm ?? 0, 139.941691, 1e-5)
        assertClose(getAnchorTimesS(sec2ExactUnlocked.draft)[2] ?? 0, 54.24, 1e-6)
        assert.deepEqual(
            sec2ExactUnlocked.draft.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
    }

    const sec2ExactLocked = setTime(base, 1, 28.64, true, 'exact')
    assert.equal(sec2ExactLocked.ok, true)
    if (sec2ExactLocked.ok) {
        assertClose(sec2ExactLocked.draft.anchors[0]?.bpm ?? 0, 139.941691, 1e-5)
        assertClose(sec2ExactLocked.draft.anchors[1]?.bpm ?? 0, 150.067, 1e-3)
        assert.equal(sec2ExactLocked.draft.anchors[2]?.beat, 128)
        assertClose(getAnchorTimesS(sec2ExactLocked.draft)[2] ?? 0, 54.228571, 1e-6)
    }

    // Section 2 time -> 28.640 s, clean
    const sec2CleanUnlocked = setTime(base, 1, 28.64, false, 'clean')
    assert.equal(sec2CleanUnlocked.ok, true)
    if (sec2CleanUnlocked.ok) {
        assert.equal(sec2CleanUnlocked.draft.anchors[0]?.bpm, 139.94)
        const times = getAnchorTimesS(sec2CleanUnlocked.draft)
        assertClose(times[1] ?? 0, 28.640332, 1e-6)
        assertClose(times[2] ?? 0, 54.240332, 1e-6)
    }

    const sec2CleanLocked = setTime(base, 1, 28.64, true, 'clean')
    assert.equal(sec2CleanLocked.ok, true)
    if (sec2CleanLocked.ok) {
        assert.equal(sec2CleanLocked.draft.anchors[0]?.bpm, 139.94)
        assertClose(sec2CleanLocked.draft.anchors[1]?.bpm ?? 0, 150.068944, 1e-5)
        assert.equal(sec2CleanLocked.draft.anchors[2]?.beat, 128)
        assertClose(getAnchorTimesS(sec2CleanLocked.draft)[2] ?? 0, 54.228571, 1e-6)
    }

    // Section 2 nudged +1 ms
    const nudgeUnlocked = nudgeSectionByMs(base, 1, 1, false)
    assert.equal(nudgeUnlocked.ok, true)
    if (nudgeUnlocked.ok) {
        assertClose(nudgeUnlocked.draft.anchors[0]?.bpm ?? 0, 139.994898, 1e-5)
        assertClose(getAnchorTimesS(nudgeUnlocked.draft)[2] ?? 0, 54.229571, 1e-6)
        assert.deepEqual(
            nudgeUnlocked.draft.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
    }

    const nudgeLocked = nudgeSectionByMs(base, 1, 1, true)
    assert.equal(nudgeLocked.ok, true)
    if (nudgeLocked.ok) {
        assertClose(nudgeLocked.draft.anchors[0]?.bpm ?? 0, 139.994898, 1e-5)
        assertClose(nudgeLocked.draft.anchors[1]?.bpm ?? 0, 150.00586, 1e-5)
        assertClose(getAnchorTimesS(nudgeLocked.draft)[2] ?? 0, 54.228571, 1e-6)
    }
})

test('reference table: beat, BPM, barline drag, fit snap, delete, scaling, and Start Bar', () => {
    const base = makeReferenceDraft()
    const baseTimes = getAnchorTimesS(base)

    // Section 2 beat -> 65 (BPMs stay untouched)
    const beatUnlocked = setBeat(base, 1, 65, false)
    assert.equal(beatUnlocked.ok, true)
    if (beatUnlocked.ok) {
        const times = getAnchorTimesS(beatUnlocked.draft)
        assertClose(times[1] ?? 0, 29.057143, 1e-6)
        assertClose(times[2] ?? 0, 54.257143, 1e-6)
        assert.deepEqual(
            beatUnlocked.draft.anchors.map((a) => a.bpm),
            [140, 150, 140],
        )
    }

    const beatLocked = setBeat(base, 1, 65, true)
    assert.equal(beatLocked.ok, true)
    if (beatLocked.ok) {
        assertClose(beatLocked.draft.anchors[2]?.beat ?? 0, 127.928571, 1e-6)
        assertClose(getAnchorTimesS(beatLocked.draft)[2] ?? 0, baseTimes[2] ?? 0, 1e-6)
        assert.deepEqual(
            beatLocked.draft.anchors.map((a) => a.bpm),
            [140, 150, 140],
        )
    }

    // Section 2 BPM -> 151
    const bpmUnlocked = setBpm(base, 1, 151, false)
    assert.equal(bpmUnlocked.ok, true)
    if (bpmUnlocked.ok) {
        assertClose(getAnchorTimesS(bpmUnlocked.draft)[2] ?? 0, 54.059035, 1e-6)
    }

    const bpmLocked = setBpm(base, 1, 151, true)
    assert.equal(bpmLocked.ok, true)
    if (bpmLocked.ok) {
        assertClose(bpmLocked.draft.anchors[2]?.beat ?? 0, 128.426667, 1e-6)
        assertClose(getAnchorTimesS(bpmLocked.draft)[2] ?? 0, baseTimes[2] ?? 0, 1e-6)
    }

    // Barline b = 96 dragged +10 ms, clean (never inserts a section)
    const t96 = draftBeatToAudioS(base, 96)
    const barUnlocked = dragBarline(base, 1, 96, t96 + 0.01, false, 'clean')
    assert.equal(barUnlocked.ok, true)
    if (barUnlocked.ok) {
        assert.equal(barUnlocked.draft.anchors.length, 3)
        assert.equal(barUnlocked.draft.anchors[1]?.bpm, 149.9)
        assertClose(getAnchorTimesS(barUnlocked.draft)[2] ?? 0, 54.245649, 1e-6)
    }

    const barLocked = dragBarline(base, 1, 96, t96 + 0.01, true, 'clean')
    assert.equal(barLocked.ok, true)
    if (barLocked.ok) {
        assert.equal(barLocked.draft.anchors.length, 3)
        assert.equal(barLocked.draft.anchors[1]?.bpm, 149.9)
        assertClose(barLocked.draft.anchors[2]?.beat ?? 0, 127.957333, 1e-6)
        assertClose(getAnchorTimesS(barLocked.draft)[2] ?? 0, baseTimes[2] ?? 0, 1e-6)
    }

    // Fit section 2 to 150.05 with 10 ms whole-beat snap when locked
    const fitUnlocked = setBpm(base, 1, 150.05, false, {
        snapWholeBeatTolS: WHOLE_BEAT_SNAP_MODEL_TOL_S,
    })
    assert.equal(fitUnlocked.ok, true)
    if (fitUnlocked.ok) assert.equal(fitUnlocked.draft.anchors[1]?.bpm, 150.05)

    const fitLocked = setBpm(base, 1, 150.05, true, {
        snapWholeBeatTolS: WHOLE_BEAT_SNAP_MODEL_TOL_S,
    })
    assert.equal(fitLocked.ok, true)
    if (fitLocked.ok) {
        assert.equal(fitLocked.draft.anchors[1]?.bpm, 150)
        assert.equal(fitLocked.draft.anchors[2]?.beat, 128)
    }

    // Use 160 BPM suggestion at 41.43 s (always locked)
    const useRes = useTimingSuggestion(base, {
        id: 'cand-test',
        source: 'candidate',
        timeS: 41.43,
        bpm: 160,
        meter: 4,
        confidence: 0.9,
    })
    assert.equal(useRes.ok, true)
    if (useRes.ok) {
        assert.equal(useRes.draft.anchors.length, 4)
        assert.equal(useRes.draft.anchors[2]?.beat, 96)
        assert.equal(useRes.draft.anchors[2]?.bpm, 160)
        assertClose(useRes.draft.anchors[3]?.beat ?? 0, 130.133333, 1e-6)
        assertClose(getAnchorTimesS(useRes.draft)[3] ?? 0, baseTimes[2] ?? 0, 1e-6)
    }

    // Delete section 2 keeps B_0 = 140 cleanly
    const delUnlocked = deleteSection(base, 1, false)
    assert.equal(delUnlocked.ok, true)
    if (delUnlocked.ok) {
        assert.equal(delUnlocked.draft.anchors.length, 2)
        assert.equal(delUnlocked.draft.anchors[0]?.bpm, 140)
        assertClose(getAnchorTimesS(delUnlocked.draft)[1] ?? 0, 56.057143, 1e-6)
    }

    const delLocked = deleteSection(base, 1, true)
    assert.equal(delLocked.ok, true)
    if (delLocked.ok) {
        assert.equal(delLocked.draft.anchors.length, 2)
        assert.equal(delLocked.draft.anchors[0]?.bpm, 140)
        assertClose(delLocked.draft.anchors[1]?.beat ?? 0, 123.733333, 1e-6)
        assertClose(getAnchorTimesS(delLocked.draft)[1] ?? 0, baseTimes[2] ?? 0, 1e-6)
    }

    // Scale section 2 by 2x and 0.5x
    const scaled2x = scaleSection(base, 1, 2)
    assert.equal(scaled2x.ok, true)
    if (scaled2x.ok) {
        assert.equal(scaled2x.draft.anchors[1]?.bpm, 300)
        assert.equal(scaled2x.draft.anchors[2]?.beat, 192)
        assertClose(getAnchorTimesS(scaled2x.draft)[2] ?? 0, baseTimes[2] ?? 0, 1e-6)
    }
    const scaledHalf = scaleSection(base, 1, 0.5)
    assert.equal(scaledHalf.ok, true)
    if (scaledHalf.ok) {
        assert.equal(scaledHalf.draft.anchors[1]?.bpm, 75)
        assert.equal(scaledHalf.draft.anchors[2]?.beat, 96)
        assertClose(getAnchorTimesS(scaledHalf.draft)[2] ?? 0, baseTimes[2] ?? 0, 1e-6)
    }

    // Fractional beat scaling works cleanly without integer gate
    const oddDraft = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 13, bpm: 150, meter: 4 },
    ])
    const oddHalf = scaleSong(oddDraft, 0.5)
    assert.equal(oddHalf.ok, true)
    if (oddHalf.ok) {
        assert.equal(oddHalf.draft.anchors[0]?.bpm, 60)
        assert.equal(oddHalf.draft.anchors[1]?.beat, 6.5)
        assertClose(getAnchorTimesS(oddHalf.draft)[1] ?? 0, getAnchorTimesS(oddDraft)[1] ?? 0, 1e-6)
    }

    // Start Bar at b = 3 with no notes shifts offset and later beats
    const barNoNotes = startBar(base, 3, false)
    assert.equal(barNoNotes.ok, true)
    if (barNoNotes.ok) {
        assertClose(barNoNotes.draft.offset, 0.771429, 1e-6)
        assert.equal(barNoNotes.draft.anchors[1]?.beat, 65)
        assert.equal(barNoNotes.draft.anchors[2]?.beat, 129)
        assertClose(getAnchorTimesS(barNoNotes.draft)[1] ?? 0, baseTimes[1] ?? 0, 1e-6)
    }

    // Start Bar at b = 3 WITH notes inserts a section without shifting any note audio time
    const barWithNotes = startBar(base, 3, true)
    assert.equal(barWithNotes.ok, true)
    if (barWithNotes.ok) {
        assert.equal(barWithNotes.draft.offset, base.offset)
        assert.equal(barWithNotes.draft.anchors.length, 4)
        assert.equal(barWithNotes.draft.anchors[1]?.beat, 3)
        assert.equal(barWithNotes.draft.anchors[1]?.bpm, 140)
        assertClose(draftBeatToAudioS(barWithNotes.draft, 10), draftBeatToAudioS(base, 10), 1e-9)

        // Calling Start Bar again within the first bar of that same-BPM pickup moves it idempotently
        const barMoved = startBar(barWithNotes.draft, 5, true)
        assert.equal(barMoved.ok, true)
        if (barMoved.ok) {
            assert.equal(barMoved.draft.anchors.length, 4)
            assert.equal(barMoved.draft.anchors[1]?.beat, 5)
        }
    }

    // Start Bar on an existing barline returns sameBeat
    const alreadyBar = startBar(base, 4, false)
    assert.deepEqual(alreadyBar, { ok: false, reason: 'sameBeat' })
})

test('alignBar aligns nearest barline to target audio time and keeps every beat intact', () => {
    const base = makeReferenceDraft()
    const origBar2 = draftBeatToAudioS(base, 4)
    const aligned = alignBar(base, 0, origBar2 + 0.015, false)
    assert.equal(aligned.ok, true)
    if (aligned.ok) {
        assertClose(draftBeatToAudioS(aligned.draft, 4), origBar2 + 0.015, 1e-9)
        assert.deepEqual(
            aligned.draft.anchors.map((a) => a.beat),
            [0, 64, 128],
        )
    }
})

test('edit limits and bounds reject invalid edits cleanly', () => {
    const base = makeReferenceDraft()
    assert.deepEqual(deleteSection(base, 0, false), { ok: false, reason: 'firstSection' })
    assert.deepEqual(setBeat(base, 0, 1, false), { ok: false, reason: 'firstSection' })
    assert.deepEqual(setBeat(base, 1, 0, false), { ok: false, reason: 'previousSection' })
    assert.deepEqual(setBeat(base, 1, 128, false), { ok: false, reason: 'nextSection' })
    assert.deepEqual(setBpm(base, 0, 0.5, false), { ok: false, reason: 'bpmRange' })
    assert.deepEqual(addSection(base, 64), { ok: false, reason: 'sameBeat' })
    assert.deepEqual(addSection(base, 0), { ok: false, reason: 'beatRange' })
    assert.deepEqual(setTime(base, 1, 1.2, false), { ok: false, reason: 'previousSection' })
    assert.deepEqual(setMeter(base, 0, 0), { ok: false, reason: 'beatRange' })

    const lockedBounds = getSectionTimeBounds(base, 1, true)
    assert.ok(lockedBounds)
    assert.ok(lockedBounds.minTimeS < 28.628571 && lockedBounds.maxTimeS > 28.628571)
    assert.equal(getSectionTimeBounds(base, 0, false), null)
})

test('roundStretchedBpm picks coarsest clean step within 2 ms across short and 3-minute spans', () => {
    // 1 beat at 140 BPM -> 1 BPM step is 1.5 ms error (< 2 ms)
    const oneBeatSpan = 60 / 140.2
    assert.equal(roundStretchedBpm(140.2, 1, oneBeatSpan), 140)

    // 420 beats (3 minutes) at 140.006 BPM -> needs 0.001 step so error stays <= 2 ms
    const longSpan = (420 * 60) / 140.006
    const longRounded = roundStretchedBpm(140.006, 420, longSpan)
    assertClose(longRounded, 140.006, 1e-6)
    assert.ok(Math.abs((420 * 60) / longRounded - longSpan) <= 0.002)
})

test('useTimingSuggestion is order-independent for non-overlapping mid-song suggestions', () => {
    const base = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 }, // 0..60 s
        { id: 'a1', beat: 120, bpm: 120, meter: 4 }, // t = 60 s
    ])
    const sugA: TimingSuggestion = {
        id: 'cand-a',
        source: 'candidate',
        timeS: 20, // exact beat 40 at 120 BPM
        bpm: 150,
        meter: 4,
        confidence: 0.9,
    }
    const sugB: TimingSuggestion = {
        id: 'cand-b',
        source: 'candidate',
        timeS: 40, // exact beat 90 at 150 BPM from 20 s AND exact beat 80 at 120 BPM from 0 s
        bpm: 180,
        meter: 4,
        confidence: 0.9,
    }

    const ab1 = useTimingSuggestion(base, sugA)
    assert.equal(ab1.ok, true)
    const ab2 = ab1.ok ? useTimingSuggestion(ab1.draft, sugB) : ab1
    assert.equal(ab2.ok, true)

    const ba1 = useTimingSuggestion(base, sugB)
    assert.equal(ba1.ok, true)
    const ba2 = ba1.ok ? useTimingSuggestion(ba1.draft, sugA) : ba1
    assert.equal(ba2.ok, true)

    if (ab2.ok && ba2.ok) {
        const timesAB = getAnchorTimesS(ab2.draft)
        const timesBA = getAnchorTimesS(ba2.draft)
        assert.equal(timesAB.length, 4)
        assert.equal(timesBA.length, 4)
        for (let i = 0; i < 4; i++) {
            assertClose(timesAB[i] ?? 0, timesBA[i] ?? 0, 1e-6, `anchor time ${i}`)
            assertClose(
                ab2.draft.anchors[i]?.bpm ?? 0,
                ba2.draft.anchors[i]?.bpm ?? 0,
                1e-6,
                `anchor bpm ${i}`,
            )
        }
    }
})

test('screen-space snapping catches 6, 18, and 150 ms off-grid sounds across 90-300 BPM and all 6 divisions', () => {
    const bpms = [90, 140, 160, 200, 300] as const
    const offsetsMs = [6, 18, 150] as const

    for (const bpm of bpms) {
        const draft = makeDraft(0, [{ id: 'a0', beat: 0, bpm, meter: 4 }])
        const beatS = 60 / bpm
        for (const division of SNAP_DIVISIONS as readonly SnapDivision[]) {
            const stepS = beatS / division
            for (const offMs of offsetsMs) {
                const offS = offMs / 1000
                // Ensure the test offset actually sits away from the next division line.
                const modDist = Math.min(offS % stepS, stepS - (offS % stepS))
                if (modDist < 0.004) continue

                const soundT = 2 * beatS + offS
                const model = {
                    beatPeakTimes: Float64Array.from([soundT]),
                    barPeakTimes: Float64Array.from([]),
                }

                // Below needed mouse zoom (distance to active drawn grid < 8 px): grid must win.
                const lowZoom = Math.min(4 / offS, 4 / modDist)
                const lowRes = snapForBeatEdit({
                    draft,
                    timeS: soundT - 0.0005,
                    config: { enabled: true, division },
                    pxPerSecond: lowZoom,
                    pointerType: 'mouse',
                    gridSectionIndex: 0,
                    model,
                })
                assert.equal(
                    lowRes.kind,
                    'grid',
                    `Expected grid at low zoom for ${bpm} BPM 1/${division} ${offMs} ms`,
                )
                assert.equal(lowRes.offBeat, false)

                // Above needed mouse zoom (sepPx >= 8 px) with pointer close to sound: sound wins.
                const highZoomMouse = Math.max(12 / modDist, 16 / stepS)
                const highResMouse = snapForBeatEdit({
                    draft,
                    timeS: soundT - Math.min(0.001, modDist * 0.2),
                    config: { enabled: true, division },
                    pxPerSecond: highZoomMouse,
                    pointerType: 'mouse',
                    gridSectionIndex: 0,
                    model,
                })
                assert.equal(
                    highResMouse.kind,
                    'detectedBeat',
                    `Expected sound at high mouse zoom for ${bpm} BPM 1/${division} ${offMs} ms`,
                )
                assert.equal(highResMouse.offBeat, true)
                assertClose(highResMouse.timeS, soundT, 1e-9)

                // Above needed touch zoom (sepPx >= 12 px): sound wins on touch too.
                const highZoomTouch = Math.max(16 / modDist, 16 / stepS)
                const highResTouch = snapForBeatEdit({
                    draft,
                    timeS: soundT - Math.min(0.001, modDist * 0.2),
                    config: { enabled: true, division },
                    pxPerSecond: highZoomTouch,
                    pointerType: 'touch',
                    gridSectionIndex: 0,
                    model,
                })
                assert.equal(highResTouch.kind, 'detectedBeat')
                assert.equal(highResTouch.offBeat, true)
            }
        }
    }
})

test('findNearestSoundS discards PCM onsets beyond radiusS and snapForTimeEdit/LoopHandle respect bypass', () => {
    // Crisp 2 ms impulse at exact t = 1.000 s (no tail ringing past 1.002 s).
    const sr = 48000
    const samples = new Float32Array(Math.round(2.5 * sr))
    const start = Math.round(1.0 * sr)
    for (let i = 0; i < 96; i++) {
        samples[start + i] = 0.9 * Math.sin((Math.PI * i) / 96)
    }
    const buf = makePcmBuffer(samples, sr)

    // Pointer 12 ms from impulse with 8 ms radius must be discarded even though PCM refinement reaches 12 ms.
    const tooFar = findNearestSoundS({ timeS: 1.012, radiusS: 0.008, buffer: buf })
    assert.equal(tooFar, null)

    // Pointer 5 ms from impulse with 8 ms radius snaps cleanly to 1.000 s.
    const close = findNearestSoundS({ timeS: 1.005, radiusS: 0.008, buffer: buf })
    assert.ok(close)
    assert.equal(close.kind, 'sound')
    assertClose(close.timeS, 1.0, 0.002)

    // Bypass returns raw time untouched.
    const bypassed = snapForTimeEdit({
        timeS: 1.008,
        config: { enabled: true, division: 1 },
        pxPerSecond: 200,
        pointerType: 'mouse',
        bypass: true,
        buffer: buf,
    })
    assert.equal(bypassed.kind, 'none')
    assert.equal(bypassed.timeS, 1.008)

    // Loop handle snaps to grid when enabled, free when off.
    const draft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const loopSnap = snapForLoopHandle({
        draft,
        timeS: 1.04,
        config: { enabled: true, division: 1 },
        pxPerSecond: 200,
    })
    assert.equal(loopSnap.kind, 'grid')
    assertClose(loopSnap.timeS, 1.0, 1e-9)

    const loopFree = snapForLoopHandle({
        draft,
        timeS: 1.04,
        config: { enabled: false, division: 1 },
        pxPerSecond: 200,
    })
    assert.equal(loopFree.kind, 'none')
    assert.equal(loopFree.timeS, 1.04)

    // Suggestion beat snaps to half-beat within 50 ms, keeps exact time beyond 50 ms.
    const halfSnap = snapSuggestionBeat(draft, 1.27) // 1.25 s is beat 2.5 (20 ms away)
    assert.equal(halfSnap.snappedToHalfBeat, true)
    assert.equal(halfSnap.beat, 2.5)

    const exactBeat = snapSuggestionBeat(draft, 1.12) // 120 ms from beat 2 and 130 ms from beat 2.5
    assert.equal(exactBeat.snappedToHalfBeat, false)
    assertClose(exactBeat.beat, 2.24, 1e-9)
})

test('computeNoteShiftSummary counts shifted notes > 0.5 ms and maxShiftMs accurately', () => {
    const state = createState(
        makeChart({
            bpms: [{ beat: 0, bpm: 120, meter: 4 }],
            slides: [[note(0), note(4)]],
        }),
        0,
    )
    assert.deepEqual(collectChartNoteBeats(state), [0, 4])

    const shifted = makeDraft(0.01, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const summary = computeNoteShiftSummary(state, shifted)
    assert.equal(summary.affectedCount, 2)
    assertClose(summary.maxShiftMs, 10, 1e-6)

    const tiny = makeDraft(0.0002, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    assert.equal(computeNoteShiftSummary(state, tiny).affectedCount, 0)
})

test('timing draft history collapses gestures, supports replaceTop, and falls back to preceding section on undo', () => {
    const d0 = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const history = createTimingDraftHistory(d0, 'a0')

    const added = addSection(d0, 8)
    assert.equal(added.ok, true)
    if (!added.ok) return

    assert.equal(history.commit(added.draft, added.selectedId), true)
    assert.equal(history.current().selectedId, added.selectedId)
    assert.equal(history.commit(added.draft, added.selectedId), false)

    const tapped = setBpm(added.draft, 1, 140, false)
    assert.equal(tapped.ok, true)
    if (tapped.ok) {
        history.replaceTop(tapped.draft, added.selectedId)
    }
    assert.equal(history.size(), 2)

    const undone = history.undo()
    assert.ok(undone)
    assert.equal(isTimingDraftEqual(undone.draft, d0), true)
    assert.equal(undone.selectedId, 'a0')

    const redone = history.redo()
    assert.ok(redone)
    assert.equal(redone.draft.anchors[1]?.bpm, 140)
})

test('snapTimeToOnset locates sharp kick attack within 2 ms and ignores silence/steady tones', () => {
    const buf = makeKickBuffer([1.0], 2)
    const snapped = snapTimeToOnset(buf, 1.018)
    assert.ok(snapped)
    assertClose(snapped.timeS, 1.0, 0.002)

    const silent = makePcmBuffer(new Float32Array(48000), 48000)
    assert.equal(snapTimeToOnset(silent, 0.5), null)

    const sine = new Float32Array(48000)
    for (let i = 0; i < 48000; i++) sine[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000)
    assert.equal(snapTimeToOnset(makePcmBuffer(sine, 48000), 0.5), null)
})

test('tap tempo recovers BPM, adapts click return delay, and restores originalBpm on cancel', () => {
    const taps = [0, 0.402, 0.799, 1.601, 2.0, 2.398, 2.801]
    const est = computeTapTempoEstimate(taps)
    assert.ok(est)
    assertClose(est.bpm, 150, 0.5)
    assert.equal(est.snappedBpm, 150)

    // Adaptive click return delay: 1.5 s single tap, clamp(2.5 * median, 0.6, 2.4)
    assert.equal(computeTapClickReturnDelayS([]), 1.5)
    assertClose(computeTapClickReturnDelayS([60 / 140, 60 / 140]), (2.5 * 60) / 140, 1e-6)
    assert.equal(computeTapClickReturnDelayS([0.1, 0.1]), 0.6)
    assert.equal(computeTapClickReturnDelayS([1.5, 1.5]), 2.4)

    const session = createTapTempoSession()
    const first = session.tap({ wallTimeS: 1.0, unwrappedAudioS: 0.5, originalBpm: 128 })
    assert.equal(first.isNewSession, true)
    assert.equal(first.clickReturnDelayS, 1.5)
    assert.equal(session.originalBpm(), 128)

    const second = session.tap({ wallTimeS: 1.5, unwrappedAudioS: 1.0 })
    assert.equal(second.isNewSession, false)
    assertClose(second.clickReturnDelayS, 1.25, 1e-6)

    // Escape cancel restores originalBpm and clears active session.
    assert.equal(session.cancel(), 128)
    assert.equal(session.isActive(), false)
    assert.equal(session.originalBpm(), null)

    // Live session at 0.5x speed across loop wrap + auto-reset after > 2.5 s
    let lastEst = null
    for (let i = 0; i < 10; i++) {
        const audioBeatT = i * 0.5
        const res = session.tap({ wallTimeS: audioBeatT / 0.5, unwrappedAudioS: audioBeatT })
        lastEst = res.estimate
    }
    assert.ok(lastEst)
    assertClose(lastEst.bpm, 120, 0.1)

    const afterPause = session.tap({ wallTimeS: 20, unwrappedAudioS: 10 })
    assert.equal(afterPause.isNewSession, true)
    assert.equal(afterPause.tapCount, 1)
})

test('modelCache, previewFitSectionWithModel (all sections), suggestions, and weak region check', () => {
    // 24 s song: 0..12 s at 120 BPM, 12..24 s at 150 BPM
    const beats: number[] = []
    const bars: number[] = []
    for (let k = 0; k < 24; k++) {
        const t = 0.1 + k * 0.5
        beats.push(t)
        if (k % 4 === 0) bars.push(t)
    }
    for (let k = 0; k < 30; k++) {
        const t = 12.1 + k * 0.4
        beats.push(t)
        if (k % 4 === 0) bars.push(t)
    }
    const output = makeSyntheticLogits(24, beats, bars, {
        sections: [
            {
                start_s: 0.1,
                end_s: 12.1,
                bpm: 120,
                beats_per_bar: '4/4',
                bar_starts_s: [0.1, 2.1, 4.1, 6.1, 8.1, 10.1],
                join_from_previous: null,
                join_to_next: { kind: 'exact_beats', beats: '24', half_beats: 48 },
                bar_alt: null,
                bar_margin: 1,
                change_kind: 'initial',
                pickup_beats: 0,
                first_bar_s: 0.1,
                confidence: 0.95,
                bar_confidence: 0.95,
                bar_phase_candidates: [],
                tempo_alternatives: [],
            },
            {
                start_s: 12.1,
                end_s: 24,
                bpm: 150,
                beats_per_bar: '4/4',
                bar_starts_s: [12.1, 13.7, 15.3, 16.9, 18.5, 20.1, 21.7, 23.3],
                join_from_previous: { kind: 'exact_beats', beats: '24' },
                join_to_next: null,
                bar_alt: null,
                bar_margin: 1,
                change_kind: 'step',
                pickup_beats: 0,
                first_bar_s: 12.1,
                confidence: 0.95,
                bar_confidence: 0.95,
                bar_phase_candidates: [],
                tempo_alternatives: [],
            },
        ],
        weak_regions: [
            { start_s: 12.1, end_s: 17.1, reason: 'quiet_passage', confidence: 0.9 },
            { start_s: 16.0, end_s: 20.0, reason: 'quiet_passage', confidence: 0.9 },
        ],
    })
    const model = buildCachedTimingModel(output)
    assert.ok(model)
    assert.equal(model.tempoFrames, Math.floor((24 * FPS) / 4))
    assert.ok(model.beatPeakTimes.length >= 45)

    // WeakMap cache lifecycle
    const fakeAudioBuffer = {} as AudioBuffer
    assert.equal(hasCachedTimingModel(fakeAudioBuffer), false)
    setCachedTimingModel(fakeAudioBuffer, model)
    assert.equal(getCachedTimingModel(fakeAudioBuffer), model)
    clearCachedTimingModel(fakeAudioBuffer)
    assert.equal(hasCachedTimingModel(fakeAudioBuffer), false)

    // Auto-replace eligibility
    const singleDraft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 100, meter: 4 }])
    const twoSecDraft = makeDraft(0.1, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 24, bpm: 120, meter: 4 },
    ])
    assert.equal(canAutoReplaceDraftOnDetect(singleDraft, false), true)
    assert.equal(canAutoReplaceDraftOnDetect(singleDraft, true), false)
    assert.equal(canAutoReplaceDraftOnDetect(twoSecDraft, false), false)
    assert.equal(canAutoReplaceDraftOnDetect(twoSecDraft, true, twoSecDraft), true)

    // Preview fit on single-section chart
    const steadyModel = buildCachedTimingModel(
        makeSyntheticLogits(12, beats.slice(0, 24), bars.slice(0, 6)),
    )
    assert.ok(steadyModel)
    const singlePreview = previewFitSectionWithModel(singleDraft, 0, steadyModel, 12, false)
    assert.ok(singlePreview)
    assertClose(singlePreview.fittedBpm, 120, 0.5)
    assertClose(singlePreview.fittedOffsetS ?? 0, 0.1, 0.025)
    assert.equal(singlePreview.showWorstError, false)

    // Preview fit on interior section (i = 1 of 3) works via fitHeld and locks section 2 when requested!
    const threeSecDraft = makeDraft(0.1, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 }, // 0.1..12.1
        { id: 'a1', beat: 24, bpm: 135, meter: 4 }, // 12.1..21.7 (off from 150)
        { id: 'a2', beat: 45.6, bpm: 150, meter: 4 }, // t = 21.7
    ])
    const origT2 = getAnchorTimesS(threeSecDraft)[2] ?? 0
    const interiorPreview = previewFitSectionWithModel(threeSecDraft, 1, model, 24, true)
    assert.ok(interiorPreview)
    assert.equal(interiorPreview.kind, 'interior')
    assertClose(interiorPreview.fittedBpm, 150, 0.6)
    assertClose(getAnchorTimesS(interiorPreview.previewDraft)[2] ?? 0, origT2, 1e-6)

    // checkFitWithModel never mutates draft and detects drift above noise floor
    const drifting = makeDraft(0.1, [
        { id: 'a0', beat: 0, bpm: 118, meter: 4 },
        { id: 'a1', beat: 24, bpm: 150, meter: 4 },
    ])
    const check = checkFitWithModel(drifting, 0, model, 24)
    assert.ok(check.worstErrorMs !== null && check.worstErrorMs > WORST_ERROR_NOISE_FLOOR_MS)
    assert.equal(check.showWorstError, true)

    // Unified suggestions omit matching section 0 (120 BPM @ 0.1 s), surface section 1 (150 BPM @ 12.1 s)
    // and candidate (150 BPM @ 16 s), and honor dismissedIds.
    const suggestions = buildTimingSuggestions(model, twoSecDraft, 24)
    assert.equal(suggestions.length, 2)
    assert.equal(suggestions[0]?.source, 'section')
    assert.equal(suggestions[0]?.updatesSectionIndex, 1)
    assert.equal(suggestions[1]?.source, 'candidate')

    const dismissed = new Set([suggestions[1]!.id])
    const filtered = buildTimingSuggestions(model, twoSecDraft, 24, dismissed)
    assert.equal(filtered.length, 1)

    // Overlapping weak regions merge cleanly without double counting:
    // Section 1 spans [12.1, 24] = 11.9 s; merged weak region [12.1, 20.0] = 7.9 s (66.4% >= 50%).
    assert.equal(isSectionInWeakRegion(twoSecDraft, 0, model.result.weak_regions, 24), false)
    assert.equal(isSectionInWeakRegion(twoSecDraft, 1, model.result.weak_regions, 24), true)
})

test('computeLoopRangeForAnchor clamps strictly to [0, durationS] and disables below 0.1 s', () => {
    const draft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 10, 2.5), { startS: 2, endS: 6 })
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 3, 0.2), { startS: 0, endS: 3 })
    assert.equal(computeLoopRangeForAnchor(draft, 0, 0.05, 0), null)
})

test('planBpmPreviewClicks schedules 0.5x/1x cleanly with zero duplicate clicks across loop wraps', () => {
    const draft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const beats = generateDraftPreviewBeats(draft, 10)

    const loop = { startS: 2, endS: 6 }
    const watermark: PreviewClickWatermark = { lap: -1, beatIndex: -1 }
    const scheduled: { when: number; lap: number; beatIndex: number; isDownbeat: boolean }[] = []

    const rate = 0.5
    const epochContextStart = 10
    for (let t = 10; t < 33.85; t += 0.03) {
        const clicks = planBpmPreviewClicks({
            beats,
            epochContextStart,
            epochAudioStart: 2,
            rate,
            loop,
            windowStartCtx: t,
            windowEndCtx: Math.min(33.99, t + 0.12),
            watermark,
        })
        scheduled.push(...clicks)
    }

    assert.equal(scheduled.length, 24)
    for (let i = 0; i < scheduled.length; i++) {
        const click = scheduled[i]
        assert.ok(click)
        assertClose(click.when, epochContextStart + i * 1.0, 1e-6)
        assert.equal(click.lap, Math.floor(i / 8))
        assert.equal(click.isDownbeat, i % 4 === 0)
    }
})

test('planBpmPreviewClicks resumes clicks immediately after watermark reset on mid-playback BPM halving', () => {
    const fastDraft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 180, meter: 4 }])
    const slowDraft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 90, meter: 4 }])
    const fastBeats = generateDraftPreviewBeats(fastDraft, 70)
    const slowBeats = generateDraftPreviewBeats(slowDraft, 70)

    const watermark: PreviewClickWatermark = { lap: -1, beatIndex: -1 }
    const fastClicks = planBpmPreviewClicks({
        beats: fastBeats,
        epochContextStart: 0,
        epochAudioStart: 0,
        rate: 1,
        loop: null,
        windowStartCtx: 59.95,
        windowEndCtx: 60.5,
        watermark,
    })
    assert.ok(fastClicks.length >= 1)
    assert.ok(watermark.beatIndex >= 180)

    const silenced = planBpmPreviewClicks({
        beats: slowBeats,
        epochContextStart: 0,
        epochAudioStart: 0,
        rate: 1,
        loop: null,
        windowStartCtx: 60.5,
        windowEndCtx: 62.0,
        watermark,
    })
    assert.equal(silenced.length, 0)

    watermark.lap = -1
    watermark.beatIndex = -1
    const resumed = planBpmPreviewClicks({
        beats: slowBeats,
        epochContextStart: 0,
        epochAudioStart: 0,
        rate: 1,
        loop: null,
        windowStartCtx: 60.5,
        windowEndCtx: 62.0,
        watermark,
    })
    assert.ok(resumed.length >= 2)
    assert.ok(resumed[0]!.when >= 60.5 && resumed[0]!.when < 61.5)
})

test('TimingDraftHistory.dropTop removes top entry without leaking redo and is a no-op at bottom', () => {
    const d0 = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const d1 = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 135, meter: 4 }])
    const history = createTimingDraftHistory(d0, 'a0')

    history.dropTop()
    assert.equal(history.size(), 1)
    assert.equal(history.canUndo(), false)
    assert.equal(history.canRedo(), false)

    assert.equal(history.commit(d1, 'a0'), true)
    assert.equal(history.size(), 2)
    assert.equal(history.canUndo(), true)

    history.dropTop()
    assert.equal(history.size(), 1)
    assert.equal(history.canUndo(), false)
    assert.equal(history.canRedo(), false)
    assert.equal(isTimingDraftEqual(history.current().draft, d0), true)
})

test('GRID_MIN_* thresholds are exported and computeActiveGridStepBeats honors division', () => {
    assert.equal(GRID_MIN_DIVISION_PX, 16)
    assert.equal(GRID_MIN_BEAT_PX, 8)
    assert.equal(GRID_MIN_BAR_PX, 10)
    // At 120 BPM (0.5 s/beat), pxPerSecond = 80 gives beatPx = 40.
    // division = 2 -> 20 px >= 16 -> step 0.5; division = 4 -> 10 px < 16 -> falls back to 1.
    assert.equal(computeActiveGridStepBeats(120, 4, 2, 80), 0.5)
    assert.equal(computeActiveGridStepBeats(120, 4, 4, 80), 1)
    assert.equal(computeActiveGridStepBeats(120, 4, 1, 80), 1)
})

test('Fit and Section-1 suggestions anchor modulo bar duration near non-zero draft.offset', () => {
    // 24 s steady 120 BPM 4/4 track with downbeats at 1.0, 3.0, 5.0, 7.0, 9.0, ...
    const beats: number[] = []
    const bars: number[] = []
    for (let k = 0; k < 44; k++) {
        const t = 1.0 + k * 0.5
        beats.push(t)
        if (k % 4 === 0) bars.push(t)
    }
    const output = makeSyntheticLogits(24, beats, bars, {
        sections: [
            {
                start_s: 1.0,
                end_s: 23.0,
                bpm: 120,
                beats_per_bar: '4/4',
                bar_starts_s: [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21],
                join_from_previous: null,
                join_to_next: null,
                bar_alt: null,
                bar_margin: 1,
                change_kind: 'initial',
                pickup_beats: 0,
                first_bar_s: 1.0,
                confidence: 0.95,
                bar_confidence: 0.95,
                bar_phase_candidates: [],
                tempo_alternatives: [],
            },
        ],
    })
    const model = buildCachedTimingModel(output)
    assert.ok(model)

    // Chart aligned at offset = 9.0 s: Fit must stay near 9.0 s (never wrap to -1.0 s).
    const alignedDraft = makeDraft(9.0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const fit = previewFitSectionWithModel(alignedDraft, 0, model, 24, false)
    assert.ok(fit)
    assertClose(fit.fittedOffsetS ?? 0, 9.0, 0.025)
    assert.ok(Math.abs(fit.startDeltaMs) < 25)

    // No bogus Section-1 suggestion when already aligned modulo barS at 9.0 s.
    const alignedSuggestions = buildTimingSuggestions(model, alignedDraft, 24)
    assert.equal(alignedSuggestions.filter((s) => s.updatesSectionIndex === 0).length, 0)

    // When offset is slightly off (9.08 s), Section-1 suggestion anchors near 9.0 s, not -1.0 s.
    const slightlyOffDraft = makeDraft(9.08, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const offSuggestions = buildTimingSuggestions(model, slightlyOffDraft, 24)
    const sec0Sug = offSuggestions.find((s) => s.updatesSectionIndex === 0)
    assert.ok(sec0Sug)
    assertClose(sec0Sug.timeS, 9.0, 0.01)
})

test('used suggestion on a < 20 s section disappears cleanly even after 10 ms whole-beat lock snap', () => {
    // 16 s song: section 0 at 0..8 s (120 BPM), section 1 at 8..16 s (150 BPM).
    // Draft has section 1 slightly offset in time (8.008 s -> 8 ms snap over 8 s = 0.1% BPM shift).
    const beats: number[] = []
    const bars: number[] = []
    for (let k = 0; k < 16; k++) {
        beats.push(k * 0.5)
        if (k % 4 === 0) bars.push(k * 0.5)
    }
    for (let k = 0; k < 20; k++) {
        beats.push(8.0 + k * 0.4)
        if (k % 4 === 0) bars.push(8.0 + k * 0.4)
    }
    const output = makeSyntheticLogits(16, beats, bars, {
        sections: [
            {
                start_s: 0,
                end_s: 8,
                bpm: 120,
                beats_per_bar: '4/4',
                bar_starts_s: [0, 2, 4, 6],
                join_from_previous: null,
                join_to_next: { kind: 'exact_beats', beats: '16', half_beats: 32 },
                bar_alt: null,
                bar_margin: 1,
                change_kind: 'initial',
                pickup_beats: 0,
                first_bar_s: 0,
                confidence: 0.95,
                bar_confidence: 0.95,
                bar_phase_candidates: [],
                tempo_alternatives: [],
            },
            {
                start_s: 8,
                end_s: 16,
                bpm: 150,
                beats_per_bar: '4/4',
                bar_starts_s: [8, 9.6, 11.2, 12.8, 14.4],
                join_from_previous: { kind: 'exact_beats', beats: '16' },
                join_to_next: null,
                bar_alt: null,
                bar_margin: 1,
                change_kind: 'step',
                pickup_beats: 0,
                first_bar_s: 8,
                confidence: 0.95,
                bar_confidence: 0.95,
                bar_phase_candidates: [],
                tempo_alternatives: [],
            },
        ],
    })
    const model = buildCachedTimingModel(output)
    assert.ok(model)

    const draft = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 100, meter: 4 },
        { id: 'a1', beat: (8.008 * 100) / 60, bpm: 150, meter: 4 },
    ])
    const before = buildTimingSuggestions(model, draft, 16)
    const sec0Sug = before.find((s) => s.updatesSectionIndex === 0)
    assert.ok(sec0Sug)

    const applied = useTimingSuggestion(draft, sec0Sug)
    assert.equal(applied.ok, true)
    if (!applied.ok) return
    // Whole-beat snap locks section 1 onto beat 16 at t = 8.008 s (BPM = 119.8801..., 0.1% from 120).
    assert.equal(applied.draft.anchors[1]?.beat, 16)
    const after = buildTimingSuggestions(model, applied.draft, 16)
    assert.equal(
        after.find((s) => s.updatesSectionIndex === 0),
        undefined,
    )
})

test('beat-shifting edits clamp maxBeat + BEAT_EPS overshoot and enforce MIN_SECTION_TIME_GAP_S', () => {
    // 1. maxBeat + 0.5e-9 overshoot via setBpm (locked) must clamp cleanly to maxBeat.
    const nearMax = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: maxBeat - 1e-9, bpm: 120, meter: 4 },
    ])
    const spanS = ((maxBeat - 1e-9) * 60) / 120
    const tinyBumpBpm = (60 * (maxBeat + 0.5e-9)) / spanS
    const bumped = setBpm(nearMax, 0, tinyBumpBpm, true)
    assert.equal(bumped.ok, true)
    if (bumped.ok) {
        assert.equal(bumped.draft.anchors[1]?.beat, maxBeat)
        assert.equal(validateTimingDraft(bumped.draft), null)
    }

    // 2. startBar on section 0 (!hasNotes) at 10000 BPM must not violate MIN_SECTION_TIME_GAP_S (1 ms).
    // At 10000 BPM, 1 beat = 6 ms, so shifting offset forward by 1 beat when section 1 is at beat 1.1
    // leaves only 0.1 beat = 0.6 ms (< 1 ms); fallback addSection also rejects the < 1 ms gap.
    const highBpm = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 10000, meter: 4 },
        { id: 'a1', beat: 1.1, bpm: 10000, meter: 4 },
    ])
    const sb = startBar(highBpm, 1, false)
    assert.equal(sb.ok, false)
    if (!sb.ok) {
        assert.equal(sb.reason, 'nextSection')
    }

    // 3. setTime (index > 0, rounding: 'clean') rejects clean-rounded BPM that collapses gap below 1 ms.
    // dBeatPrev = 0.10001, dtPrev = 0.00100001 s -> exactPrevBpm = 6000.54 -> rounds to 6001 BPM
    // -> resolvedDt = 6.0006 / 6001 = 0.000999933 s (< 1 ms) -> rejected cleanly.
    const closeHighBpm = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 5000, meter: 4 },
        { id: 'a1', beat: 0.10001, bpm: 120, meter: 4 },
    ])
    const st = setTime(closeHighBpm, 1, 0.00100001, false, 'clean')
    assert.equal(st.ok, false)
    if (!st.ok) {
        assert.equal(st.reason, 'previousSection')
    }
})
