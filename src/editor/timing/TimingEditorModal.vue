<script setup lang="ts">
import {
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    useId,
    useTemplateRef,
    watch,
} from 'vue'
import { liveState } from '../../history'
import { i18n } from '../../i18n'
import BaseModal from '../../modals/BaseModal.vue'
import { showChoice } from '../../modals/choice'
import { startBpmPreviewPlayer } from '../../player'
import { defaultTempoDetectAdjustments, mapReaderResultToChart } from '../../tempoDetect/reader'
import {
    TempoDetectError,
    type InferenceProgress,
    type MappedTempoChart,
    type ReaderV2ChangeCandidate,
    type TempoDetectClient,
} from '../../tempoDetect/types'
import { interpolateRaw } from '../../utils/interpolate'
import { formatCount } from '../../utils/size'
import { chooseAudio } from '../commands/bgm/chooseAudio'
import SeverityIcon from '../SeverityIcon.vue'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import ResizeHandle from '../workspace/ResizeHandle.vue'
import WaitBar from '../workspace/WaitBar.vue'
import {
    acceptChangeCandidate,
    buildCachedTimingModel,
    canDeleteFlag,
    canSplitAtAudioS,
    checkScaleSectionEligibility,
    checkScaleWholeSongEligibility,
    collectChartNoteBeats,
    computeLoopRangeForAnchor,
    computeNoteShiftSummary,
    createTapTempoSession,
    createTimingDraftHistory,
    deleteFlag,
    draftAudioSToBeat,
    exportTimingDraftToChart,
    fitSectionWithModel,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    getCachedTimingModel,
    getVisibleChangeCandidates,
    importChartToTimingDraft,
    importMappedChartToTimingDraft,
    isTimingDraftEqual,
    MIN_LOOP_DURATION_S,
    moveFlagToAudioS,
    nudgeFlagByMs,
    scaleSectionBpm,
    scaleWholeSongBpm,
    setCachedTimingModel,
    setFlagBpm,
    setFlagMeter,
    shiftSingleFlagPhaseBeats,
    snapTimeToOnset,
    splitAtAudioS,
    validateTimingDraft,
    type TapTempoEstimate,
    type TimingDraftHistory,
} from './core'
import TimingInspector from './TimingInspector.vue'
import TimingSectionsSheet from './TimingSectionsSheet.vue'
import TimingTimelineCanvas from './TimingTimelineCanvas.vue'
import TimingTransportBar from './TimingTransportBar.vue'
import type {
    CachedTimingModel,
    FitSectionSummary,
    TimingDraft,
    TimingLayoutForm,
    TimingLoopRange,
    TimingPlaybackSpeed,
    TimingSelection,
} from './types'

const emit = defineEmits<{
    close: [mapped?: MappedTempoChart]
}>()

const ids = useId()
const root = useTemplateRef<HTMLDivElement>('root')
const timelineRef = useTemplateRef<{
    zoomBy(factor: number): void
    jumpToTime(timeS: number): void
    cancelActiveDrag(): boolean
    isDragging: boolean
}>('timelineRef')
const inspectorRef = useTemplateRef<{
    commitPendingField(): boolean
    revertPendingField(): boolean
    hasUncommittedText(): boolean
    closeOverflow(): boolean
}>('inspectorRef')

// --- Live BGM state ---
const liveBgm = computed(() => liveState.value.bgm)
const bgmBuffer = computed(() => liveBgm.value.buffer)
const isDecodingBgm = computed(() => !!liveBgm.value.meta && !liveBgm.value.buffer)
const durationS = computed(() => bgmBuffer.value?.duration ?? 0)
const noteBeats = computed(() => collectChartNoteBeats(liveState.value))

// --- Draft & Local Undo/Redo History ---
const initialDraft = shallowRef<TimingDraft>(importChartToTimingDraft(liveState.value))
const history: TimingDraftHistory = createTimingDraftHistory(initialDraft.value)
const draft = shallowRef<TimingDraft>(history.current().draft)
const canUndo = ref(false)
const canRedo = ref(false)
const selection = shallowRef<TimingSelection>({
    kind: 'flag',
    anchorId: draft.value.anchors[0]?.id ?? 'anchor-0',
})
const sectionsOpen = ref(false)

const selectedIndex = computed(() => {
    const sel = selection.value
    if (sel.kind === 'flag') {
        const idx = draft.value.anchors.findIndex((a) => a.id === sel.anchorId)
        return idx >= 0 ? idx : 0
    }
    return Math.min(draft.value.anchors.length - 1, Math.max(0, sel.sectionIndex))
})

const selectedAnchorId = computed(
    () => draft.value.anchors[selectedIndex.value]?.id ?? draft.value.anchors[0]?.id ?? 'anchor-0',
)

const isDirty = computed(() => !isTimingDraftEqual(draft.value, initialDraft.value))
const draftError = computed(() => validateTimingDraft(draft.value))
const noteShift = computed(() => computeNoteShiftSummary(liveState.value, draft.value))

const noteShiftWarning = computed(() => {
    const summary = noteShift.value
    if (summary.affectedCount <= 0) return undefined
    const template = i18n.value.commands.timing.noteShiftWarning
    const parts = template.split('|')
    const chosen =
        summary.affectedCount === 1 ? (parts[0] ?? template) : (parts[1] ?? parts[0] ?? template)
    return interpolateRaw(
        chosen,
        formatCount(summary.affectedCount),
        formatCount(Math.round(summary.maxShiftMs)),
    )
})

const syncHistoryState = () => {
    const snap = history.current()
    draft.value = snap.draft
    canUndo.value = history.canUndo()
    canRedo.value = history.canRedo()
    if (selection.value.kind === 'flag') {
        selection.value = { kind: 'flag', anchorId: snap.selectedId }
    }
}

const commitDraft = (next: TimingDraft, nextSelection?: TimingSelection) => {
    const targetId =
        nextSelection?.kind === 'flag'
            ? nextSelection.anchorId
            : (next.anchors[nextSelection?.sectionIndex ?? selectedIndex.value]?.id ??
              selectedAnchorId.value)
    history.commit(next, targetId)
    syncHistoryState()
    if (nextSelection) selection.value = nextSelection
    resetTapSession()
    fitSummary.value = null
    refreshLoopAfterCommit()
}

// --- Cached Model & Auto-Detect State ---
const cachedModel = shallowRef<CachedTimingModel>()
const isDetecting = ref(false)
const detectProgress = ref<InferenceProgress>({ phase: 'fetch' })
const detectErrorKind = ref<'load' | 'analyze' | undefined>()
const detectErrorDetail = ref<string>()
const isErrorDetailOpen = ref(false)
const fitSummary = shallowRef<FitSectionSummary | null>(null)

let detectController: AbortController | undefined

watch(
    bgmBuffer,
    (buffer) => {
        cachedModel.value = buffer ? getCachedTimingModel(buffer) : undefined
        fitSummary.value = null
        detectErrorKind.value = undefined
        detectErrorDetail.value = undefined
    },
    { immediate: true },
)

const visibleCandidates = computed<readonly ReaderV2ChangeCandidate[]>(() =>
    cachedModel.value ? getVisibleChangeCandidates(cachedModel.value, draft.value) : [],
)

const weakRegions = computed(() => cachedModel.value?.result.weak_regions ?? [])

const modelConfidenceWarning = computed(() => {
    const res = cachedModel.value?.result
    if (!res) return undefined
    if (res.fallback !== null) return i18n.value.commands.timing.fallbackWarning
    if (res.confidence < 0.55) return i18n.value.commands.timing.uncertainWarning
    return undefined
})

const detectStatusText = computed(() => {
    switch (detectProgress.value.phase) {
        case 'fetch':
            return i18n.value.commands.timing.loading
        case 'decompress':
            return i18n.value.commands.timing.preparing
        case 'mel':
        case 'infer':
        case 'decode':
            return i18n.value.commands.timing.analyzing
    }
})

const detectProgressPercent = computed(() => {
    if (
        detectProgress.value.phase === 'decompress' ||
        detectProgress.value.fraction === undefined ||
        detectProgress.value.fraction <= 0
    )
        return undefined
    return Math.round(Math.max(0, Math.min(1, detectProgress.value.fraction)) * 100)
})

const cancelDetect = () => {
    detectController?.abort()
    detectController = undefined
    isDetecting.value = false
}

const runDetect = async () => {
    const buffer = bgmBuffer.value
    if (!buffer || isDetecting.value) return
    if (!inspectorRef.value?.commitPendingField()) return

    cancelDetect()
    stopPreview(true)
    const controller = new AbortController()
    detectController = controller
    isDetecting.value = true
    detectProgress.value = { phase: 'fetch', fraction: 0 }
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    isErrorDetailOpen.value = false

    const isAborted = () => controller.signal.aborted
    let client: TempoDetectClient | undefined
    try {
        const { createTempoDetectClient } = await import('../../tempoDetect/inference/client')
        if (isAborted()) return
        client = createTempoDetectClient()
        const output = await client.detect(buffer, {
            signal: controller.signal,
            includeLogits: true,
            onProgress: (next) => {
                if (!isAborted()) detectProgress.value = next
            },
        })
        if (isAborted()) return
        const cached = buildCachedTimingModel(output)
        if (cached) {
            setCachedTimingModel(buffer, cached)
            cachedModel.value = cached
        }
        const mapped = mapReaderResultToChart(
            output.result,
            defaultTempoDetectAdjustments(),
            buffer.duration,
        )
        const nextDraft = importMappedChartToTimingDraft(mapped)
        const firstId = nextDraft.anchors[0]?.id ?? 'anchor-0'
        commitDraft(nextDraft, { kind: 'flag', anchorId: firstId })
        playheadS.value = Math.max(0, nextDraft.offset)
        timelineRef.value?.jumpToTime(playheadS.value)
    } catch (error) {
        if (
            controller.signal.aborted ||
            (error instanceof TempoDetectError && error.code === 'aborted') ||
            (error instanceof DOMException && error.name === 'AbortError')
        )
            return
        if (
            error instanceof TempoDetectError &&
            (error.code === 'offline' ||
                error.code === 'fetchFailed' ||
                error.code === 'corruptAsset')
        ) {
            detectErrorKind.value = 'load'
        } else {
            detectErrorKind.value = 'analyze'
        }
        detectErrorDetail.value = error instanceof Error ? error.message : String(error)
    } finally {
        // Always terminate worker so 22.75 MB+ WASM/WebGL2 never lingers resident.
        client?.dispose()
        if (detectController === controller) {
            detectController = undefined
            isDetecting.value = false
        }
    }
}

// --- Audition / Preview Playback ---
type ArmedLoopAnchor = {
    readonly anchorId: string
    readonly barIndex: number
}

const isPlaying = ref(false)
const playheadS = ref(Math.max(0, initialDraft.value.offset))
const clicksEnabled = ref(true)
const loopEnabled = ref(false)
const speed = ref<TimingPlaybackSpeed>(1)
const snapEnabled = ref(true)
const armedLoopAnchor = shallowRef<ArmedLoopAnchor | null>(null)
const frozenLoopRange = shallowRef<TimingLoopRange | null>(null)

const playheadBeat = computed(() => draftAudioSToBeat(draft.value, playheadS.value))
const previewBeats = computed(() => generateDraftPreviewBeats(draft.value, durationS.value))
const computedLoopRange = computed(() =>
    computeLoopRangeForAnchor(draft.value, selectedIndex.value, durationS.value, playheadS.value),
)
const activeLoopRange = computed(() =>
    loopEnabled.value ? (frozenLoopRange.value ?? computedLoopRange.value) : null,
)
const canLoop = computed(() => computedLoopRange.value !== null)

const sameLoopRange = (a: TimingLoopRange | null, b: TimingLoopRange | null): boolean => {
    if (a === b) return true
    if (!a || !b) return false
    return Math.abs(a.startS - b.startS) < 1e-6 && Math.abs(a.endS - b.endS) < 1e-6
}

const captureArmedLoopAnchor = (
    sectionIdx: number,
    refPlayheadS?: number,
): ArmedLoopAnchor | null => {
    const anchor = draft.value.anchors[sectionIdx]
    if (!anchor) return null
    const barDurationS = (anchor.meter * 60) / anchor.bpm
    let barIndex = 0
    if (refPlayheadS !== undefined && barDurationS > 0 && Number.isFinite(barDurationS)) {
        const times = getAnchorTimesS(draft.value)
        const secStartS = times[sectionIdx] ?? draft.value.offset
        const secEndS = times[sectionIdx + 1] ?? durationS.value
        if (refPlayheadS >= secStartS - 1e-6 && refPlayheadS < secEndS - 1e-6) {
            barIndex = Math.max(0, Math.floor((refPlayheadS - secStartS + 1e-9) / barDurationS))
        }
    }
    return { anchorId: anchor.id, barIndex }
}

const computeArmedLoopRange = (armed: ArmedLoopAnchor | null): TimingLoopRange | null => {
    const durS = durationS.value
    if (!armed || !Number.isFinite(durS) || durS < MIN_LOOP_DURATION_S) return null
    const foundIdx = draft.value.anchors.findIndex((a) => a.id === armed.anchorId)
    const secIdx = foundIdx >= 0 ? foundIdx : selectedIndex.value
    const anchor = draft.value.anchors[secIdx]
    if (!anchor) return null
    const barDurationS = (anchor.meter * 60) / anchor.bpm
    if (!(barDurationS > 0) || !Number.isFinite(barDurationS)) return null
    const times = getAnchorTimesS(draft.value)
    const secStartS = times[secIdx] ?? draft.value.offset
    let rawStartS = secStartS + armed.barIndex * barDurationS
    if (rawStartS < 0) {
        const skipBars = Math.ceil(-rawStartS / barDurationS - 1e-9)
        rawStartS += skipBars * barDurationS
    }
    const startS = Math.max(0, Math.min(durS, rawStartS))
    const endS = Math.max(startS, Math.min(durS, startS + 2 * barDurationS))
    if (endS - startS < MIN_LOOP_DURATION_S) {
        return computeLoopRangeForAnchor(draft.value, secIdx, durS)
    }
    return { startS, endS }
}
const canSplit = computed(() => canSplitAtAudioS(draft.value, playheadS.value))
const canDeleteSelected = computed(() => canDeleteFlag(draft.value, selectedIndex.value))

const sectionHalfEligibility = computed(() =>
    checkScaleSectionEligibility(draft.value, selectedIndex.value, 0.5, liveState.value),
)
const sectionDoubleEligibility = computed(() =>
    checkScaleSectionEligibility(draft.value, selectedIndex.value, 2, liveState.value),
)
const wholeHalfEligibility = computed(() =>
    checkScaleWholeSongEligibility(draft.value, 0.5, liveState.value),
)
const wholeDoubleEligibility = computed(() =>
    checkScaleWholeSongEligibility(draft.value, 2, liveState.value),
)

let previewPlayer: ReturnType<typeof startBpmPreviewPlayer> | undefined
let previewFrame = 0

// Keep scheduled clicks aligned immediately when BPM/offset changes mid-playback.
watch(previewBeats, () => {
    previewPlayer?.rescheduleClicks()
})

const stopPreview = (immediately = false) => {
    cancelAnimationFrame(previewFrame)
    previewFrame = 0
    if (previewPlayer) {
        previewPlayer.stop(immediately)
        previewPlayer = undefined
    }
    isPlaying.value = false
}

const syncPreviewClock = () => {
    if (!previewPlayer || !isPlaying.value) return
    playheadS.value = previewPlayer.time()
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const startPreviewAt = (timeS: number) => {
    const buffer = bgmBuffer.value
    if (!buffer) return
    stopPreview(true)
    const clamped = Math.max(0, Math.min(buffer.duration, timeS))
    const loop = loopEnabled.value ? (frozenLoopRange.value ?? computedLoopRange.value) : null
    if (loopEnabled.value) frozenLoopRange.value = loop
    playheadS.value =
        loop && (clamped < loop.startS || clamped >= loop.endS) ? loop.startS : clamped
    isPlaying.value = true
    previewPlayer = startBpmPreviewPlayer({
        buffer,
        startTimeS: playheadS.value,
        beats: () => previewBeats.value,
        clicksEnabled: () => clicksEnabled.value,
        playbackRate: speed.value,
        loopRange: loop,
        onInterrupted: () => {
            if (previewPlayer) playheadS.value = previewPlayer.time()
            stopPreview(true)
        },
        onEnded: () => {
            stopPreview(true)
            playheadS.value = 0
        },
        onFailure: () => {
            stopPreview(true)
        },
    })
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const togglePlay = () => {
    if (!bgmBuffer.value || isDetecting.value) return
    if (!inspectorRef.value?.commitPendingField()) return
    if (isPlaying.value) {
        if (previewPlayer) playheadS.value = previewPlayer.time()
        stopPreview(false)
    } else {
        startPreviewAt(playheadS.value)
    }
}

const toggleClicks = () => {
    clicksEnabled.value = !clicksEnabled.value
}

const toggleLoop = () => {
    if (!canLoop.value && !loopEnabled.value) return
    loopEnabled.value = !loopEnabled.value
    if (loopEnabled.value) {
        armedLoopAnchor.value = captureArmedLoopAnchor(selectedIndex.value, playheadS.value)
        frozenLoopRange.value = computeArmedLoopRange(armedLoopAnchor.value)
        if (!frozenLoopRange.value) {
            loopEnabled.value = false
            armedLoopAnchor.value = null
        }
    } else {
        armedLoopAnchor.value = null
        frozenLoopRange.value = null
    }
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setLoopRange(frozenLoopRange.value)
    }
}

const setSpeed = (nextSpeed: TimingPlaybackSpeed) => {
    if (speed.value === nextSpeed) return
    speed.value = nextSpeed
    resetTapSession()
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setPlaybackRate(nextSpeed)
    }
}

const cycleSpeed = () => {
    const order: readonly TimingPlaybackSpeed[] = [1, 0.75, 0.5]
    const next = order[(order.indexOf(speed.value) + 1) % order.length] ?? 1
    setSpeed(next)
}

const refreshLoopAfterCommit = () => {
    if (!loopEnabled.value) return
    const prevLoop = frozenLoopRange.value
    if (
        !armedLoopAnchor.value ||
        !draft.value.anchors.some((a) => a.id === armedLoopAnchor.value?.anchorId)
    ) {
        armedLoopAnchor.value = captureArmedLoopAnchor(selectedIndex.value, prevLoop?.startS)
    }
    const nextLoop = computeArmedLoopRange(armedLoopAnchor.value)
    frozenLoopRange.value = nextLoop
    if (!nextLoop) {
        loopEnabled.value = false
        armedLoopAnchor.value = null
    }
    if (previewPlayer && isPlaying.value && !sameLoopRange(prevLoop, nextLoop)) {
        previewPlayer.setLoopRange(nextLoop)
    }
}

const onSeek = (timeS: number) => {
    resetTapSession()
    playheadS.value = Math.max(0, Math.min(durationS.value, timeS))
    if (isPlaying.value) startPreviewAt(playheadS.value)
}

// --- Draft Mutation Handlers ---
const onSelectIndex = (index: number) => {
    const clamped = Math.max(0, Math.min(draft.value.anchors.length - 1, index))
    const target = draft.value.anchors[clamped]
    if (!target) return
    resetTapSession()
    selection.value = { kind: 'flag', anchorId: target.id }
    const times = getAnchorTimesS(draft.value)
    const timeS = Math.max(0, times[clamped] ?? 0)
    timelineRef.value?.jumpToTime(timeS)
    if (loopEnabled.value) {
        armedLoopAnchor.value = { anchorId: target.id, barIndex: 0 }
        refreshLoopAfterCommit()
    }
}

const onSelectFlagFromSheet = (anchorId: string, timeS: number) => {
    resetTapSession()
    selection.value = { kind: 'flag', anchorId }
    sectionsOpen.value = false
    timelineRef.value?.jumpToTime(timeS)
    if (loopEnabled.value) {
        armedLoopAnchor.value = { anchorId, barIndex: 0 }
        refreshLoopAfterCommit()
    }
}

const onCanvasSelect = (nextSel: TimingSelection) => {
    resetTapSession()
    selection.value = nextSel
}

const commitBeforeCanvasInteract = (): TimingDraft | null => {
    if (isDetecting.value) return null
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return null
    return draft.value
}

const onCommitOffsetMs = (offsetMs: number) => {
    const nextOffset = Number((offsetMs / 1000).toPrecision(15))
    const next = moveFlagToAudioS(draft.value, 0, nextOffset)
    commitDraft(next)
}

const onCommitBpm = (bpm: number) => {
    const next = setFlagBpm(draft.value, selectedIndex.value, bpm)
    if (next) commitDraft(next)
}

const onCommitMeter = (meter: number) => {
    const next = setFlagMeter(draft.value, selectedIndex.value, meter)
    if (next) commitDraft(next)
}

// Hold-to-repeat nudge: preview live during hold, commit 1 undo snapshot on release.
let nudgeBaseDraft: TimingDraft | undefined
const onNudgeStep = (deltaMs: number) => {
    nudgeBaseDraft ??= draft.value
    draft.value = nudgeFlagByMs(draft.value, selectedIndex.value, deltaMs)
}

const onNudgeCommit = () => {
    const base = nudgeBaseDraft
    nudgeBaseDraft = undefined
    if (!base) return
    commitDraft(draft.value)
}

const onNudgeCancel = () => {
    const base = nudgeBaseDraft
    nudgeBaseDraft = undefined
    if (!base) return
    draft.value = base
}

const onSplit = () => {
    if (!inspectorRef.value?.commitPendingField()) return
    const result = splitAtAudioS(draft.value, playheadS.value)
    if (result.kind === 'invalid') return
    if (result.kind === 'existing') {
        selection.value = { kind: 'flag', anchorId: result.anchorId }
        return
    }
    commitDraft(result.draft, { kind: 'flag', anchorId: result.anchorId })
}

const onDeleteFlag = (index = selectedIndex.value) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const next = deleteFlag(draft.value, index)
    if (!next) return
    const prevAnchor = next.anchors[Math.max(0, index - 1)]
    commitDraft(next, prevAnchor ? { kind: 'flag', anchorId: prevAnchor.id } : undefined)
}

const onSnapToOnset = () => {
    const buffer = bgmBuffer.value
    if (!buffer) return
    const times = getAnchorTimesS(draft.value)
    const curTime = times[selectedIndex.value] ?? draft.value.offset
    const snapped = snapTimeToOnset(buffer, curTime)
    if (!snapped) return
    const next = moveFlagToAudioS(draft.value, selectedIndex.value, snapped.timeS)
    commitDraft(next)
}

const onScaleSection = (factor: 0.5 | 2) => {
    const next = scaleSectionBpm(draft.value, selectedIndex.value, factor, liveState.value)
    if (next) commitDraft(next)
}

const onScaleWholeSong = (factor: 0.5 | 2) => {
    const next = scaleWholeSongBpm(draft.value, factor, liveState.value)
    if (next) commitDraft(next)
}

const onShiftPhase = (deltaBeats: number) => {
    const next = shiftSingleFlagPhaseBeats(draft.value, deltaBeats)
    if (next) commitDraft(next)
}

const onFitSection = () => {
    const model = cachedModel.value
    if (!model) return
    const summary = fitSectionWithModel(draft.value, selectedIndex.value, model, durationS.value)
    if (summary.updatedDraft) {
        commitDraft(summary.updatedDraft)
    }
    fitSummary.value = summary
}

const onAcceptCandidate = (cand: ReaderV2ChangeCandidate) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const accepted = acceptChangeCandidate(draft.value, cand)
    if (!accepted) return
    commitDraft(accepted.draft, { kind: 'flag', anchorId: accepted.anchorId })
}

// --- Tap Tempo (Unwrapped audio BPM-only, 1 undo snapshot per session) ---
const tapSession = createTapTempoSession()
const tapEstimate = shallowRef<TapTempoEstimate | null>(null)
let tapHasCommittedSession = false

const resetTapSession = () => {
    tapSession.reset()
    tapEstimate.value = null
    tapHasCommittedSession = false
}

const onTap = () => {
    if (isDetecting.value) return
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return
    const wallTimeS = performance.now() / 1000
    const unwrappedAudioS = previewPlayer && isPlaying.value ? previewPlayer.unwrappedTime() : null
    const res = tapSession.tap({ wallTimeS, unwrappedAudioS })
    if (res.isNewSession) tapHasCommittedSession = false
    tapEstimate.value = res.estimate
    if (!res.estimate) return
    const next = setFlagBpm(draft.value, selectedIndex.value, res.estimate.snappedBpm)
    if (!next) return
    if (!tapHasCommittedSession) {
        tapHasCommittedSession = history.commit(next, selectedAnchorId.value)
        syncHistoryState()
    } else {
        history.replaceTop(next, selectedAnchorId.value)
        syncHistoryState()
    }
    fitSummary.value = null
}

// --- Drag callbacks from Timeline Canvas ---
const onPreviewDraft = (next: TimingDraft, nextSel?: TimingSelection) => {
    draft.value = next
    if (nextSel) selection.value = nextSel
}

const onCommitDrag = (next: TimingDraft, nextSel?: TimingSelection) => {
    commitDraft(next, nextSel)
}

const onCancelDrag = (baseDraft: TimingDraft, baseSel: TimingSelection) => {
    draft.value = baseDraft
    selection.value = baseSel
}

// --- Draft Undo / Redo ---
const onUndo = () => {
    if (isDetecting.value) return
    if (!inspectorRef.value?.commitPendingField()) return
    const snap = history.undo()
    if (!snap) return
    resetTapSession()
    fitSummary.value = null
    syncHistoryState()
    refreshLoopAfterCommit()
}

const onRedo = () => {
    if (isDetecting.value) return
    if (!inspectorRef.value?.commitPendingField()) return
    const snap = history.redo()
    if (!snap) return
    resetTapSession()
    fitSummary.value = null
    syncHistoryState()
    refreshLoopAfterCommit()
}

// --- Strict 4-Form Layout Engine + Desktop ResizeHandle + Virtual Keyboard Freeze ---
const form = ref<TimingLayoutForm>('two')
const sideWidthPx = ref(272)
let sideResizeStart: { origin: number } | undefined

const isTypingInDialog = (dialog: Element | null) => {
    const active = document.activeElement
    return (
        !!active &&
        !!dialog?.contains(active) &&
        active.matches('input:not([type="button"], [type="checkbox"], [type="radio"]), textarea')
    )
}

let layoutHeld = false
let lastDialogWidth = 0
let lastDialogHeight = 0
const measureForm = () => {
    const el = root.value
    const dialog = el?.closest('dialog')
    if (!el || !dialog) return
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const w = dialog.clientWidth
    const h = dialog.clientHeight
    const next: TimingLayoutForm =
        h < 30 * rem ? (w >= 35 * rem ? 'land' : 'short') : w >= 53 * rem ? 'two' : 'one'

    // Freeze layout form only when a virtual keyboard shrinks height at the same width while typing.
    // Keep pre-keyboard lastDialogHeight intact while frozen so subsequent resize ticks stay held.
    const isKeyboardShrink =
        lastDialogWidth > 0 &&
        w === lastDialogWidth &&
        h < lastDialogHeight &&
        isTypingInDialog(dialog)
    if (isKeyboardShrink) {
        if (next !== form.value) layoutHeld = true
        return
    }
    lastDialogWidth = w
    lastDialogHeight = h
    layoutHeld = false
    form.value = next
    if (next === 'two' || next === 'land') sectionsOpen.value = false
}

const onSideResizeStart = () => {
    sideResizeStart = { origin: sideWidthPx.value }
}
const onSideResizeMove = (delta: number) => {
    if (!sideResizeStart) return
    sideWidthPx.value = Math.max(224, Math.min(384, Math.round(sideResizeStart.origin - delta)))
}
const onSideResizeEnd = () => {
    sideResizeStart = undefined
}
const onSideResizeCancel = () => {
    if (sideResizeStart) sideWidthPx.value = sideResizeStart.origin
    sideResizeStart = undefined
}

let dialogObserver: ResizeObserver | undefined
let dialogEl: HTMLDialogElement | null | undefined

const onDialogFocusOut = () => {
    if (layoutHeld) setTimeout(measureForm, 0)
}

onMounted(() => {
    dialogEl = root.value?.closest('dialog') ?? null
    dialogObserver = new ResizeObserver(measureForm)
    if (dialogEl) dialogObserver.observe(dialogEl)
    window.visualViewport?.addEventListener('resize', measureForm)
    dialogEl?.addEventListener('focusout', onDialogFocusOut)
    dialogEl?.addEventListener('keydown', onKeydown)
    measureForm()
})

onBeforeUnmount(() => {
    cancelDetect()
    stopPreview(true)
    dialogObserver?.disconnect()
    window.visualViewport?.removeEventListener('resize', measureForm)
    dialogEl?.removeEventListener('focusout', onDialogFocusOut)
    dialogEl?.removeEventListener('keydown', onKeydown)
})

// --- Escape Hierarchy, Discard Confirm, & Atomic Apply ---
const hasUncommittedInput = ref(false)
const isOverflowOpen = ref(false)

const modalBusy = computed(
    () =>
        isDetecting.value ||
        isDirty.value ||
        hasUncommittedInput.value ||
        isOverflowOpen.value ||
        sectionsOpen.value ||
        !!timelineRef.value?.isDragging,
)

const confirmDiscard = async (): Promise<boolean> => {
    if (!isDirty.value && !hasUncommittedInput.value) return true
    const choice = await showChoice({
        title: () => i18n.value.commands.timing.discardTitle,
        choices: [
            {
                value: 'discard' as const,
                label: () => i18n.value.commands.timing.discard,
                danger: true,
            },
        ],
        cancelIsDefault: true,
    })
    return choice === 'discard'
}

const onRequestClose = async () => {
    if (isDetecting.value) {
        cancelDetect()
        return
    }
    stopPreview(true)
    if (!(await confirmDiscard())) return
    emit('close')
}

const onModalCancel = () => {
    // 1. Cancel active canvas drag & revert.
    if (timelineRef.value?.cancelActiveDrag()) return
    // 2. Revert focused input field.
    if (inspectorRef.value?.revertPendingField()) return
    // 3. Cancel active detection.
    if (isDetecting.value) {
        cancelDetect()
        return
    }
    // 4. Close open overflow menu or sections overlay.
    if (inspectorRef.value?.closeOverflow()) return
    if (sectionsOpen.value) {
        sectionsOpen.value = false
        return
    }
    // 5. Close with discard confirmation when dirty.
    void onRequestClose()
}

const onKeydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    const target = event.target as HTMLElement | null
    const inInput = !!target?.matches(
        'input:not([type="button"], [type="checkbox"], [type="radio"]), textarea, select',
    )

    // Draft-local Ctrl/Cmd+Z and Ctrl/Cmd+Y / Shift+Cmd+Z.
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const lower = event.key.toLowerCase()
        if (lower === 'z') {
            if (inInput && inspectorRef.value?.hasUncommittedText()) return
            event.preventDefault()
            event.stopPropagation()
            if (event.shiftKey) onRedo()
            else onUndo()
            return
        }
        if (lower === 'y') {
            if (inInput && inspectorRef.value?.hasUncommittedText()) return
            event.preventDefault()
            event.stopPropagation()
            onRedo()
            return
        }
    }

    if (inInput || event.ctrlKey || event.metaKey || event.altKey) return

    if (event.key === ' ') {
        if (target?.matches('button, summary, [role="switch"], [role="menuitem"]')) return
        event.preventDefault()
        togglePlay()
        return
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (target?.matches('button, [role="separator"], [role="menuitem"]')) return
        event.preventDefault()
        const step = event.shiftKey ? 1 : 0.1
        onSeek(playheadS.value + (event.key === 'ArrowLeft' ? -step : step))
        return
    }

    if (event.key === '=' || event.key === '+') {
        event.preventDefault()
        timelineRef.value?.zoomBy(1.35)
        return
    }
    if (event.key === '-') {
        event.preventDefault()
        timelineRef.value?.zoomBy(1 / 1.35)
    }
}

const onApply = async () => {
    if (!inspectorRef.value?.commitPendingField()) return
    if (draftError.value || !isDirty.value) return
    stopPreview(true)
    const mapped = exportTimingDraftToChart(draft.value, durationS.value)
    await nextTick()
    emit('close', mapped)
}

const onChooseAudio = () => {
    void chooseAudio()
}

const isCompactHeader = computed(() => form.value === 'one' || form.value === 'short')
const canApply = computed(
    () => (isDirty.value || hasUncommittedInput.value) && !draftError.value && !isDetecting.value,
)
</script>

<template>
    <BaseModal
        :title="i18n.commands.timing.title"
        fill
        :close-disabled="false"
        @close="onRequestClose"
    >
        <template #header>
            <div class="flex min-w-0 flex-1 items-center justify-between gap-2 pl-2.5">
                <span
                    class="min-w-0 truncate text-lg leading-tight font-bold"
                    :class="isCompactHeader ? 'hidden min-[30rem]:inline' : 'inline'"
                >
                    {{ i18n.commands.timing.title }}
                </span>

                <div
                    class="flex min-w-0 items-center gap-1.5"
                    :class="isCompactHeader ? 'flex-1 justify-end' : 'shrink-0'"
                >
                    <button
                        type="button"
                        class="ghost ghost-band flex size-8 shrink-0 items-center justify-center rounded-full"
                        :aria-label="i18n.commands.undo.title"
                        :title="i18n.commands.undo.title"
                        :disabled="!canUndo || isDetecting"
                        data-timing-undo
                        @mousedown.prevent
                        @click="onUndo"
                    >
                        <svg class="size-4 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M6.5 3.25 2 7l4.5 3.75V8.25h3.25a2.5 2.5 0 0 1 0 5H7.5v1.5h2.25a4 4 0 0 0 0-8H6.5V3.25Z"
                            />
                        </svg>
                    </button>
                    <button
                        type="button"
                        class="ghost ghost-band flex size-8 shrink-0 items-center justify-center rounded-full"
                        :aria-label="i18n.commands.redo.title"
                        :title="i18n.commands.redo.title"
                        :disabled="!canRedo || isDetecting"
                        data-timing-redo
                        @mousedown.prevent
                        @click="onRedo"
                    >
                        <svg class="size-4 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M9.5 3.25 14 7l-4.5 3.75V8.25H6.25a2.5 2.5 0 0 0 0 5H8.5v1.5H6.25a4 4 0 0 1 0-8H9.5V3.25Z"
                            />
                        </svg>
                    </button>

                    <button
                        v-if="bgmBuffer"
                        type="button"
                        class="btn btn-secondary h-8 shrink-0 rounded-full px-3 text-sm font-normal"
                        :disabled="isDetecting"
                        data-timing-detect
                        @mousedown.prevent
                        @click="runDetect"
                    >
                        {{
                            isDetecting
                                ? i18n.commands.timing.detecting
                                : i18n.commands.timing.detect
                        }}
                    </button>

                    <button
                        type="button"
                        class="btn btn-primary h-8 shrink-0 rounded-full px-3.5 text-sm font-normal"
                        :disabled="!canApply"
                        data-timing-apply
                        @mousedown.prevent
                        @click="onApply"
                    >
                        {{ i18n.commands.timing.apply }}
                    </button>
                </div>
            </div>
        </template>

        <div
            ref="root"
            class="flex min-h-0 flex-1 flex-col overflow-hidden"
            :data-timing-form="form"
            :data-modal-busy="modalBusy || undefined"
            @modalcancel="onModalCancel"
        >
            <!-- Empty / Decoding BGM State -->
            <div
                v-if="!bgmBuffer"
                class="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6 text-center"
                data-timing-empty
            >
                <div v-if="isDecodingBgm" class="flex w-full max-w-sm flex-col gap-2">
                    <span :id="`${ids}-decoding`" role="status">{{
                        i18n.commands.bgm.modal.decoding
                    }}</span>
                    <WaitBar :labelledby="`${ids}-decoding`" />
                </div>
                <template v-else>
                    <p class="text-fg/80">{{ i18n.commands.timing.noBgm }}</p>
                    <button
                        type="button"
                        class="btn btn-primary h-9 min-w-24 rounded-full px-4"
                        data-autofocus
                        data-timing-choose-audio
                        @click="onChooseAudio"
                    >
                        {{ i18n.notice.chooseAudio }}
                    </button>
                </template>
            </div>

            <!-- Active Timing Workspace -->
            <template v-else>
                <!-- Inline Detection Progress / Error / Warning Banner -->
                <div
                    v-if="isDetecting"
                    class="flex shrink-0 items-center gap-3 border-b border-fg/15 bg-modal px-3 py-2 text-sm"
                    data-timing-detect-progress
                >
                    <div class="flex min-w-0 flex-1 flex-col gap-1">
                        <span :id="`${ids}-detect`" role="status">{{ detectStatusText }}</span>
                        <WaitBar :value="detectProgressPercent" :labelledby="`${ids}-detect`" />
                    </div>
                    <button
                        type="button"
                        class="btn btn-secondary h-8 shrink-0 rounded-full px-3 text-sm"
                        data-timing-detect-cancel
                        @click="cancelDetect"
                    >
                        {{ i18n.modals.confirm.cancel }}
                    </button>
                </div>

                <div
                    v-else-if="detectErrorKind"
                    class="flex shrink-0 flex-col gap-2 border-b border-fg/15 bg-modal px-3 py-2 text-sm"
                    data-timing-detect-error
                >
                    <div class="flex flex-wrap items-center justify-between gap-2" role="status">
                        <div class="flex min-w-0 items-start gap-2">
                            <SeverityIcon severity="error" class="mt-0.5 size-4 shrink-0" />
                            <span>{{
                                detectErrorKind === 'load'
                                    ? i18n.commands.timing.loadFailed
                                    : i18n.commands.timing.analyzeFailed
                            }}</span>
                        </div>
                        <button
                            type="button"
                            class="btn btn-primary h-8 shrink-0 rounded-full px-3 text-sm"
                            data-timing-try-again
                            @click="runDetect"
                        >
                            {{ i18n.commands.timing.tryAgain }}
                        </button>
                    </div>
                    <details
                        v-if="detectErrorDetail"
                        class="max-h-24 overflow-auto text-xs wrap-break-word"
                        @toggle="isErrorDetailOpen = ($event.target as HTMLDetailsElement).open"
                    >
                        <summary
                            class="focus-ring flex h-6 w-fit list-none items-center gap-1.5 rounded-full pr-2 [&::-webkit-details-marker]:hidden"
                        >
                            <ChevronIcon :direction="isErrorDetailOpen ? 'down' : 'right'" />
                            {{ i18n.preview.errorDetails }}
                        </summary>
                        <p class="whitespace-break-spaces">{{ detectErrorDetail }}</p>
                    </details>
                </div>

                <div
                    v-if="noteShiftWarning || (!isDetecting && modelConfidenceWarning)"
                    class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-fg/15 bg-modal px-3 py-1.5 text-xs text-fg/80"
                    data-timing-warning
                >
                    <span v-if="noteShiftWarning" class="flex items-center gap-1.5">
                        <SeverityIcon severity="warning" class="size-3.5 shrink-0" />
                        <span>{{ noteShiftWarning }}</span>
                    </span>
                    <span
                        v-if="!isDetecting && modelConfidenceWarning"
                        class="flex items-center gap-1.5"
                    >
                        <SeverityIcon severity="warning" class="size-3.5 shrink-0" />
                        <span>{{ modelConfidenceWarning }}</span>
                    </span>
                </div>

                <!-- Two-column (`two` / `land`) vs Stacked (`one` / `short`) Workspace Body -->
                <div
                    class="relative flex min-h-0 flex-1 overflow-hidden"
                    :class="form === 'two' || form === 'land' ? 'flex-row' : 'flex-col'"
                >
                    <!-- Timeline + Transport column -->
                    <div class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                        <TimingTransportBar
                            v-if="form === 'two' || form === 'land'"
                            :form
                            :is-playing="isPlaying"
                            :clicks-enabled="clicksEnabled"
                            :loop-enabled="loopEnabled"
                            :can-loop="canLoop"
                            :speed="speed"
                            :snap-enabled="snapEnabled"
                            :playhead-s="playheadS"
                            :playhead-beat="playheadBeat"
                            :duration-s="durationS"
                            :can-split="canSplit"
                            :disabled="isDetecting"
                            @toggle-play="togglePlay"
                            @toggle-clicks="toggleClicks"
                            @toggle-loop="toggleLoop"
                            @cycle-speed="cycleSpeed"
                            @set-speed="setSpeed"
                            @toggle-snap="snapEnabled = !snapEnabled"
                            @split="onSplit"
                            @tap="onTap"
                            @zoom-in="timelineRef?.zoomBy(1.35)"
                            @zoom-out="timelineRef?.zoomBy(1 / 1.35)"
                        />

                        <TimingTimelineCanvas
                            ref="timelineRef"
                            :buffer="bgmBuffer"
                            :draft="draft"
                            :playhead-s="playheadS"
                            :is-playing="isPlaying"
                            :selection="selection"
                            :loop-range="activeLoopRange"
                            :snap-enabled="snapEnabled"
                            :candidates="visibleCandidates"
                            :weak-regions="weakRegions"
                            :note-beats="noteBeats"
                            :disabled="isDetecting"
                            :before-interact="commitBeforeCanvasInteract"
                            @seek="onSeek"
                            @select="onCanvasSelect"
                            @preview-draft="onPreviewDraft"
                            @commit-drag="onCommitDrag"
                            @cancel-drag="onCancelDrag"
                            @accept-candidate="onAcceptCandidate"
                        />

                        <!-- Overlay sections sheet for `one` / `short` -->
                        <TimingSectionsSheet
                            v-if="(form === 'one' || form === 'short') && sectionsOpen"
                            mode="overlay"
                            :draft="draft"
                            :selected-anchor-id="selectedAnchorId"
                            :candidates="visibleCandidates"
                            :can-delete-at="(idx) => canDeleteFlag(draft, idx)"
                            :disabled="isDetecting"
                            @select-flag="onSelectFlagFromSheet"
                            @delete-flag="onDeleteFlag"
                            @accept-candidate="onAcceptCandidate"
                            @close="sectionsOpen = false"
                        />

                        <TimingTransportBar
                            v-if="form === 'one' || form === 'short'"
                            :form
                            :is-playing="isPlaying"
                            :clicks-enabled="clicksEnabled"
                            :loop-enabled="loopEnabled"
                            :can-loop="canLoop"
                            :speed="speed"
                            :snap-enabled="snapEnabled"
                            :playhead-s="playheadS"
                            :playhead-beat="playheadBeat"
                            :duration-s="durationS"
                            :can-split="canSplit"
                            :disabled="isDetecting"
                            @toggle-play="togglePlay"
                            @toggle-clicks="toggleClicks"
                            @toggle-loop="toggleLoop"
                            @cycle-speed="cycleSpeed"
                            @set-speed="setSpeed"
                            @toggle-snap="snapEnabled = !snapEnabled"
                            @split="onSplit"
                            @tap="onTap"
                            @zoom-in="timelineRef?.zoomBy(1.35)"
                            @zoom-out="timelineRef?.zoomBy(1 / 1.35)"
                        />
                    </div>

                    <!-- Desktop `two` ResizeHandle -->
                    <div v-if="form === 'two'" class="relative z-10 w-px flex-none bg-fg/15">
                        <ResizeHandle
                            axis="x"
                            :label="i18n.commands.timing.sections"
                            :value="sideWidthPx"
                            :min="224"
                            :max="384"
                            @start="onSideResizeStart"
                            @move="onSideResizeMove"
                            @end="onSideResizeEnd"
                            @cancel="onSideResizeCancel"
                            @step="sideWidthPx = Math.max(224, Math.min(384, sideWidthPx - $event))"
                            @set="sideWidthPx = Math.max(224, Math.min(384, $event))"
                            @reset="sideWidthPx = 272"
                        />
                    </div>

                    <!-- Side Inspector Column (`two` & `land`) -->
                    <aside
                        v-if="form === 'two' || form === 'land'"
                        class="flex min-h-0 flex-none flex-col overflow-hidden bg-modal"
                        :class="form === 'land' ? 'w-[min(15rem,42%)] border-l border-fg/15' : ''"
                        :style="form === 'two' ? { width: `${sideWidthPx}px` } : undefined"
                        data-timing-side
                    >
                        <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
                            <TimingInspector
                                ref="inspectorRef"
                                mode="side"
                                :draft="draft"
                                :selected-index="selectedIndex"
                                :can-delete="canDeleteSelected"
                                :can-split="canSplit"
                                :has-cached-model="!!cachedModel"
                                :section-half-eligibility="sectionHalfEligibility"
                                :section-double-eligibility="sectionDoubleEligibility"
                                :whole-half-eligibility="wholeHalfEligibility"
                                :whole-double-eligibility="wholeDoubleEligibility"
                                :fit-summary="fitSummary"
                                :tap-estimate="tapEstimate"
                                :disabled="isDetecting"
                                @select-index="onSelectIndex"
                                @commit-offset-ms="onCommitOffsetMs"
                                @commit-bpm="onCommitBpm"
                                @commit-meter="onCommitMeter"
                                @nudge-step="onNudgeStep"
                                @nudge-commit="onNudgeCommit"
                                @nudge-cancel="onNudgeCancel"
                                @split="onSplit"
                                @delete-flag="onDeleteFlag()"
                                @tap="onTap"
                                @snap-to-onset="onSnapToOnset"
                                @scale-section="onScaleSection"
                                @scale-whole-song="onScaleWholeSong"
                                @shift-phase="onShiftPhase"
                                @fit-section="onFitSection"
                                @jump-to-time="timelineRef?.jumpToTime($event)"
                                @update:has-uncommitted="hasUncommittedInput = $event"
                                @update:overflow-open="isOverflowOpen = $event"
                            />
                            <TimingSectionsSheet
                                mode="inline"
                                :draft="draft"
                                :selected-anchor-id="selectedAnchorId"
                                :candidates="visibleCandidates"
                                :can-delete-at="(idx) => canDeleteFlag(draft, idx)"
                                :disabled="isDetecting"
                                @select-flag="onSelectFlagFromSheet"
                                @delete-flag="onDeleteFlag"
                                @accept-candidate="onAcceptCandidate"
                            />
                        </div>
                    </aside>

                    <!-- Fixed 3-Row Bottom Dock (`one` & `short`) -->
                    <TimingInspector
                        v-else
                        ref="inspectorRef"
                        mode="dock"
                        :draft="draft"
                        :selected-index="selectedIndex"
                        :can-delete="canDeleteSelected"
                        :can-split="canSplit"
                        :has-cached-model="!!cachedModel"
                        :section-half-eligibility="sectionHalfEligibility"
                        :section-double-eligibility="sectionDoubleEligibility"
                        :whole-half-eligibility="wholeHalfEligibility"
                        :whole-double-eligibility="wholeDoubleEligibility"
                        :fit-summary="fitSummary"
                        :tap-estimate="tapEstimate"
                        :sections-open="sectionsOpen"
                        :disabled="isDetecting"
                        @select-index="onSelectIndex"
                        @commit-offset-ms="onCommitOffsetMs"
                        @commit-bpm="onCommitBpm"
                        @commit-meter="onCommitMeter"
                        @nudge-step="onNudgeStep"
                        @nudge-commit="onNudgeCommit"
                        @nudge-cancel="onNudgeCancel"
                        @split="onSplit"
                        @delete-flag="onDeleteFlag()"
                        @tap="onTap"
                        @snap-to-onset="onSnapToOnset"
                        @scale-section="onScaleSection"
                        @scale-whole-song="onScaleWholeSong"
                        @shift-phase="onShiftPhase"
                        @fit-section="onFitSection"
                        @jump-to-time="timelineRef?.jumpToTime($event)"
                        @toggle-sections="sectionsOpen = !sectionsOpen"
                        @update:has-uncommitted="hasUncommittedInput = $event"
                        @update:overflow-open="isOverflowOpen = $event"
                    />
                </div>
            </template>
        </div>
    </BaseModal>
</template>
