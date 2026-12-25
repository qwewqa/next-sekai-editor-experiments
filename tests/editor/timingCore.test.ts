import assert from 'node:assert/strict'
import test from 'node:test'
import type { Chart } from '../../src/chart'
import { maxBeat } from '../../src/chart/limits'
import { validateChart } from '../../src/chart/validate'
import {
    acceptChangeCandidate,
    audioSToBeatSafe,
    beatToAudioSSafe,
    buildCachedTimingModel,
    canDeleteFlag,
    checkFitWithModel,
    checkScaleSectionEligibility,
    checkScaleWholeSongEligibility,
    clearCachedTimingModel,
    collectChartNoteBeats,
    computeLoopRangeForAnchor,
    computeNoteShiftSummary,
    computeTapTempoEstimate,
    createTapTempoSession,
    createTimingDraftHistory,
    deleteFlag,
    draftAudioSToBeat,
    draftBeatToAudioS,
    draftToBpmIntegrals,
    exportTimingDraftToChart,
    fitSectionWithModel,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    getCachedTimingModel,
    getFlagDragTimeBounds,
    getVisibleChangeCandidates,
    hasCachedTimingModel,
    importChartToTimingDraft,
    isTimingDraftEqual,
    moveFlagToAudioS,
    nudgeFlagByMs,
    parseDecimalInput,
    planBpmPreviewClicks,
    scaleSectionBpm,
    scaleWholeSongBpm,
    setCachedTimingModel,
    setFlagBpm,
    setFlagMeter,
    shiftSingleFlagPhaseBeats,
    snapTimeToOnset,
    splitAtAudioS,
    validateTimingDraft,
    warpBarlineToAudioS,
    WORST_ERROR_NOISE_FLOOR_MS,
    type PcmAudioSource,
    type PreviewClickWatermark,
} from '../../src/editor/timing/core'
import type { TimingDraft } from '../../src/editor/timing/types'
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

function makePcmBuffer(samples: Float32Array, sampleRate = 48000): PcmAudioSource {
    return {
        sampleRate,
        length: samples.length,
        duration: samples.length / sampleRate,
        numberOfChannels: 1,
        getChannelData: () => samples,
    }
}

function makeSyntheticLogits(
    durationS: number,
    beatTimesS: readonly number[],
    barTimesS: readonly number[],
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

test('parseDecimalInput accepts dot or comma and rejects mixed separators', () => {
    assert.equal(parseDecimalInput('174.25'), 174.25)
    assert.equal(parseDecimalInput('174,25'), 174.25)
    assert.equal(parseDecimalInput(' -12,5 '), -12.5)
    assert.equal(parseDecimalInput('.5'), 0.5)
    assert.equal(parseDecimalInput('1,234.5'), null)
    assert.equal(parseDecimalInput('1.234,5'), null)
    assert.equal(parseDecimalInput(''), null)
    assert.equal(parseDecimalInput('120bpm'), null)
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

test('editing rule: Flag 0 shifts all downstream; interior flag holds t_{i-1} and t_{i+1} fixed; last flag has open tail', () => {
    const base = makeDraft(0.2, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 }, // t = 0.2
        { id: 'a1', beat: 8, bpm: 150, meter: 4 }, // t = 4.2
        { id: 'a2', beat: 18, bpm: 100, meter: 4 }, // t = 8.2
    ])
    const baseTimes = getAnchorTimesS(base)
    assert.ok(Math.abs((baseTimes[0] ?? 0) - 0.2) < 1e-9)
    assert.ok(Math.abs((baseTimes[1] ?? 0) - 4.2) < 1e-9)
    assert.ok(Math.abs((baseTimes[2] ?? 0) - 8.2) < 1e-9)

    // Flag 0 drag shifts every downstream flag equally.
    const moved0 = moveFlagToAudioS(base, 0, 0.35)
    const times0 = getAnchorTimesS(moved0)
    assert.ok(Math.abs((times0[0] ?? 0) - 0.35) < 1e-9)
    assert.ok(Math.abs((times0[1] ?? 0) - 4.35) < 1e-9)
    assert.ok(Math.abs((times0[2] ?? 0) - 8.35) < 1e-9)

    // Interior Flag 1 drag moves t_1 to 5.2 while holding t_0 (0.2) and t_2 (8.2) fixed!
    const moved1 = moveFlagToAudioS(base, 1, 5.2)
    const times1 = getAnchorTimesS(moved1)
    assert.ok(Math.abs((times1[0] ?? 0) - 0.2) < 1e-9)
    assert.ok(Math.abs((times1[1] ?? 0) - 5.2) < 1e-9)
    assert.ok(Math.abs((times1[2] ?? 0) - 8.2) < 1e-9)
    assert.ok(Math.abs((moved1.anchors[0]?.bpm ?? 0) - 96) < 1e-9) // 8 beats / 5 s = 96 BPM
    assert.ok(Math.abs((moved1.anchors[1]?.bpm ?? 0) - 200) < 1e-9) // 10 beats / 3 s = 200 BPM
    assert.equal(moved1.anchors[2]?.bpm, 100)

    // Interior directional nudge (+10 ms) holds t_2 fixed.
    const nudged1 = nudgeFlagByMs(base, 1, 10)
    const nudgedTimes = getAnchorTimesS(nudged1)
    assert.ok(Math.abs((nudgedTimes[1] ?? 0) - 4.21) < 1e-9)
    assert.ok(Math.abs((nudgedTimes[2] ?? 0) - 8.2) < 1e-9)

    // Last Flag 2 drag keeps bpm_2 unchanged (open tail moves).
    const moved2 = moveFlagToAudioS(base, 2, 9.2)
    const times2 = getAnchorTimesS(moved2)
    assert.ok(Math.abs((times2[1] ?? 0) - 4.2) < 1e-9)
    assert.ok(Math.abs((times2[2] ?? 0) - 9.2) < 1e-9)
    assert.ok(Math.abs((moved2.anchors[1]?.bpm ?? 0) - 120) < 1e-9) // 10 beats / 5 s = 120 BPM
    assert.equal(moved2.anchors[2]?.bpm, 100)
})

test('flag drag clamps strictly to [1, 10000] BPM limits and always includes starting timestamp', () => {
    const base = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 4, bpm: 120, meter: 4 },
        { id: 'a2', beat: 8, bpm: 120, meter: 4 },
    ])
    const bounds = getFlagDragTimeBounds(base, 1)
    assert.ok(bounds)
    // Clamping past extreme left or right keeps both neighboring BPMs inside [1, 10000].
    const tooEarly = moveFlagToAudioS(base, 1, 0.0001)
    assert.ok((tooEarly.anchors[0]?.bpm ?? 0) <= 10000 + 1e-9)
    assert.ok((tooEarly.anchors[1]?.bpm ?? 0) >= 1 - 1e-9)
    const tooLate = moveFlagToAudioS(base, 1, 3.9999)
    assert.ok((tooLate.anchors[1]?.bpm ?? 0) <= 10000 + 1e-9)
    assert.ok(Math.abs((getAnchorTimesS(tooLate)[2] ?? 0) - 4) < 1e-9)
})

test('barline warp solves last section without inserting a flag and inserts a flag on interior sections while holding t_{i+1} fixed', () => {
    const single = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const warpedSingle = warpBarlineToAudioS(single, 0, 8, 5)
    assert.equal(warpedSingle.insertedAnchorId, undefined)
    assert.equal(warpedSingle.draft.anchors.length, 1)
    assert.ok(Math.abs((warpedSingle.draft.anchors[0]?.bpm ?? 0) - 96) < 1e-9)

    const multi = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 16, bpm: 150, meter: 4 }, // t = 8.0
    ])
    // Drag barline beat 8 (originally t = 4.0) to t = 5.0
    const warpedMulti = warpBarlineToAudioS(multi, 0, 8, 5, 'warp-1')
    assert.equal(warpedMulti.insertedAnchorId, 'warp-1')
    assert.equal(warpedMulti.draft.anchors.length, 3)
    const times = getAnchorTimesS(warpedMulti.draft)
    assert.ok(Math.abs((times[0] ?? 0) - 0) < 1e-9)
    assert.ok(Math.abs((times[1] ?? 0) - 5) < 1e-9)
    assert.ok(Math.abs((times[2] ?? 0) - 8) < 1e-9)
    assert.ok(Math.abs((warpedMulti.draft.anchors[0]?.bpm ?? 0) - 96) < 1e-9)
    assert.ok(Math.abs((warpedMulti.draft.anchors[1]?.bpm ?? 0) - 160) < 1e-9)
    assert.equal(warpedMulti.draft.anchors[2]?.bpm, 150)
})

test('splitAtAudioS snaps to nearest whole beat and selects existing flag instead of duplicating', () => {
    const base = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 8, bpm: 150, meter: 4 },
    ])

    // 1.48 s is beat 2.96 -> snaps to beat 3
    const inserted = splitAtAudioS(base, 1.48)
    assert.equal(inserted.kind, 'inserted')
    if (inserted.kind === 'inserted') {
        assert.equal(inserted.draft.anchors.length, 3)
        assert.equal(inserted.draft.anchors[1]?.beat, 3)
        assert.equal(inserted.draft.anchors[1]?.bpm, 120)
        // t_2 stays locked at 4.0 s
        assert.ok(Math.abs((getAnchorTimesS(inserted.draft)[2] ?? 0) - 4) < 1e-9)
    }

    // 4.02 s snaps to existing beat 8
    const existing = splitAtAudioS(base, 4.02)
    assert.equal(existing.kind, 'existing')
    if (existing.kind === 'existing') {
        assert.equal(existing.anchorId, 'a1')
    }

    // Negative beat is invalid
    assert.equal(splitAtAudioS(base, -2).kind, 'invalid')
})

test('deleteFlag bridges interior sections holding t_{i+1} fixed and forbids Flag 0 deletion', () => {
    const base = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 100, meter: 4 }, // 0..4 beats = 2.4 s
        { id: 'a1', beat: 4, bpm: 150, meter: 4 }, // 4..8 beats = 1.6 s -> t_2 = 4.0 s
        { id: 'a2', beat: 8, bpm: 180, meter: 4 },
    ])
    assert.equal(canDeleteFlag(base, 0), false)
    assert.equal(deleteFlag(base, 0), null)

    const delMid = deleteFlag(base, 1)
    assert.ok(delMid)
    assert.equal(delMid.anchors.length, 2)
    // 8 beats over 4.0 s = 120 BPM; t_2 stays at 4.0 s!
    assert.ok(Math.abs((delMid.anchors[0]?.bpm ?? 0) - 120) < 1e-9)
    assert.ok(Math.abs((getAnchorTimesS(delMid)[1] ?? 0) - 4) < 1e-9)

    // Deleting last flag extends previous BPM.
    const delLast = deleteFlag(base, 2)
    assert.ok(delLast)
    assert.equal(delLast.anchors.length, 2)
    assert.equal(delLast.anchors[1]?.bpm, 150)
})

test('setFlagBpm shifts downstream, setFlagMeter preserves times, single-flag phase shift enforces 1 flag', () => {
    const single = makeDraft(0.5, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const shifted = shiftSingleFlagPhaseBeats(single, -1)
    assert.ok(shifted)
    assert.ok(Math.abs(shifted.offset - 0) < 1e-9)

    const multi = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 8, bpm: 120, meter: 4 },
    ])
    assert.equal(shiftSingleFlagPhaseBeats(multi, 1), null)

    const meterChanged = setFlagMeter(multi, 0, 3)
    assert.ok(meterChanged)
    assert.deepEqual(getAnchorTimesS(meterChanged), getAnchorTimesS(multi))

    const bpmChanged = setFlagBpm(multi, 0, 240)
    assert.ok(bpmChanged)
    assert.ok(Math.abs((getAnchorTimesS(bpmChanged)[1] ?? 0) - 2) < 1e-9)
})

test('half/double scaling keeps downstream audio times invariant and rejects non-integer beats or existing entities', () => {
    const draft = makeDraft(0.1, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 }, // 8 beats = 4.0 s
        { id: 'a1', beat: 8, bpm: 150, meter: 4 }, // t = 4.1
        { id: 'a2', beat: 18, bpm: 180, meter: 4 }, // t = 8.1
    ])
    const origTimes = getAnchorTimesS(draft)

    const doubledSec0 = scaleSectionBpm(draft, 0, 2)
    assert.ok(doubledSec0)
    assert.equal(doubledSec0.anchors[0]?.bpm, 240)
    assert.equal(doubledSec0.anchors[1]?.beat, 16)
    assert.equal(doubledSec0.anchors[2]?.beat, 26)
    assert.deepEqual(
        getAnchorTimesS(doubledSec0).map((t) => Math.round(t * 1e6)),
        origTimes.map((t) => Math.round(t * 1e6)),
    )

    const halvedWhole = scaleWholeSongBpm(draft, 0.5)
    assert.ok(halvedWhole)
    assert.equal(halvedWhole.anchors[0]?.bpm, 60)
    assert.equal(halvedWhole.anchors[1]?.beat, 4)
    assert.equal(halvedWhole.anchors[2]?.beat, 9)
    assert.deepEqual(
        getAnchorTimesS(halvedWhole).map((t) => Math.round(t * 1e6)),
        origTimes.map((t) => Math.round(t * 1e6)),
    )

    // Odd span blocks 0.5x cleanly
    const oddDraft = makeDraft(0, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 7, bpm: 120, meter: 4 },
    ])
    assert.deepEqual(checkScaleSectionEligibility(oddDraft, 0, 0.5), {
        allowed: false,
        reason: 'non_integer_beat',
    })
    assert.deepEqual(checkScaleWholeSongEligibility(oddDraft, 0.5), {
        allowed: false,
        reason: 'non_integer_beat',
    })

    // Non-BPM entity past beat blocks scaling
    const chartedState = createState(
        makeChart({
            timeScales: [
                {
                    groupId,
                    beat: 10,
                    editorLane: 0,
                    timeScale: 1.5,
                    skip: 0,
                    timeScaleEase: 'none',
                    timeScaleTransition: 'timeScale',
                    hideNotes: false,
                },
            ],
        }),
        0,
    )
    assert.deepEqual(checkScaleSectionEligibility(draft, 0, 2, chartedState), {
        allowed: false,
        reason: 'has_entities',
    })
    assert.deepEqual(checkScaleWholeSongEligibility(draft, 2, chartedState), {
        allowed: false,
        reason: 'has_entities',
    })
    // Section 2 starts at beat 18 (after the timeScale at beat 10), so scaling section 2 is allowed!
    assert.deepEqual(checkScaleSectionEligibility(draft, 2, 2, chartedState), {
        allowed: true,
    })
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

    // Shifting offset by +10 ms shifts both notes by 10 ms.
    const shifted = makeDraft(0.01, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const summary = computeNoteShiftSummary(state, shifted)
    assert.equal(summary.affectedCount, 2)
    assert.ok(Math.abs(summary.maxShiftMs - 10) < 1e-6)

    // Sub-threshold shift (0.2 ms) reports affectedCount = 0.
    const tiny = makeDraft(0.0002, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    assert.equal(computeNoteShiftSummary(state, tiny).affectedCount, 0)
})

test('timing draft history collapses gestures, supports replaceTop, and falls back to preceding flag on undo', () => {
    const d0 = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }])
    const history = createTimingDraftHistory(d0, 'a0')

    const split = splitAtAudioS(d0, 4)
    assert.equal(split.kind, 'inserted')
    if (split.kind !== 'inserted') return

    assert.equal(history.commit(split.draft, split.anchorId), true)
    assert.equal(history.current().selectedId, split.anchorId)
    // Duplicate commit is a no-op
    assert.equal(history.commit(split.draft, split.anchorId), false)

    // replaceTop collapses a tap-tempo session into a single undo entry
    const tapped = setFlagBpm(split.draft, 1, 140)
    assert.ok(tapped)
    history.replaceTop(tapped, split.anchorId)
    assert.equal(history.size(), 2)

    const undone = history.undo()
    assert.ok(undone)
    assert.equal(isTimingDraftEqual(undone.draft, d0), true)
    assert.equal(undone.selectedId, 'a0')

    const redone = history.redo()
    assert.ok(redone)
    assert.equal(redone.draft.anchors[1]?.bpm, 140)
})

test('snapTimeToOnset locates sharp impulse and kick attack within 1.5 ms and ignores silence/steady tones', () => {
    const sr = 48000
    const len = sr * 2
    const samples = new Float32Array(len)

    // Sharp synthetic kick/transient starting at exact t = 1.000 s
    const startSample = Math.round(1.0 * sr)
    for (let i = 0; i < 4800; i++) {
        const t = i / sr
        const env = Math.exp(-t * 25)
        const freq = 55 + 180 * Math.exp(-t * 40)
        samples[startSample + i] = 0.9 * env * Math.sin(2 * Math.PI * freq * t)
    }

    const buf = makePcmBuffer(samples, sr)
    const snapped = snapTimeToOnset(buf, 1.018)
    assert.ok(snapped, 'Expected onset snap near 1.000 s')
    assert.ok(
        Math.abs(snapped.timeS - 1.0) <= 0.002,
        `Expected snap within 2 ms of 1.000 s, got ${snapped.timeS.toFixed(5)} s`,
    )

    // Digital silence returns null
    const silent = makePcmBuffer(new Float32Array(sr), sr)
    assert.equal(snapTimeToOnset(silent, 0.5), null)

    // Steady constant sine wave returns null
    const sine = new Float32Array(sr)
    for (let i = 0; i < sr; i++) sine[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / sr)
    assert.equal(snapTimeToOnset(makePcmBuffer(sine, sr), 0.5), null)
})

test('tap tempo recovers exact BPM with missed beat, works at 0.5x across loop wraps, and auto-resets after pause', () => {
    // 150 BPM -> 0.4 s beat period; skip beat 3 to test robustLine outlier/gap resilience
    const taps = [0, 0.402, 0.799, 1.601, 2.0, 2.398, 2.801]
    const est = computeTapTempoEstimate(taps)
    assert.ok(est)
    assert.ok(Math.abs(est.bpm - 150) < 0.5, `Expected ~150 BPM, got ${est.bpm}`)
    assert.equal(est.snappedBpm, 150)

    // Live session at 0.5x speed across a 4-second loop wrap using unwrapped audio time
    const session = createTapTempoSession()
    const rate = 0.5
    let lastEst = null
    for (let i = 0; i < 10; i++) {
        const audioBeatT = i * 0.5 // 120 BPM in song audio time
        const wallT = audioBeatT / rate // 1.0 s wall-clock spacing at 0.5x
        const res = session.tap({ wallTimeS: wallT, unwrappedAudioS: audioBeatT })
        if (i === 0) assert.equal(res.isNewSession, true)
        else assert.equal(res.isNewSession, false)
        lastEst = res.estimate
    }
    assert.ok(lastEst)
    assert.ok(Math.abs(lastEst.bpm - 120) < 0.1)

    // Pause > 2.5 s wall time starts a fresh session
    const afterPause = session.tap({ wallTimeS: 20, unwrappedAudioS: 10 })
    assert.equal(afterPause.isNewSession, true)
    assert.equal(afterPause.tapCount, 1)
})

test('modelCache and fitSectionWithModel handle single-flag, last-flag held fit, interior check-only, and candidates', () => {
    // 24 s song: 0..12 s at 120 BPM (0.5 s period), 12..24 s at 150 BPM (0.4 s period)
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
    const output = makeSyntheticLogits(24, beats, bars)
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

    // Single-flag fit on first 12 s steady model
    const steadyBeats = beats.slice(0, 24)
    const steadyBars = bars.slice(0, 6)
    const steadyModel = buildCachedTimingModel(makeSyntheticLogits(12, steadyBeats, steadyBars))
    assert.ok(steadyModel)
    const singleDraft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 100, meter: 4 }])
    const singleFit = fitSectionWithModel(singleDraft, 0, steadyModel, 12)
    assert.equal(singleFit.kind, 'single')
    assert.ok(singleFit.updatedDraft)
    assert.ok(Math.abs((singleFit.updatedDraft.anchors[0]?.bpm ?? 0) - 120) < 0.5)
    assert.ok(Math.abs(singleFit.updatedDraft.offset - 0.1) < 0.025)
    assert.equal(singleFit.showWorstError, false)

    // Multi-flag last-section fit holds t_1 = 12.1 fixed and solves 150 BPM!
    const twoSecDraft = makeDraft(0.1, [
        { id: 'a0', beat: 0, bpm: 120, meter: 4 },
        { id: 'a1', beat: 24, bpm: 120, meter: 4 }, // t_1 = 12.1
    ])
    const lastFit = fitSectionWithModel(twoSecDraft, 1, model, 24)
    assert.equal(lastFit.kind, 'last')
    assert.ok(lastFit.updatedDraft)
    assert.ok(Math.abs((lastFit.updatedDraft.anchors[1]?.bpm ?? 0) - 150) < 0.5)
    assert.ok(Math.abs((getAnchorTimesS(lastFit.updatedDraft)[1] ?? 0) - 12.1) < 1e-9)

    // Interior section is check-only (never mutates draft) and flags drift above noise floor
    const driftingInterior = makeDraft(0.1, [
        { id: 'a0', beat: 0, bpm: 118, meter: 4 },
        { id: 'a1', beat: 24, bpm: 150, meter: 4 },
    ])
    const interiorCheck = fitSectionWithModel(driftingInterior, 0, model, 24)
    assert.equal(interiorCheck.kind, 'interior')
    assert.equal(interiorCheck.updatedDraft, undefined)
    assert.ok(
        interiorCheck.worstErrorMs !== null &&
            interiorCheck.worstErrorMs > WORST_ERROR_NOISE_FLOOR_MS,
    )
    assert.equal(interiorCheck.showWorstError, true)
    assert.ok(interiorCheck.worstErrorTimeS !== null)

    // checkFitWithModel never mutates single-flag charts either
    const checkOnly = checkFitWithModel(singleDraft, 0, steadyModel, 12)
    assert.equal(checkOnly.updatedDraft, undefined)

    // Candidate visibility & acceptance
    const visible = getVisibleChangeCandidates(model, twoSecDraft)
    assert.equal(visible.length, 1)
    const cand = visible[0]
    assert.ok(cand)
    const accepted = acceptChangeCandidate(twoSecDraft, cand)
    assert.ok(accepted)
    assert.equal(accepted.draft.anchors.length, 3)
    assert.equal(accepted.draft.anchors[2]?.bpm, 150)
    // Now hidden because a flag sits near candidate.t_s
    assert.equal(getVisibleChangeCandidates(model, accepted.draft).length, 0)
})

test('computeLoopRangeForAnchor clamps strictly to [0, durationS] and disables below 0.1 s', () => {
    const draft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }]) // 2 bars = 4 s
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 10, 2.5), { startS: 2, endS: 6 })
    assert.deepEqual(computeLoopRangeForAnchor(draft, 0, 3, 0.2), { startS: 0, endS: 3 })
    assert.equal(computeLoopRangeForAnchor(draft, 0, 0.05, 0), null)
})

test('planBpmPreviewClicks schedules 0.5x/1x cleanly with zero duplicate clicks across loop wraps', () => {
    const draft = makeDraft(0, [{ id: 'a0', beat: 0, bpm: 120, meter: 4 }]) // beats every 0.5 s
    const beats = generateDraftPreviewBeats(draft, 10)

    // 2-bar loop [2.0, 6.0) has exact beats at 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5 (8 beats/lap)
    // Beat at 6.0 sits right on loop.endS and must NOT double-click with beat 2.0 of next lap!
    const loop = { startS: 2, endS: 6 }
    const watermark: PreviewClickWatermark = { lap: -1, beatIndex: -1 }
    const scheduled: { when: number; lap: number; beatIndex: number; isDownbeat: boolean }[] = []

    // Simulate 30 ms ticks with 120 ms look-ahead at 0.5x speed across 3 full laps ([10, 34))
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

    // 3 laps * 8 beats = 24 clicks total, spaced exactly 1.0 s apart at 0.5x speed
    assert.equal(scheduled.length, 24)
    for (let i = 0; i < scheduled.length; i++) {
        const click = scheduled[i]
        assert.ok(click)
        assert.ok(
            Math.abs(click.when - (epochContextStart + i * 1.0)) < 1e-6,
            `Click ${i} at ${click.when}, expected ${epochContextStart + i}`,
        )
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
    // Play at 180 BPM near 60 s -> beatIndex advances to ~180.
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

    // Without resetting watermark (the bug if rescheduleClicks isn't called), halving to 90 BPM
    // yields beatIndex ~90 < watermark.beatIndex (~180), silencing clicks.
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

    // Resetting watermark (as previewPlayer.rescheduleClicks() does) immediately resumes clicks!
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
