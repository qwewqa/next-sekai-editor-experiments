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
import { maxMeter } from '../../chart/limits'
import PopupPanel from '../../components/PopupPanel.vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { liveState } from '../../history'
import { i18n } from '../../i18n'
import { pluralForm } from '../../i18n/plural'
import BaseModal from '../../modals/BaseModal.vue'
import { showChoice } from '../../modals/choice'
import { startBpmPreviewPlayer } from '../../player'
import { settings } from '../../settings'
import { defaultTempoDetectAdjustments, mapReaderResultToChart } from '../../tempoDetect/reader'
import {
    TempoDetectError,
    type InferenceProgress,
    type MappedTempoChart,
    type TempoDetectClient,
} from '../../tempoDetect/types'
import { focusAfterRemoval } from '../../utils/focusFallback'
import { formatBpm } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { formatCount } from '../../utils/size'
import { chooseAudio } from '../commands/bgm/chooseAudio'
import { bgmStatus, knownRefusal, waitForCurrentBgm } from '../media/heldBgm'
import { isInWorkspaceDock } from '../workspace'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import ManagerMenu from '../workspace/manager/ManagerMenu.vue'
import ResizeHandle from '../workspace/ResizeHandle.vue'
import WaitBar from '../workspace/WaitBar.vue'
import {
    addSection,
    alignBar,
    buildCachedTimingModel,
    buildTimingSuggestions,
    canAutoReplaceDraftOnDetect,
    collectChartNoteBeats,
    computeLoopRangeForAnchor,
    computeNoteShiftSummary,
    createTapTempoSession,
    createTimingDraftHistory,
    deleteSection,
    draftAudioSToBeat,
    exportTimingDraftToChart,
    findSectionIndexAtAudioS,
    findNearestSoundS,
    formatSectionTimeS,
    generateDraftPreviewBeats,
    getAnchorTimesS,
    getCachedTimingModel,
    getSectionEndTimeS,
    hasNonBpmEntitiesAfterBeat,
    importChartToTimingDraft,
    importMappedChartToTimingDraft,
    isSectionInWeakRegion,
    isTimingDraftEqual,
    MAX_TIMING_BPM,
    MIN_LOOP_DURATION_S,
    nudgeSectionByMs,
    previewFitSectionWithModel,
    scaleSection,
    scaleSong,
    setBeat,
    setBpm,
    setCachedTimingModel,
    setMeter,
    setTime,
    SNAP_MAX_RADIUS_S,
    snapForBeatEdit,
    snapForTimeEdit,
    startBar,
    useTimingSuggestion,
    validateTimingDraft,
    type TapTempoEstimate,
    type TimingDraftHistory,
} from './core'
import TimingInspector from './TimingInspector.vue'
import TimingSectionsSheet from './TimingSectionsSheet.vue'
import TimingStatusLine from './TimingStatusLine.vue'
import TimingTimelineCanvas from './TimingTimelineCanvas.vue'
import TimingTransportBar from './TimingTransportBar.vue'
import { resolveSelectedBarline, type TimelineHitResult } from './canvas'
import type {
    CachedTimingModel,
    FitPreview,
    NoteShiftSummary,
    SnapConfig,
    SnapDivision,
    SnapKind,
    TimingDraft,
    TimingEditFailureReason,
    TimingEditResult,
    TimingLayoutForm,
    TimingLoopRange,
    TimingPlaybackSpeed,
    TimingSelection,
    TimingStatusState,
    TimingSuggestion,
} from './types'

type TimingMenuItem = {
    key: string
    label: string
    disabled?: boolean
    checked?: boolean
    destructive?: boolean
    separated?: boolean
    group?: string
    description?: string
}

type CanvasContextMenuRequest = {
    readonly clientX: number
    readonly clientY: number
    readonly target: TimelineHitResult
    readonly rawTimeS: number
    readonly snappedTimeS: number
    readonly snappedBeat: number
    readonly snapKind: SnapKind
    readonly timeSnappedTimeS: number
    readonly timeSnapKind: SnapKind
}

const emit = defineEmits<{
    close: [mapped?: MappedTempoChart]
}>()

const ids = useId()
const errorId = `${ids}-field-error`
const root = useTemplateRef<HTMLDivElement>('root')
const timelineRef = useTemplateRef<{
    zoomBy(factor: number): void
    zoomToRange(startS: number, endS: number): void
    showWholeSong(): void
    jumpToTime(timeS: number): void
    cancelActiveDrag(): boolean
    getPxPerSecond(): number
    isDragging: boolean
}>('timelineRef')
const inspectorRef = useTemplateRef<{
    commitPendingField(): boolean
    revertPendingField(): boolean
    settleStep(mode: 'commit' | 'cancel'): boolean
    hasUncommittedText(): boolean
}>('inspectorRef')
const transportRef = useTemplateRef<{ closePopups(restoreFocus?: boolean): boolean }>(
    'transportRef',
)
const statusRef = useTemplateRef<{ closePopups(restoreFocus?: boolean): boolean }>('statusRef')
const moreTrigger = useTemplateRef<HTMLButtonElement>('moreTrigger')
const sectionsTrigger = useTemplateRef<HTMLButtonElement>('sectionsTrigger')
const contextAnchor = useTemplateRef<HTMLDivElement>('contextAnchor')

// --- Live BGM & Chart Notes ---
const liveBgm = computed(() => liveState.value.bgm)
const bgmBuffer = computed(() => liveBgm.value.buffer)
const bgmDecodePending = ref(false)
let bgmDecodeCheckSeq = 0
watch(
    () => [liveBgm.value.meta?.hash, liveBgm.value.meta?.size, !!liveBgm.value.buffer] as const,
    ([hash, size, hasBuffer]) => {
        const seq = ++bgmDecodeCheckSeq
        if (hasBuffer || !hash || knownRefusal()) {
            bgmDecodePending.value = false
            return
        }
        bgmDecodePending.value = true
        void (async () => {
            const status = await bgmStatus(hash, size)
            if (seq !== bgmDecodeCheckSeq) return
            if (status !== 'held' || knownRefusal()) {
                bgmDecodePending.value = false
                return
            }
            const settled = await waitForCurrentBgm(30_000)
            if (seq !== bgmDecodeCheckSeq) return
            if (settled && !liveBgm.value.buffer) {
                bgmDecodePending.value = false
            }
        })()
    },
    { immediate: true },
)
const isDecodingBgm = computed(
    () => !!liveBgm.value.meta && !liveBgm.value.buffer && bgmDecodePending.value,
)
const durationS = computed(() => bgmBuffer.value?.duration ?? 0)
const noteBeats = computed(() => collectChartNoteBeats(liveState.value))
const hasNotes = computed(() => noteBeats.value.length > 0)

// --- Draft, undo and selection
const initialDraft = shallowRef<TimingDraft>(importChartToTimingDraft(liveState.value))
const history: TimingDraftHistory = createTimingDraftHistory(initialDraft.value)
const draft = shallowRef<TimingDraft>(history.current().draft)
const canUndo = ref(false)
const canRedo = ref(false)
const selection = shallowRef<TimingSelection>({
    kind: 'flag',
    anchorId: draft.value.anchors[0]?.id ?? 'anchor-0',
})
const lockLater = ref(false)
const snap = shallowRef<SnapConfig>({ enabled: true, division: 1 })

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
const draftErrorMessage = computed<string | null>(() => {
    const err = draftError.value
    if (!err) return null
    const t = i18n.value.commands.timing
    switch (err) {
        case 'invalidOffset':
            return t.invalidOffset
        case 'invalidBeat':
        case 'nonMonotonicBeat':
            return t.invalidBeat
        case 'invalidBpm':
        case 'missingInitialBpm':
            return interpolateRaw(t.invalidBpm, MAX_TIMING_BPM)
        case 'invalidMeter':
            return interpolateRaw(t.invalidMeter, maxMeter)
        default:
            return interpolateRaw(t.invalidBpm, MAX_TIMING_BPM)
    }
})

// Throttled note-shift computation (<= 100 ms during drags; immediate on commit or fit preview).
const activeNoteShiftDraft = () => fitPreview.value?.previewDraft ?? draft.value
const noteShift = shallowRef<NoteShiftSummary>(
    computeNoteShiftSummary(liveState.value, draft.value),
)
let noteShiftTimer: ReturnType<typeof setTimeout> | undefined
const updateNoteShiftNow = () => {
    clearTimeout(noteShiftTimer)
    noteShiftTimer = undefined
    noteShift.value = computeNoteShiftSummary(liveState.value, activeNoteShiftDraft())
}
const scheduleNoteShift = () => {
    if (noteShiftTimer) return
    noteShiftTimer = setTimeout(() => {
        noteShiftTimer = undefined
        noteShift.value = computeNoteShiftSummary(liveState.value, activeNoteShiftDraft())
    }, 100)
}

const fieldErrorMessage = ref<string | null>(null)
const playbackErrorMessage = ref<string | null>(null)
const lastFeedbackMessage = ref<string | null>(null)
const liveAnnouncement = ref('')

const announceLive = (message: string) => {
    liveAnnouncement.value = ''
    void nextTick(() => {
        liveAnnouncement.value = message
    })
}

const showFeedback = (message: string) => {
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    lastFeedbackMessage.value = message
    announceLive(message)
}

const failureReasonText = (reason: TimingEditFailureReason): string => {
    const t = i18n.value.commands.timing
    switch (reason) {
        case 'previousSection':
            return t.cannotEditPrevious
        case 'nextSection':
            return t.cannotEditNext
        case 'sameBeat':
            return t.alreadyBarStart
        case 'bpmRange':
            return interpolateRaw(t.invalidBpm, MAX_TIMING_BPM)
        case 'beatRange':
            return t.invalidBeat
        case 'firstSection':
            return t.cannotEditPrevious
    }
}

const syncHistoryState = () => {
    const snapEntry = history.current()
    draft.value = snapEntry.draft
    canUndo.value = history.canUndo()
    canRedo.value = history.canRedo()
    if (selection.value.kind === 'flag') {
        selection.value = { kind: 'flag', anchorId: snapEntry.selectedId }
    } else if (
        selection.value.kind === 'barline' &&
        !resolveSelectedBarline(snapEntry.draft, selection.value)
    ) {
        selection.value = { kind: 'flag', anchorId: snapEntry.selectedId }
    }
    updateNoteShiftNow()
}

const commitDraftInternal = (
    next: TimingDraft,
    nextSelection?: TimingSelection,
    message?: string,
) => {
    lastFeedbackMessage.value = null
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    const targetId =
        nextSelection?.kind === 'flag'
            ? nextSelection.anchorId
            : (next.anchors[nextSelection?.sectionIndex ?? selectedIndex.value]?.id ??
              selectedAnchorId.value)
    history.commit(next, targetId)
    syncHistoryState()
    if (nextSelection) selection.value = nextSelection
    fitPreview.value = null
    refreshLoopAfterCommit()
    if (message) showFeedback(message)
}

const commitDraft = (next: TimingDraft, nextSelection?: TimingSelection, message?: string) => {
    settleActivePreview('commit')
    commitDraftInternal(next, nextSelection, message)
}

const applyEditResult = (res: TimingEditResult, message?: string): boolean => {
    if (!res.ok) {
        showFeedback(failureReasonText(res.reason))
        return false
    }
    commitDraft(res.draft, { kind: 'flag', anchorId: res.selectedId }, message)
    return true
}

const applyFieldEditResult = (res: TimingEditResult): string | null => {
    if (!res.ok) return failureReasonText(res.reason)
    commitDraft(res.draft, { kind: 'flag', anchorId: res.selectedId })
    return null
}

// --- Detect, suggestions and Fit
const cachedModel = shallowRef<CachedTimingModel>()
const lastDetectedDraft = shallowRef<TimingDraft | null>(null)
const dismissedSuggestionIds = ref<ReadonlySet<string>>(new Set())
const isDetecting = ref(false)
const detectProgress = ref<InferenceProgress>({ phase: 'fetch' })
const detectErrorKind = ref<'load' | 'analyze' | undefined>()
const detectErrorDetail = ref<string>()
const fitPreview = shallowRef<FitPreview | null>(null)
const lastDetectWasForFit = ref(false)

let detectController: AbortController | undefined

watch(fitPreview, updateNoteShiftNow)

watch(
    [lockLater, selectedAnchorId],
    () => {
        fitPreview.value = null
    },
    { flush: 'sync' },
)

watch(
    bgmBuffer,
    (buffer, prevBuffer) => {
        if (prevBuffer !== undefined) settleActivePreview('cancel')
        cachedModel.value = buffer ? getCachedTimingModel(buffer) : undefined
        lastDetectedDraft.value = null
        dismissedSuggestionIds.value = new Set()
        fitPreview.value = null
        detectErrorKind.value = undefined
        detectErrorDetail.value = undefined
    },
    { immediate: true },
)

const suggestions = computed<readonly TimingSuggestion[]>(() =>
    cachedModel.value
        ? buildTimingSuggestions(
              cachedModel.value,
              draft.value,
              durationS.value,
              dismissedSuggestionIds.value,
          )
        : [],
)

const weakRegions = computed(() => cachedModel.value?.result.weak_regions ?? [])

const selectedSectionInWeakRegion = computed(() =>
    isSectionInWeakRegion(draft.value, selectedIndex.value, weakRegions.value, durationS.value),
)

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

const mapDetectedDraft = (model: CachedTimingModel): TimingDraft => {
    const mapped = mapReaderResultToChart(
        model.result,
        defaultTempoDetectAdjustments(),
        durationS.value,
    )
    return importMappedChartToTimingDraft(mapped)
}

const replaceWithDetected = (detectedDraft: TimingDraft) => {
    lastDetectedDraft.value = detectedDraft
    dismissedSuggestionIds.value = new Set()
    const firstId = detectedDraft.anchors[0]?.id ?? 'anchor-0'
    commitDraft(detectedDraft, { kind: 'flag', anchorId: firstId })
    playheadS.value = Math.max(0, detectedDraft.offset)
    timelineRef.value?.jumpToTime(playheadS.value)
}

const formatFitPreviewMessage = (fp: FitPreview): string => {
    const t = i18n.value.commands.timing
    const bpmStr = formatBpm(Number(fp.fittedBpm.toFixed(3)))
    const hasOffsetDelta = fp.sectionIndex === 0 && Math.abs(fp.startDeltaMs) >= 0.05
    const deltaStr = `${fp.startDeltaMs > 0 ? '+' : '−'}${Math.abs(fp.startDeltaMs).toFixed(1)}`
    if (fp.medianErrorMs !== null) {
        const errStr = fp.medianErrorMs.toFixed(1)
        return hasOffsetDelta
            ? interpolateRaw(t.fitPreviewOffsetStatus, bpmStr, deltaStr, errStr)
            : interpolateRaw(t.fitPreviewStatus, bpmStr, errStr)
    }
    return hasOffsetDelta ? `${bpmStr} BPM · ${deltaStr} ms` : `${bpmStr} BPM`
}

const applyModelDetectResult = (model: CachedTimingModel) => {
    settleActivePreview('commit')
    const detectedDraft = mapDetectedDraft(model)
    dismissedSuggestionIds.value = new Set()

    if (canAutoReplaceDraftOnDetect(draft.value, hasNotes.value, lastDetectedDraft.value)) {
        replaceWithDetected(detectedDraft)
        const firstBpm = detectedDraft.anchors[0]?.bpm
        if (model.result.fallback !== null) {
            announceLive(i18n.value.commands.timing.fallbackWarning)
        } else if (firstBpm !== undefined) {
            announceLive(`${formatBpm(Number(firstBpm.toFixed(3)))} BPM`)
        }
        return
    }
    lastDetectedDraft.value = detectedDraft
    if (model.result.fallback !== null) {
        announceLive(i18n.value.commands.timing.fallbackWarning)
    } else if (suggestions.value.length > 0) {
        const tpl = pluralForm(
            settings.locale,
            i18n.value.commands.timing.suggestionsReady,
            suggestions.value.length,
        )
        announceLive(interpolateRaw(tpl, formatCount(suggestions.value.length)))
    }
}

const runDetect = async (forFitOnly = false) => {
    const buffer = bgmBuffer.value
    if (!buffer || isDetecting.value) return
    if (!inspectorRef.value?.commitPendingField()) return
    settleActivePreview('commit')
    playbackErrorMessage.value = null
    lastFeedbackMessage.value = null

    // Reuse cached model immediately for the same BGM without re-running worker inference.
    if (cachedModel.value) {
        if (forFitOnly) {
            triggerFitPreview(cachedModel.value)
        } else {
            applyModelDetectResult(cachedModel.value)
        }
        return
    }

    const controller = new AbortController()
    detectController = controller
    isDetecting.value = true
    lastDetectWasForFit.value = forFitOnly
    detectProgress.value = { phase: 'fetch', fraction: 0 }
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined

    const isAborted = () => controller.signal.aborted
    let client: TempoDetectClient | undefined
    const loadState = { importedClient: false, workerResponded: false }
    try {
        const { createTempoDetectClient } = await import('../../tempoDetect/inference/client')
        loadState.importedClient = true
        if (isAborted()) return
        client = createTempoDetectClient()
        const output = await client.detect(buffer, {
            signal: controller.signal,
            includeLogits: true,
            onProgress: (next) => {
                loadState.workerResponded = true
                if (!isAborted()) detectProgress.value = next
            },
        })
        if (isAborted()) return
        const cached = buildCachedTimingModel(output)
        if (cached) {
            setCachedTimingModel(buffer, cached)
            cachedModel.value = cached
            if (forFitOnly) {
                triggerFitPreview(cached)
            } else {
                applyModelDetectResult(cached)
            }
        }
    } catch (error) {
        if (
            controller.signal.aborted ||
            (error instanceof TempoDetectError && error.code === 'aborted') ||
            (error instanceof DOMException && error.name === 'AbortError')
        )
            return
        const isLoadError =
            !loadState.importedClient ||
            !loadState.workerResponded ||
            (error instanceof TempoDetectError &&
                (error.code === 'offline' ||
                    error.code === 'fetchFailed' ||
                    error.code === 'corruptAsset'))
        const kind = isLoadError ? 'load' : 'analyze'
        detectErrorKind.value = kind
        detectErrorDetail.value = error instanceof Error ? error.message : String(error)
        announceLive(
            kind === 'load'
                ? i18n.value.commands.timing.loadFailed
                : i18n.value.commands.timing.analyzeFailed,
        )
    } finally {
        client?.dispose()
        if (detectController === controller) {
            detectController = undefined
            isDetecting.value = false
        }
    }
}

const triggerFitPreview = (model: CachedTimingModel) => {
    settleActivePreview('commit')
    const preview = previewFitSectionWithModel(
        draft.value,
        selectedIndex.value,
        model,
        durationS.value,
        lockLater.value,
    )
    if (!preview) {
        fitPreview.value = null
        showFeedback(i18n.value.commands.timing.fitNoPeaks)
        return
    }
    fitPreview.value = preview
    announceLive(formatFitPreviewMessage(preview))
}

const onFitAction = () => {
    if (!inspectorRef.value?.commitPendingField()) return
    settleActivePreview('commit')
    playbackErrorMessage.value = null
    lastFeedbackMessage.value = null
    if (cachedModel.value) {
        triggerFitPreview(cachedModel.value)
    } else {
        void runDetect(true)
    }
}

const onUseFit = () => {
    const preview = fitPreview.value
    if (!preview) return
    const targetId =
        preview.previewDraft.anchors[preview.sectionIndex]?.id ?? selectedAnchorId.value
    commitDraft(preview.previewDraft, { kind: 'flag', anchorId: targetId })
}

const onReplaceAllSuggestions = () => {
    const model = cachedModel.value
    if (!model) return
    replaceWithDetected(mapDetectedDraft(model))
}

const onUseSuggestion = (sug: TimingSuggestion) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = useTimingSuggestion(draft.value, sug)
    applyEditResult(res)
    restoreDialogFocus(() => root.value)
}

const onDismissSuggestion = (id: string) => {
    const next = new Set(dismissedSuggestionIds.value)
    next.add(id)
    dismissedSuggestionIds.value = next
    if (selection.value.kind === 'suggestion' && selection.value.suggestionId === id) {
        selection.value = { kind: 'flag', anchorId: selectedAnchorId.value }
    }
    restoreDialogFocus(() => root.value)
}

const onDismissAllSuggestions = () => {
    const next = new Set(dismissedSuggestionIds.value)
    for (const s of suggestions.value) next.add(s.id)
    dismissedSuggestionIds.value = next
}

// --- Playback
const isPlaying = ref(false)
const playheadS = ref(Math.max(0, initialDraft.value.offset))
const clicksEnabled = ref(true)
const loopEnabled = ref(false)
const followEnabled = ref(settings.playFollow)
const speed = ref<TimingPlaybackSpeed>(1)
const customLoopRange = shallowRef<TimingLoopRange | null>(null)
const bgmVolume = computed(() => settings.timingBgmVolume)
const clickVolume = computed(() => settings.timingClickVolume)

const playheadBeat = computed(() => draftAudioSToBeat(draft.value, playheadS.value))
const playheadBar = computed(() => {
    const beat = playheadBeat.value
    let bar = 1
    for (let i = 0; i < draft.value.anchors.length; i++) {
        const cur = draft.value.anchors[i]
        if (!cur) continue
        const next = draft.value.anchors[i + 1]
        const meter = cur.meter > 0 ? cur.meter : 4
        if (!next || beat < next.beat - 1e-9) {
            bar += Math.max(0, Math.floor((beat - cur.beat + 1e-9) / meter))
            break
        }
        bar += Math.max(1, Math.ceil((next.beat - cur.beat) / meter - 1e-9))
    }
    return bar
})

const previewBeats = computed(() => generateDraftPreviewBeats(draft.value, durationS.value))
const computedLoopRange = computed(() =>
    computeLoopRangeForAnchor(
        draft.value,
        findSectionIndexAtAudioS(draft.value, playheadS.value),
        durationS.value,
        playheadS.value,
    ),
)
const activeLoopRange = computed(() =>
    loopEnabled.value ? (customLoopRange.value ?? computedLoopRange.value) : null,
)
const canLoop = computed(() => computedLoopRange.value !== null || customLoopRange.value !== null)

let previewPlayer: ReturnType<typeof startBpmPreviewPlayer> | undefined
let previewFrame = 0
let isScrubbing = false

watch(previewBeats, () => {
    previewPlayer?.rescheduleClicks()
})

const stopPreview = (immediately = false) => {
    cancelAnimationFrame(previewFrame)
    previewFrame = 0
    clearArrowSeek()
    isScrubbing = false
    if (previewPlayer) {
        previewPlayer.stop(immediately)
        previewPlayer = undefined
    }
    isPlaying.value = false
}

const syncPreviewClock = () => {
    if (!previewPlayer || !isPlaying.value) return
    if (!isScrubbing && pendingArrowSeekS === undefined) {
        playheadS.value = previewPlayer.time()
    }
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const startPreviewAt = (timeS: number) => {
    const buffer = bgmBuffer.value
    if (!buffer) return
    stopPreview(true)
    playbackErrorMessage.value = null
    const loop = loopEnabled.value ? (customLoopRange.value ?? computedLoopRange.value) : null
    if (loopEnabled.value && !customLoopRange.value && loop) customLoopRange.value = loop
    const startOffset = loop && (timeS < loop.startS || timeS >= loop.endS) ? loop.startS : timeS
    playheadS.value = Math.max(0, Math.min(buffer.duration, startOffset))
    isPlaying.value = true
    previewPlayer = startBpmPreviewPlayer({
        buffer,
        startTimeS: playheadS.value,
        beats: () => previewBeats.value,
        clicksEnabled: () => clicksEnabled.value,
        bgmVolume: () => bgmVolume.value,
        clickVolume: () => clickVolume.value,
        playbackRate: speed.value,
        loopRange: loop,
        onInterrupted: () => {
            if (previewPlayer) playheadS.value = previewPlayer.time()
            stopPreview(true)
            playbackErrorMessage.value = i18n.value.commands.timing.playbackStopped
            announceLive(playbackErrorMessage.value)
        },
        onEnded: () => {
            stopPreview(true)
            playheadS.value = 0
        },
        onFailure: () => {
            stopPreview(true)
            playbackErrorMessage.value = i18n.value.player.startFailed
            announceLive(playbackErrorMessage.value)
        },
    })
    if (tapReturnTimer !== undefined) previewPlayer.setTapMuted(true)
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const togglePlay = () => {
    if (!bgmBuffer.value) return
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
    previewPlayer?.setVolumes(bgmVolume.value, clickVolume.value)
    previewPlayer?.rescheduleClicks()
}

const onUpdateVolumes = (nextBgmPct: number, nextClickPct: number) => {
    settings.timingBgmVolume = nextBgmPct
    settings.timingClickVolume = nextClickPct
    previewPlayer?.setVolumes(nextBgmPct, nextClickPct)
}

const toggleLoop = () => {
    if (!canLoop.value && !loopEnabled.value) return
    loopEnabled.value = !loopEnabled.value
    if (loopEnabled.value) {
        customLoopRange.value ??= computedLoopRange.value
        if (!customLoopRange.value) loopEnabled.value = false
    } else {
        customLoopRange.value = null
    }
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setLoopRange(activeLoopRange.value)
    }
}

const onLoopSection = (index = selectedIndex.value) => {
    const times = getAnchorTimesS(draft.value)
    const startS = Math.max(0, times[index] ?? draft.value.offset)
    const endS = Math.min(durationS.value, getSectionEndTimeS(draft.value, index, durationS.value))
    if (endS - startS < MIN_LOOP_DURATION_S) return
    customLoopRange.value = { startS, endS }
    loopEnabled.value = true
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setLoopRange(customLoopRange.value)
    }
}

const onUpdateLoopRange = (range: TimingLoopRange) => {
    customLoopRange.value = range
    loopEnabled.value = true
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setLoopRange(range)
    }
}

const onRestoreLoopRange = (range: TimingLoopRange | null) => {
    customLoopRange.value = range
    loopEnabled.value = range !== null
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setLoopRange(range)
    }
}

const setSpeed = (nextSpeed: TimingPlaybackSpeed) => {
    if (speed.value === nextSpeed) return
    speed.value = nextSpeed
    endTapSession(false)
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
    if (!loopEnabled.value || tapSession.isActive()) return
    const nextRange = customLoopRange.value ?? computedLoopRange.value
    if (!nextRange) {
        loopEnabled.value = false
        customLoopRange.value = null
    }
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setLoopRange(nextRange)
    }
}

// Silent ruler scrub (never restarts audio epochs on pointermove; single seek on release).
const onScrubStart = (timeS: number) => {
    endTapSession(false)
    isScrubbing = true
    playheadS.value = Math.max(0, Math.min(durationS.value, timeS))
    if (previewPlayer && isPlaying.value) {
        previewPlayer.setScrubbing(true)
    }
}

const onScrubMove = (timeS: number) => {
    playheadS.value = Math.max(0, Math.min(durationS.value, timeS))
}

const onScrubEnd = (timeS: number) => {
    isScrubbing = false
    const clamped = Math.max(0, Math.min(durationS.value, timeS))
    playheadS.value = clamped
    if (previewPlayer && isPlaying.value) {
        previewPlayer.seek(clamped)
    }
}

let arrowSeekTimer: ReturnType<typeof setTimeout> | undefined
let pendingArrowSeekS: number | undefined

const clearArrowSeek = () => {
    clearTimeout(arrowSeekTimer)
    arrowSeekTimer = undefined
    pendingArrowSeekS = undefined
}

const onSeek = (timeS: number, throttleDuringPlay = false) => {
    endTapSession(false)
    const clamped = Math.max(0, Math.min(durationS.value, timeS))
    playheadS.value = clamped
    if (previewPlayer && isPlaying.value) {
        if (throttleDuringPlay) {
            pendingArrowSeekS = clamped
            if (!arrowSeekTimer) {
                previewPlayer.seek(clamped)
                arrowSeekTimer = setTimeout(() => {
                    arrowSeekTimer = undefined
                    const target = pendingArrowSeekS
                    pendingArrowSeekS = undefined
                    if (target !== undefined && previewPlayer && isPlaying.value) {
                        previewPlayer.seek(target)
                    }
                }, 120)
            }
        } else {
            clearArrowSeek()
            previewPlayer.seek(clamped)
        }
    }
}

// --- Tap
// Mutes clicks on first tap, fades them back in after tapping stops, and restores BPM on Escape.
const tapSession = createTapTempoSession()
const tapEstimate = shallowRef<TapTempoEstimate | null>(null)
const tapCount = ref(0)
let tapHasCommitted = false
let tapBaseDraft: TimingDraft | null = null
let tapReturnTimer: ReturnType<typeof setTimeout> | undefined

const clearTapReturnTimer = () => {
    clearTimeout(tapReturnTimer)
    tapReturnTimer = undefined
}

const endTapSession = (restoreOriginal: boolean): boolean => {
    clearTapReturnTimer()
    const wasActive = tapSession.isActive()
    if (!wasActive) return false
    const originalBpm = tapSession.cancel()
    tapEstimate.value = null
    tapCount.value = 0
    previewPlayer?.setTapMuted(false)

    if (restoreOriginal && tapBaseDraft) {
        if (tapHasCommitted) {
            history.dropTop()
            syncHistoryState()
        } else {
            draft.value = tapBaseDraft
        }
        tapHasCommitted = false
        tapBaseDraft = null
        return true
    }

    // Drop no-op history step if final tapped BPM returned to starting BPM.
    if (tapHasCommitted && originalBpm !== null) {
        const currentEntry = history.current()
        const curBpm = currentEntry.draft.anchors[selectedIndex.value]?.bpm
        if (curBpm !== undefined && Math.abs(curBpm - originalBpm) < 1e-9) {
            history.dropTop()
            syncHistoryState()
        }
    }
    tapHasCommitted = false
    tapBaseDraft = null
    return true
}

const onTap = () => {
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return
    // First tap while playing selects the section under the playhead automatically.
    if (!tapSession.isActive() && isPlaying.value) {
        const playingSec = findSectionIndexAtAudioS(draft.value, playheadS.value)
        const target = draft.value.anchors[playingSec]
        if (target) selection.value = { kind: 'flag', anchorId: target.id }
    }
    const curSection = draft.value.anchors[selectedIndex.value]
    if (!curSection) return
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined

    const wallTimeS = performance.now() / 1000
    const unwrappedAudioS = previewPlayer && isPlaying.value ? previewPlayer.unwrappedTime() : null
    const res = tapSession.tap({
        wallTimeS,
        unwrappedAudioS,
        originalBpm: curSection.bpm,
    })

    if (res.isNewSession) {
        tapHasCommitted = false
        tapBaseDraft = draft.value
    }

    tapCount.value = res.tapCount
    tapEstimate.value = res.estimate
    previewPlayer?.setTapMuted(true)
    clearTapReturnTimer()
    tapReturnTimer = setTimeout(() => {
        tapReturnTimer = undefined
        previewPlayer?.setTapMuted(false)
    }, res.clickReturnDelayS * 1000)

    if (!res.estimate) return
    const nextRes = setBpm(
        tapBaseDraft ?? draft.value,
        selectedIndex.value,
        res.estimate.snappedBpm,
        lockLater.value,
    )
    if (!nextRes.ok) return
    if (!tapHasCommitted) {
        tapHasCommitted = history.commit(nextRes.draft, selectedAnchorId.value)
        syncHistoryState()
    } else {
        history.replaceTop(nextRes.draft, selectedAnchorId.value)
        syncHistoryState()
    }
    fitPreview.value = null
}

// --- Section edits
const onSelectIndex = (index: number, shouldJump = true) => {
    const clamped = Math.max(0, Math.min(draft.value.anchors.length - 1, index))
    if (clamped === selectedIndex.value && selection.value.kind === 'flag') return
    const target = draft.value.anchors[clamped]
    if (!target) return
    endTapSession(false)
    lastFeedbackMessage.value = null
    selection.value = { kind: 'flag', anchorId: target.id }
    if (shouldJump) {
        const times = getAnchorTimesS(draft.value)
        timelineRef.value?.jumpToTime(Math.max(0, times[clamped] ?? 0))
    }
}

const restoreDialogFocus = (opener?: () => HTMLElement | null | undefined) => {
    void focusAfterRemoval(() => opener?.() ?? root.value)
}

const onSelectSectionFromList = (anchorId: string, timeS: number) => {
    endTapSession(false)
    lastFeedbackMessage.value = null
    selection.value = { kind: 'flag', anchorId }
    if (sectionsPopupOpen.value) closeSectionsPopup(true)
    timelineRef.value?.jumpToTime(Math.max(0, timeS))
}

const onCanvasSelect = (nextSel: TimingSelection) => {
    endTapSession(false)
    lastFeedbackMessage.value = null
    selection.value = nextSel
}

const commitBeforeCanvasInteract = (): TimingDraft | null => {
    settleActivePreview('commit', { skipCanvas: true })
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return null
    return draft.value
}

const onCommitTimeS = (timeS: number): string | null =>
    applyFieldEditResult(setTime(draft.value, selectedIndex.value, timeS, lockLater.value, 'exact'))

const onCommitBeat = (beat: number): string | null =>
    applyFieldEditResult(setBeat(draft.value, selectedIndex.value, beat, lockLater.value))

const onCommitBpm = (bpm: number): string | null =>
    applyFieldEditResult(setBpm(draft.value, selectedIndex.value, bpm, lockLater.value))

const onCommitMeter = (meter: number): string | null =>
    applyFieldEditResult(setMeter(draft.value, selectedIndex.value, meter))

// Arrow-up/down live stepping inside fields (commits 1 undo step on keyup/blur; Escape reverts).
let stepBaseDraft: TimingDraft | undefined
const onPreviewStep = (res: TimingEditResult) => {
    if (!res.ok) return
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    if (!stepBaseDraft) {
        endTapSession(false)
        stopNudgeHold('commit')
        stepBaseDraft = draft.value
    }
    draft.value = res.draft
    scheduleNoteShift()
}
const onCommitStep = () => {
    const base = stepBaseDraft
    stepBaseDraft = undefined
    if (!base || draft.value === base) return
    const next = draft.value
    endTapSession(false)
    commitDraftInternal(next)
}
const onCancelStep = () => {
    const base = stepBaseDraft
    stepBaseDraft = undefined
    if (!base) return
    draft.value = base
    updateNoteShiftNow()
}

// Hold-to-repeat ms nudge buttons (preview live during hold, 1 undo snapshot on release).
let nudgeBaseDraft: TimingDraft | undefined
let repeatDelayTimer: ReturnType<typeof setTimeout> | undefined
let repeatIntervalTimer: ReturnType<typeof setInterval> | undefined
let activeNudgePointerId: number | undefined
const activeNudgeDelta = ref<number | undefined>()

const stepNudge = (deltaMs: number) => {
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    if (!nudgeBaseDraft) {
        endTapSession(false)
        nudgeBaseDraft = draft.value
    }
    const res = nudgeSectionByMs(draft.value, selectedIndex.value, deltaMs, lockLater.value)
    if (res.ok) {
        draft.value = res.draft
        scheduleNoteShift()
    } else {
        showFeedback(failureReasonText(res.reason))
    }
}

const stopNudgeHold = (outcome: 'commit' | 'cancel' | 'none'): boolean => {
    clearTimeout(repeatDelayTimer)
    clearInterval(repeatIntervalTimer)
    repeatDelayTimer = undefined
    repeatIntervalTimer = undefined
    keyboardNudgeActive = false
    const wasActive = activeNudgeDelta.value !== undefined || nudgeBaseDraft !== undefined
    activeNudgePointerId = undefined
    activeNudgeDelta.value = undefined
    if (!wasActive) return false
    const base = nudgeBaseDraft
    nudgeBaseDraft = undefined
    if (outcome === 'commit' && base && draft.value !== base) {
        const next = draft.value
        endTapSession(false)
        commitDraftInternal(next)
    } else if (outcome === 'cancel' && base) {
        draft.value = base
        updateNoteShiftNow()
    }
    return true
}

// Single owner for settling or reverting any active preview draft before external commits,
// undo/redo, Detect updates, BGM switches, or layout form changes.
const settleActivePreview = (
    mode: 'commit' | 'cancel',
    options?: { readonly skipCanvas?: boolean },
) => {
    if (!options?.skipCanvas) timelineRef.value?.cancelActiveDrag()
    if (!inspectorRef.value?.settleStep(mode)) {
        if (mode === 'commit') onCommitStep()
        else onCancelStep()
    }
    stopNudgeHold(mode)
    endTapSession(mode === 'cancel')
}

const onNudgePointerDown = (deltaMs: number, event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (!inspectorRef.value?.commitPendingField()) return
    if (event.pointerType !== 'touch' || !keyboardOpen.value) {
        root.value?.focus({ preventScroll: true })
    }
    stopNudgeHold('none')
    activeNudgePointerId = event.pointerId
    activeNudgeDelta.value = deltaMs
    try {
        ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
        // Ignore synthetic pointer capture failure.
    }
    stepNudge(deltaMs)
    repeatDelayTimer = setTimeout(() => {
        repeatIntervalTimer = setInterval(() => {
            stepNudge(deltaMs)
        }, 65)
    }, 320)
}

const onNudgePointerUp = (event: PointerEvent) => {
    if (activeNudgePointerId !== event.pointerId) return
    stopNudgeHold('commit')
}

const onNudgePointerCancel = (event: PointerEvent) => {
    if (activeNudgePointerId !== event.pointerId) return
    stopNudgeHold('cancel')
}

const onNudgeClick = (deltaMs: number, event: MouseEvent) => {
    if (event.detail !== 0) return
    if (!inspectorRef.value?.commitPendingField()) return
    stepNudge(deltaMs)
    stopNudgeHold('commit')
}

const findExactBarlineBeatAtTimeS = (targetDraft: TimingDraft, timeS: number): number | null => {
    const times = getAnchorTimesS(targetDraft)
    const secIdx = findSectionIndexAtAudioS(targetDraft, timeS)
    const sec = targetDraft.anchors[secIdx]
    if (!sec || !(sec.bpm > 0)) return null
    const meter = sec.meter > 0 ? sec.meter : 4
    const secStartS = times[secIdx] ?? targetDraft.offset
    const relBeats = ((timeS - secStartS) * sec.bpm) / 60
    const barIdx = Math.round(relBeats / meter)
    if (barIdx < 0 || Math.abs(relBeats - barIdx * meter) > 1e-5) return null
    const barBeat = sec.beat + barIdx * meter
    const next = targetDraft.anchors[secIdx + 1]
    if (next && barBeat >= next.beat - 1e-6) return null
    return barBeat
}

const onAddSectionAtPlayhead = () => {
    if (!inspectorRef.value?.commitPendingField()) return
    const selectedBarline = resolveSelectedBarline(draft.value, selection.value)
    const exactBarBeat =
        selectedBarline && Math.abs(playheadS.value - selectedBarline.timeS) <= 1e-4
            ? selectedBarline.beat
            : findExactBarlineBeatAtTimeS(draft.value, playheadS.value)
    let beat: number
    if (exactBarBeat !== null) {
        beat = exactBarBeat
    } else {
        const snapped = snapForBeatEdit({
            draft: draft.value,
            timeS: playheadS.value,
            config: snap.value,
            pxPerSecond: timelineRef.value?.getPxPerSecond() ?? 80,
            pointerType: 'mouse',
            fixedRadiusS: SNAP_MAX_RADIUS_S,
            buffer: bgmBuffer.value,
            model: cachedModel.value,
        })
        beat = snapped.beat ?? draftAudioSToBeat(draft.value, playheadS.value)
    }
    if (Math.abs(beat) <= 1e-6) {
        showFeedback(i18n.value.commands.timing.alreadyBarStart)
        return
    }
    if (!(beat > 0)) {
        showFeedback(i18n.value.commands.timing.invalidBeat)
        return
    }
    const res = addSection(draft.value, beat)
    applyEditResult(res)
}

const onAddSectionAtBeat = (beat: number) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = addSection(draft.value, beat)
    applyEditResult(res)
}

const onDeleteSection = (index = selectedIndex.value) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = deleteSection(draft.value, index, lockLater.value)
    applyEditResult(res)
    restoreDialogFocus(() => root.value)
}

const onSnapToSound = (index = selectedIndex.value) => {
    const buffer = bgmBuffer.value
    if (!buffer) return
    if (!inspectorRef.value?.commitPendingField()) return
    const times = getAnchorTimesS(draft.value)
    const curTime = times[index] ?? draft.value.offset
    const sound = findNearestSoundS({
        timeS: curTime,
        radiusS: SNAP_MAX_RADIUS_S,
        buffer,
        model: cachedModel.value,
    })
    if (!sound) {
        showFeedback(i18n.value.commands.timing.noSoundFound)
        return
    }
    const res = setTime(draft.value, index, sound.timeS, lockLater.value, 'clean')
    applyEditResult(res)
}

const onStartBarAt = (timeS: number) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const secIdx = findSectionIndexAtAudioS(draft.value, timeS)
    const sec = draft.value.anchors[secIdx]
    if (!sec) return
    const times = getAnchorTimesS(draft.value)
    const tSec = times[secIdx] ?? draft.value.offset
    const relBeats = Math.round(((timeS - tSec) * sec.bpm) / 60)
    const targetBeat = Math.max(0, sec.beat + relBeats)
    const res = startBar(draft.value, targetBeat, hasNotes.value)
    applyEditResult(res)
}

const onAlignBarAt = (timeS: number) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const secIdx = findSectionIndexAtAudioS(draft.value, timeS)
    const res = alignBar(draft.value, secIdx, timeS, lockLater.value)
    applyEditResult(res)
}

const onSetOffsetAt = (timeS: number) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = setTime(draft.value, 0, timeS, lockLater.value, 'exact')
    applyEditResult(res)
}

const onScaleSection = (factor: 0.5 | 2, index = selectedIndex.value) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = scaleSection(draft.value, index, factor)
    applyEditResult(res)
}

const onScaleWholeSong = (factor: 0.5 | 2) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = scaleSong(draft.value, factor)
    applyEditResult(res)
}

const onZoomToSection = (index = selectedIndex.value) => {
    const times = getAnchorTimesS(draft.value)
    const startS = Math.max(0, times[index] ?? draft.value.offset)
    const endS = Math.min(durationS.value, getSectionEndTimeS(draft.value, index, durationS.value))
    timelineRef.value?.zoomToRange(startS, Math.max(startS + 1, endS))
}

// --- Drag callbacks from Timeline Canvas ---
const onPreviewDraft = (next: TimingDraft, nextSel?: TimingSelection) => {
    draft.value = next
    if (nextSel) selection.value = nextSel
    scheduleNoteShift()
}

const onCommitDrag = (next: TimingDraft, nextSel?: TimingSelection) => {
    commitDraft(next, nextSel)
}

const onCancelDrag = (baseDraft: TimingDraft, baseSel: TimingSelection) => {
    draft.value = baseDraft
    selection.value = baseSel
    updateNoteShiftNow()
}

// --- Draft Undo / Redo ---
const onUndo = () => {
    settleActivePreview('commit')
    if (!inspectorRef.value?.commitPendingField()) return
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    lastFeedbackMessage.value = null
    const snapEntry = history.undo()
    if (!snapEntry) return
    fitPreview.value = null
    syncHistoryState()
    refreshLoopAfterCommit()
}

const onRedo = () => {
    settleActivePreview('commit')
    if (!inspectorRef.value?.commitPendingField()) return
    detectErrorKind.value = undefined
    detectErrorDetail.value = undefined
    lastFeedbackMessage.value = null
    const snapEntry = history.redo()
    if (!snapEntry) return
    fitPreview.value = null
    syncHistoryState()
    refreshLoopAfterCommit()
}

// --- Popups and menus
const moreOpen = ref(false)
const sectionsPopupOpen = ref(false)
const transportPopupOpen = ref(false)
const statusPopupOpen = ref(false)
const contextMenuReq = shallowRef<CanvasContextMenuRequest | null>(null)
let moreOpener: HTMLElement | null = null
let sectionsOpener: HTMLElement | null = null
const contextGuideTimeS = computed(() => {
    const req = contextMenuReq.value
    if (!req) return null
    if (req.target.kind === 'barline') return req.snappedTimeS
    return req.timeSnapKind === 'sound' || req.timeSnapKind === 'detectedBeat'
        ? req.timeSnappedTimeS
        : req.snappedTimeS
})

const anyPopupOpen = computed(
    () =>
        moreOpen.value ||
        sectionsPopupOpen.value ||
        transportPopupOpen.value ||
        statusPopupOpen.value ||
        contextMenuReq.value !== null,
)

const closeMoreMenu = (restoreFocus: boolean, forceRoot = false): boolean => {
    if (!moreOpen.value) return false
    const opener = moreOpener
    moreOpener = null
    moreOpen.value = false
    const target = forceRoot ? root.value : (opener ?? root.value)
    if (restoreFocus) target?.focus({ preventScroll: true })
    else restoreDialogFocus(() => target)
    return true
}

const closeSectionsPopup = (restoreFocus: boolean, forceRoot = false): boolean => {
    if (!sectionsPopupOpen.value) return false
    const opener = sectionsOpener
    sectionsOpener = null
    sectionsPopupOpen.value = false
    const target = forceRoot ? root.value : (opener ?? root.value)
    if (restoreFocus) target?.focus({ preventScroll: true })
    else restoreDialogFocus(() => target)
    return true
}

const closeOtherPopups = (except?: 'more' | 'sections' | 'context' | 'transport' | 'status') => {
    if (except !== 'more') {
        moreOpen.value = false
        moreOpener = null
    }
    if (except !== 'sections') {
        sectionsPopupOpen.value = false
        sectionsOpener = null
    }
    if (except !== 'context') contextMenuReq.value = null
    if (except !== 'transport') transportRef.value?.closePopups(false)
    if (except !== 'status') statusRef.value?.closePopups(false)
}

const toggleMoreMenu = (event: MouseEvent) => {
    if (moreOpen.value) {
        closeMoreMenu(true, event.detail !== 0)
        return
    }
    moreOpener = document.activeElement === moreTrigger.value ? moreTrigger.value : root.value
    closeOtherPopups('more')
    moreOpen.value = true
}

const toggleSectionsPopup = (event: MouseEvent) => {
    if (sectionsPopupOpen.value) {
        closeSectionsPopup(true, event.detail !== 0)
        return
    }
    sectionsOpener =
        document.activeElement === sectionsTrigger.value ? sectionsTrigger.value : root.value
    closeOtherPopups('sections')
    sectionsPopupOpen.value = true
}

const onTransportPopupOpen = (open: boolean) => {
    if (open) closeOtherPopups('transport')
    transportPopupOpen.value = open
}

const onStatusPopupOpen = (open: boolean) => {
    if (open) closeOtherPopups('status')
    statusPopupOpen.value = open
}

const closeAllPopups = (): boolean => {
    if (closeMoreMenu(true)) return true
    if (closeSectionsPopup(true)) return true
    if (contextMenuReq.value) {
        contextMenuReq.value = null
        root.value?.focus({ preventScroll: true })
        return true
    }
    if (transportRef.value?.closePopups(true)) return true
    if (statusRef.value?.closePopups(true)) return true
    return false
}

const sectionScaleCheck = (factor: 0.5 | 2, index = selectedIndex.value) =>
    scaleSection(draft.value, index, factor).ok
const wholeScaleCheck = (factor: 0.5 | 2) => scaleSong(draft.value, factor).ok

const sectionHasFollowingNotes = (index = selectedIndex.value) => {
    const beat = draft.value.anchors[index]?.beat ?? 0
    return hasNonBpmEntitiesAfterBeat(liveState.value, beat)
}

type SectionMenuAction = 'snap' | 'half' | 'double' | 'fit' | 'loop' | 'delete'

const sectionMenuKey = (action: SectionMenuAction, index: number) => `sec:${action}:${index}`

const dispatchSectionMenuKey = (key: string): boolean => {
    if (!key.startsWith('sec:')) return false
    const [, action, rawIndex] = key.split(':')
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || index < 0) return false
    switch (action as SectionMenuAction) {
        case 'snap':
            onSnapToSound(index)
            return true
        case 'half':
            onScaleSection(0.5, index)
            return true
        case 'double':
            onScaleSection(2, index)
            return true
        case 'fit':
            onSelectIndex(index, false)
            onFitAction()
            return true
        case 'loop':
            onLoopSection(index)
            return true
        case 'delete':
            onDeleteSection(index)
            return true
        default:
            return false
    }
}

const buildSectionMenuItems = (index: number): TimingMenuItem[] => {
    const t = i18n.value.commands.timing
    const group = interpolateRaw(t.sectionHeading, String(index + 1))
    const notesFollow = sectionHasFollowingNotes(index)
    const halfOk = sectionScaleCheck(0.5, index)
    const doubleOk = sectionScaleCheck(2, index)
    return [
        { key: sectionMenuKey('snap', index), group, label: t.snapToSound },
        {
            key: sectionMenuKey('half', index),
            group,
            label: t.sectionHalf,
            disabled: !halfOk,
            description: !halfOk ? t.scaleLimitHint : notesFollow ? t.scaleNotesHint : undefined,
        },
        {
            key: sectionMenuKey('double', index),
            group,
            label: t.sectionDouble,
            disabled: !doubleOk,
            description: !doubleOk ? t.scaleLimitHint : notesFollow ? t.scaleNotesHint : undefined,
        },
        {
            key: sectionMenuKey('fit', index),
            group,
            label: t.fitAction,
            disabled: isDetecting.value,
        },
        { key: sectionMenuKey('loop', index), group, label: t.loopSection },
        {
            key: sectionMenuKey('delete', index),
            group,
            label: t.deleteSection,
            destructive: true,
            disabled: index <= 0,
        },
    ]
}

const moreMenuItems = computed((): TimingMenuItem[] => {
    const t = i18n.value.commands.timing
    const wholeHalfOk = wholeScaleCheck(0.5)
    const wholeDoubleOk = wholeScaleCheck(2)
    const notesInChart = hasNotes.value
    return [
        ...buildSectionMenuItems(selectedIndex.value),
        { key: 'playhead-add', group: t.atPlayhead, label: t.addSection },
        { key: 'playhead-start-bar', group: t.atPlayhead, label: t.startBar },
        { key: 'playhead-align-bar', group: t.atPlayhead, label: t.alignBar },
        {
            key: 'whole-half',
            group: t.wholeSong,
            label: t.sectionHalf,
            disabled: !wholeHalfOk,
            description: !wholeHalfOk
                ? t.scaleLimitHint
                : notesInChart
                  ? t.scaleNotesHint
                  : undefined,
        },
        {
            key: 'whole-double',
            group: t.wholeSong,
            label: t.sectionDouble,
            disabled: !wholeDoubleOk,
            description: !wholeDoubleOk
                ? t.scaleLimitHint
                : notesInChart
                  ? t.scaleNotesHint
                  : undefined,
        },
        {
            key: 'whole-replace-all',
            group: t.wholeSong,
            label: t.replaceAll,
            disabled: suggestions.value.length === 0,
        },
        {
            key: 'whole-dismiss',
            group: t.wholeSong,
            label: t.dismissSuggestions,
            disabled: suggestions.value.length === 0,
        },
        {
            key: 'view-follow',
            group: t.view,
            label: i18n.value.settings.play.follow,
            checked: followEnabled.value,
        },
        { key: 'view-zoom-section', group: t.view, label: t.zoomToSection },
        { key: 'view-whole-song', group: t.view, label: t.showWholeSong },
    ]
})

const onMoreMenuSelect = (key: string, keyboard: boolean) => {
    const opener = moreOpener
    moreOpener = null
    moreOpen.value = false
    if (dispatchSectionMenuKey(key)) {
        // Handled by section dispatcher.
    } else if (key === 'playhead-add') onAddSectionAtPlayhead()
    else if (key === 'playhead-start-bar') onStartBarAt(playheadS.value)
    else if (key === 'playhead-align-bar') {
        const snapped = snapForTimeEdit({
            timeS: playheadS.value,
            config: snap.value,
            pxPerSecond: timelineRef.value?.getPxPerSecond() ?? 80,
            pointerType: 'mouse',
            fixedRadiusS: SNAP_MAX_RADIUS_S,
            buffer: bgmBuffer.value,
            model: cachedModel.value,
        })
        onAlignBarAt(snapped.timeS)
    } else if (key === 'whole-half') onScaleWholeSong(0.5)
    else if (key === 'whole-double') onScaleWholeSong(2)
    else if (key === 'whole-replace-all') onReplaceAllSuggestions()
    else if (key === 'whole-dismiss') onDismissAllSuggestions()
    else if (key === 'view-follow') followEnabled.value = !followEnabled.value
    else if (key === 'view-zoom-section') onZoomToSection()
    else if (key === 'view-whole-song') timelineRef.value?.showWholeSong()

    const target = keyboard ? (opener ?? moreTrigger.value ?? root.value) : root.value
    target?.focus({ preventScroll: true })
}

const contextMenuItems = computed((): TimingMenuItem[] => {
    const req = contextMenuReq.value
    if (!req) return []
    const t = i18n.value.commands.timing
    const hasSound = req.timeSnapKind === 'sound' || req.timeSnapKind === 'detectedBeat'
    const displayTime = hasSound ? req.timeSnappedTimeS : req.snappedTimeS
    const timeHeading = hasSound
        ? `${formatSectionTimeS(displayTime)} · ${t.soundBadge}`
        : formatSectionTimeS(displayTime)

    if (req.target.kind === 'flag') {
        return buildSectionMenuItems(req.target.index)
    }
    if (req.target.kind === 'barline') {
        const barHeading = formatSectionTimeS(req.snappedTimeS)
        return [
            { key: 'ctx-add', group: barHeading, label: t.addSection },
            {
                key: 'ctx-start-bar',
                group: barHeading,
                label: t.startBar,
                disabled: true,
                description: t.alreadyBarStart,
            },
            {
                key: 'ctx-align-bar',
                group: barHeading,
                label: t.alignBar,
                disabled: !hasSound,
                description: hasSound ? undefined : t.noSoundFound,
            },
            { key: 'ctx-set-offset', group: barHeading, label: t.setOffset },
            { key: 'ctx-play', group: barHeading, label: t.play, separated: true },
        ]
    }
    if (req.target.kind === 'suggestion') {
        return [
            { key: 'ctx-sug-use', group: timeHeading, label: t.useSuggestion },
            { key: 'ctx-sug-dismiss', group: timeHeading, label: t.dismissSuggestion },
            { key: 'ctx-play', group: timeHeading, label: t.play, separated: true },
        ]
    }
    return [
        { key: 'ctx-add', group: timeHeading, label: t.addSection },
        { key: 'ctx-start-bar', group: timeHeading, label: t.startBar },
        { key: 'ctx-align-bar', group: timeHeading, label: t.alignBar },
        { key: 'ctx-set-offset', group: timeHeading, label: t.setOffset },
        { key: 'ctx-play', group: timeHeading, label: t.play, separated: true },
    ]
})

const onOpenCanvasContextMenu = (req: CanvasContextMenuRequest) => {
    closeOtherPopups('context')
    contextMenuReq.value = req
}

const onContextMenuSelect = (key: string) => {
    const req = contextMenuReq.value
    contextMenuReq.value = null
    if (!req) return

    if (dispatchSectionMenuKey(key)) {
        // Handled by section dispatcher.
    } else if (key === 'ctx-sug-use' && req.target.kind === 'suggestion') {
        const sugId = req.target.suggestionId
        const sug = suggestions.value.find((s) => s.id === sugId)
        if (sug) onUseSuggestion(sug)
    } else if (key === 'ctx-sug-dismiss' && req.target.kind === 'suggestion') {
        onDismissSuggestion(req.target.suggestionId)
    } else if (key === 'ctx-add') {
        onAddSectionAtBeat(req.snappedBeat)
    } else if (key === 'ctx-start-bar') {
        onStartBarAt(req.snappedTimeS)
    } else if (key === 'ctx-align-bar') {
        onAlignBarAt(req.timeSnappedTimeS)
    } else if (key === 'ctx-set-offset') {
        onSetOffsetAt(req.target.kind === 'barline' ? req.snappedTimeS : req.timeSnappedTimeS)
    } else if (key === 'ctx-play') {
        startPreviewAt(req.snappedTimeS)
    }
    root.value?.focus({ preventScroll: true })
}

// --- Status line
const noteShiftWarning = computed(() => {
    const summary = noteShift.value
    if (summary.affectedCount <= 0) return null
    const chosen = pluralForm(
        settings.locale,
        i18n.value.commands.timing.noteShiftWarning,
        summary.affectedCount,
    )
    return interpolateRaw(
        chosen,
        formatCount(summary.affectedCount),
        formatCount(Math.round(summary.maxShiftMs)),
    )
})

const rightStatus = computed<TimingStatusState | null>(() => {
    if (fieldErrorMessage.value) {
        return { kind: 'fieldError', message: fieldErrorMessage.value }
    }
    if (draftErrorMessage.value) {
        return { kind: 'fieldError', message: draftErrorMessage.value }
    }
    if (noteShiftWarning.value) {
        return { kind: 'noteShift', message: noteShiftWarning.value, severity: 'warning' }
    }
    return null
})

const leftStatus = computed<TimingStatusState | null>(() => {
    const t = i18n.value.commands.timing
    if (isDetecting.value) {
        return {
            kind: 'analyzing',
            message: detectStatusText.value,
            actionLabel: i18n.value.modals.confirm.cancel,
            progressPercent: detectProgressPercent.value,
        }
    }
    if (detectErrorKind.value) {
        return {
            kind: 'analysisError',
            message: detectErrorKind.value === 'load' ? t.loadFailed : t.analyzeFailed,
            actionLabel: t.tryAgain,
            severity: 'error',
        }
    }
    if (playbackErrorMessage.value) {
        return { kind: 'playbackError', message: playbackErrorMessage.value, severity: 'warning' }
    }
    if (tapCount.value > 0) {
        const msg =
            tapEstimate.value && tapCount.value >= 2
                ? interpolateRaw(
                      t.tapStatus,
                      formatCount(tapCount.value),
                      formatBpm(tapEstimate.value.snappedBpm),
                  )
                : t.tapStart
        return { kind: 'tapping', message: msg }
    }
    if (fitPreview.value) {
        return {
            kind: 'fitPreview',
            message: formatFitPreviewMessage(fitPreview.value),
            actionLabel: t.useFit,
        }
    }
    if (lastFeedbackMessage.value) {
        return { kind: 'hint', message: lastFeedbackMessage.value }
    }
    if (cachedModel.value && cachedModel.value.result.fallback !== null) {
        return { kind: 'weakRegion', message: t.fallbackWarning, severity: 'warning' }
    }
    if (suggestions.value.length > 0) {
        const tpl = pluralForm(settings.locale, t.suggestionsReady, suggestions.value.length)
        return {
            kind: 'suggestions',
            message: interpolateRaw(tpl, formatCount(suggestions.value.length)),
            actionLabel: t.replaceAll,
        }
    }
    if (selectedSectionInWeakRegion.value) {
        return { kind: 'weakRegion', message: t.weakSectionWarning, severity: 'warning' }
    }
    return { kind: 'hint', message: t.hintDefault }
})

const onStatusAction = (kind: TimingStatusState['kind']) => {
    if (kind === 'analyzing') cancelDetect()
    else if (kind === 'analysisError') void runDetect(lastDetectWasForFit.value)
    else if (kind === 'fitPreview') onUseFit()
    else if (kind === 'suggestions') onReplaceAllSuggestions()
    restoreDialogFocus(() => root.value)
}

// --- Layout
const form = ref<TimingLayoutForm>('two')
const dialogWidthPx = ref(1152)
const rawSideWidthPx = ref(272)
const effectiveSideWidthPx = computed(() => {
    const maxAllowed = Math.max(248, Math.min(384, dialogWidthPx.value - 600))
    return Math.max(248, Math.min(maxAllowed, rawSideWidthPx.value))
})
const keyboardOpen = ref(false)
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
    dialogWidthPx.value = w
    const next: TimingLayoutForm =
        h < 30 * rem ? (w >= 35 * rem ? 'land' : 'short') : w >= 53 * rem ? 'two' : 'one'

    const isKeyboardShrink =
        lastDialogWidth > 0 &&
        w === lastDialogWidth &&
        h < lastDialogHeight - 60 &&
        isTypingInDialog(dialog)
    if (isKeyboardShrink) {
        keyboardOpen.value = true
        if (next !== form.value) layoutHeld = true
        return
    }
    keyboardOpen.value = false
    lastDialogWidth = w
    lastDialogHeight = h
    layoutHeld = false
    form.value = next
    if (next === 'two' && sectionsPopupOpen.value) closeSectionsPopup(true, true)
}

watch(form, () => {
    settleActivePreview('commit')
    restoreDialogFocus(() => root.value)
})

const onSideResizeStart = () => {
    sideResizeStart = { origin: effectiveSideWidthPx.value }
}
const onSideResizeMove = (delta: number) => {
    if (!sideResizeStart) return
    const maxAllowed = Math.max(248, Math.min(384, dialogWidthPx.value - 600))
    rawSideWidthPx.value = Math.max(
        248,
        Math.min(maxAllowed, Math.round(sideResizeStart.origin - delta)),
    )
}
const onSideResizeEnd = () => {
    sideResizeStart = undefined
}
const onSideResizeCancel = () => {
    if (sideResizeStart) rawSideWidthPx.value = sideResizeStart.origin
    sideResizeStart = undefined
}

let dialogObserver: ResizeObserver | undefined
let dialogEl: HTMLDialogElement | null | undefined

const onDialogFocusOut = () => {
    if (layoutHeld || keyboardOpen.value) setTimeout(measureForm, 0)
}

let keyboardNudgeActive = false
const flushKeyboardNudge = () => {
    if (!keyboardNudgeActive) return
    keyboardNudgeActive = false
    stopNudgeHold('commit')
}

const onKeyup = (event: KeyboardEvent) => {
    if (event.code === 'Comma' || event.code === 'Period') {
        flushKeyboardNudge()
    }
}

const hasInvalidInspectorInput = () => {
    if (inspectorRef.value?.hasUncommittedText()) return true
    const active = document.activeElement
    return (
        active instanceof HTMLElement &&
        active.matches('[aria-invalid="true"]') &&
        !!active.closest('[data-timing-inspector]')
    )
}

const onCanvasPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'touch' && keyboardOpen.value) return
    if (hasInvalidInspectorInput()) return
    root.value?.focus({ preventScroll: true })
}

// Pointer clicks return keyboard shortcuts to the editor root so Space/Arrows act on
// playback and sections instead of re-activating clicked controls. Keyboard activation
// (`event.detail === 0`) preserves focus for Tab users.
const onPointerClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null
    if (event.detail === 0 || isInWorkspaceDock(target)) return
    if (target?.closest('[data-timing-inspector]')) return
    const control = target?.closest('button, input[type="radio"], [role="separator"]')
    const radioLabel = target?.closest('label')?.querySelector('input[type="radio"]')
    if (control || radioLabel) {
        if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return
        if (hasInvalidInspectorInput()) return
        root.value?.focus({ preventScroll: true })
    }
}

onMounted(() => {
    dialogEl = root.value?.closest('dialog') ?? null
    dialogObserver = new ResizeObserver(measureForm)
    if (dialogEl) dialogObserver.observe(dialogEl)
    window.visualViewport?.addEventListener('resize', measureForm)
    dialogEl?.addEventListener('click', onPointerClick, true)
    dialogEl?.addEventListener('focusout', onDialogFocusOut)
    dialogEl?.addEventListener('keydown', onKeydown)
    dialogEl?.addEventListener('keyup', onKeyup)
    window.addEventListener('blur', flushKeyboardNudge)
    measureForm()
})

onBeforeUnmount(() => {
    bgmDecodeCheckSeq++
    clearTimeout(noteShiftTimer)
    clearArrowSeek()
    clearTapReturnTimer()
    keyboardNudgeActive = false
    stopNudgeHold('cancel')
    cancelDetect()
    stopPreview(true)
    dialogObserver?.disconnect()
    window.visualViewport?.removeEventListener('resize', measureForm)
    dialogEl?.removeEventListener('click', onPointerClick, true)
    dialogEl?.removeEventListener('focusout', onDialogFocusOut)
    dialogEl?.removeEventListener('keydown', onKeydown)
    dialogEl?.removeEventListener('keyup', onKeyup)
    window.removeEventListener('blur', flushKeyboardNudge)
})

// --- Escape, discard and Apply
const hasUncommittedInput = ref(false)

const modalBusy = computed(
    () =>
        anyPopupOpen.value ||
        !!timelineRef.value?.isDragging ||
        activeNudgeDelta.value !== undefined ||
        hasUncommittedInput.value ||
        tapCount.value > 0 ||
        fitPreview.value !== null ||
        isDetecting.value ||
        isDirty.value,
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
    settleActivePreview('commit')
    stopPreview(true)
    if (!(await confirmDiscard())) return
    emit('close')
}

const handleInnerEscape = (): boolean => {
    // 1. Close open popup or menu.
    if (closeAllPopups()) return true
    // 2. Cancel active canvas drag or held nudge (revert).
    if (timelineRef.value?.cancelActiveDrag()) return true
    if (stopNudgeHold('cancel')) return true
    // 3. Revert uncommitted / invalid field text.
    if (inspectorRef.value?.revertPendingField()) return true
    // 4. Cancel active Tap Tempo session (restore pre-tap BPM).
    if (endTapSession(true)) return true
    // 5. Dismiss Fit preview.
    if (fitPreview.value) {
        fitPreview.value = null
        return true
    }
    // 6. Cancel running Detect analysis.
    if (isDetecting.value) {
        cancelDetect()
        return true
    }
    return false
}

const onModalCancel = () => {
    if (handleInnerEscape()) return
    // 7. Request modal close (with discard confirmation when dirty).
    void onRequestClose()
}

const onKeydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (handleInnerEscape()) {
            event.preventDefault()
            event.stopPropagation()
            return
        }
    }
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

    if (event.key === 'Enter' && fitPreview.value && !target?.matches('button')) {
        event.preventDefault()
        onUseFit()
        return
    }

    if (event.key === ' ') {
        if (
            target?.matches(
                'button, summary, [role="switch"], [role="menuitem"], input[type="radio"], input[type="checkbox"], input[type="range"]',
            )
        ) {
            return
        }
        event.preventDefault()
        if (!event.repeat) togglePlay()
        return
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (target?.matches('input[type="radio"], input[type="range"]')) {
            return
        }
        event.preventDefault()
        const baseTimeS = pendingArrowSeekS ?? playheadS.value
        const step = event.shiftKey ? 1 : 0.1
        onSeek(baseTimeS + (event.key === 'ArrowLeft' ? -step : step), event.repeat)
        return
    }

    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (target?.matches('input[type="radio"], input[type="range"]')) {
            return
        }
        event.preventDefault()
        onSelectIndex(selectedIndex.value + (event.key === 'ArrowUp' ? -1 : 1))
        return
    }

    // JIS-safe comma / period ms nudges via event.code (coalesce held repeats into 1 undo step).
    if (event.code === 'Comma' || event.code === 'Period') {
        event.preventDefault()
        if (!keyboardNudgeActive && !inspectorRef.value?.commitPendingField()) return
        keyboardNudgeActive = true
        const delta = (event.code === 'Comma' ? -1 : 1) * (event.shiftKey ? 10 : 1)
        stepNudge(delta)
        return
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selection.value.kind === 'flag' && selectedIndex.value > 0) {
            event.preventDefault()
            if (!event.repeat) onDeleteSection()
        }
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
        return
    }
    if (event.key === '0') {
        event.preventDefault()
        timelineRef.value?.showWholeSong()
        return
    }

    const lower = event.key.toLowerCase()
    if (lower === 't') {
        event.preventDefault()
        if (!event.repeat) onTap()
    } else if (lower === 'a') {
        event.preventDefault()
        if (!event.repeat) onAddSectionAtPlayhead()
    } else if (lower === 'f') {
        event.preventDefault()
        if (!event.repeat) onFitAction()
    } else if (lower === 'l') {
        event.preventDefault()
        if (!event.repeat) toggleLoop()
    } else if (lower === 'c') {
        event.preventDefault()
        if (!event.repeat) toggleClicks()
    }
}

const onApply = async () => {
    settleActivePreview('commit')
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
const sectionPillText = computed(() =>
    interpolateRaw(
        i18n.value.commands.timing.sectionCount,
        String(selectedIndex.value + 1),
        String(draft.value.anchors.length),
    ),
)
const shortSectionPillText = computed(
    () => `${selectedIndex.value + 1}/${draft.value.anchors.length}`,
)
const nudgeStepsDesktop = [-10, -1, 1, 10] as const
const formatNudgeBtn = (delta: number) => (delta > 0 ? `+${delta}` : `−${Math.abs(delta)}`)

const workspaceGridStyle = computed(() =>
    form.value === 'two' ? { '--timing-side': `${effectiveSideWidthPx.value}px` } : undefined,
)

const onTapPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return
    onTap()
    if (event.pointerType !== 'touch' || !keyboardOpen.value) {
        root.value?.focus({ preventScroll: true })
    }
}
const onTransportTap = (pointerType?: string) => {
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return
    onTap()
    if (pointerType && pointerType !== 'touch') {
        root.value?.focus({ preventScroll: true })
    }
}
const onTapClick = (event: MouseEvent) => {
    if (event.detail === 0) onTap()
}
</script>

<template>
    <BaseModal
        :title="i18n.commands.timing.title"
        fill
        :close-disabled="false"
        @close="onRequestClose"
    >
        <template #header>
            <div class="flex min-w-0 flex-1 items-center justify-between gap-1.5 pl-2">
                <span
                    class="min-w-0 truncate text-lg leading-tight font-bold"
                    :class="isCompactHeader ? 'hidden min-[28rem]:inline' : 'inline'"
                >
                    {{ i18n.commands.timing.title }}
                </span>

                <div
                    class="flex min-w-0 items-center gap-1"
                    :class="isCompactHeader ? 'flex-1 justify-end' : 'shrink-0'"
                >
                    <button
                        v-focus-rescue="() => root"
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
                        v-focus-rescue="() => root"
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
                        ref="moreTrigger"
                        type="button"
                        class="ghost ghost-band flex size-8 shrink-0 items-center justify-center rounded-full text-base"
                        aria-haspopup="menu"
                        :aria-expanded="moreOpen"
                        :aria-label="i18n.commands.timing.moreActions"
                        :title="i18n.commands.timing.moreActions"
                        data-timing-more
                        @mousedown.prevent
                        @click="toggleMoreMenu"
                    >
                        ⋯
                    </button>
                    <!-- Detect keeps its exact label while disabled so header width never shifts -->
                    <button
                        v-if="bgmBuffer"
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-secondary h-8 shrink-0 rounded-full px-3 text-sm font-normal"
                        :disabled="isDetecting"
                        data-timing-detect
                        @mousedown.prevent
                        @click="runDetect(false)"
                    >
                        {{ i18n.commands.timing.detect }}
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-primary h-8 shrink-0 rounded-full px-3 text-sm font-normal"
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
            v-focus-rescue="() => root"
            tabindex="-1"
            class="flex min-h-0 flex-1 flex-col overflow-hidden outline-none"
            data-timing-root
            :data-autofocus="bgmBuffer ? '' : undefined"
            :data-timing-form="form"
            :data-keyboard="keyboardOpen || undefined"
            :data-modal-busy="modalBusy || undefined"
            @modalcancel="onModalCancel"
        >
            <!-- Empty / Decoding BGM State -->
            <div
                v-if="!bgmBuffer"
                v-focus-rescue="() => root"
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

            <!-- Active workspace: one CSS Grid across all 4 layout forms -->
            <div
                v-else
                class="timing-grid min-h-0 flex-1 overflow-hidden"
                :class="`timing-grid-${form}`"
                :style="workspaceGridStyle"
            >
                <!-- Transport Bar -->
                <div
                    class="timing-area-transport min-w-0 overflow-hidden"
                    :inert="keyboardOpen && form === 'one'"
                >
                    <TimingTransportBar
                        ref="transportRef"
                        :form
                        :is-playing="isPlaying"
                        :clicks-enabled="clicksEnabled"
                        :loop-enabled="loopEnabled"
                        :can-loop="canLoop"
                        :speed="speed"
                        :snap="snap"
                        :lock-later="lockLater"
                        :bgm-volume="bgmVolume"
                        :click-volume="clickVolume"
                        :playhead-s="playheadS"
                        :playhead-beat="playheadBeat"
                        :playhead-bar="playheadBar"
                        :duration-s="durationS"
                        @toggle-play="togglePlay"
                        @toggle-clicks="toggleClicks"
                        @toggle-loop="toggleLoop"
                        @set-speed="setSpeed"
                        @cycle-speed="cycleSpeed"
                        @toggle-snap="snap = { ...snap, enabled: !snap.enabled }"
                        @set-snap-division="(d: SnapDivision) => (snap = { ...snap, division: d })"
                        @toggle-lock-later="lockLater = !lockLater"
                        @update-volumes="onUpdateVolumes"
                        @tap="onTransportTap"
                        @add-section="onAddSectionAtPlayhead"
                        @zoom-in="timelineRef?.zoomBy(1.35)"
                        @zoom-out="timelineRef?.zoomBy(1 / 1.35)"
                        @update:popup-open="onTransportPopupOpen"
                    />
                </div>

                <!-- Timeline Canvas -->
                <div
                    class="timing-area-canvas min-h-0 min-w-0 overflow-hidden"
                    @pointerdown="onCanvasPointerDown"
                >
                    <TimingTimelineCanvas
                        ref="timelineRef"
                        :buffer="bgmBuffer"
                        :draft="draft"
                        :form="form"
                        :playhead-s="playheadS"
                        :is-playing="isPlaying"
                        :follow-enabled="followEnabled"
                        :selection="selection"
                        :loop-range="activeLoopRange"
                        :snap="snap"
                        :lock-later="lockLater"
                        :model="cachedModel"
                        :suggestions="suggestions"
                        :weak-regions="weakRegions"
                        :note-beats="noteBeats"
                        :fit-preview="fitPreview"
                        :context-guide-time-s="contextGuideTimeS"
                        :before-interact="commitBeforeCanvasInteract"
                        @seek="onSeek($event)"
                        @scrub-start="onScrubStart"
                        @scrub-move="onScrubMove"
                        @scrub-end="onScrubEnd"
                        @select="onCanvasSelect"
                        @preview-draft="onPreviewDraft"
                        @commit-drag="onCommitDrag"
                        @cancel-drag="onCancelDrag"
                        @update-loop-range="onUpdateLoopRange"
                        @restore-loop-range="onRestoreLoopRange"
                        @add-section-at-beat="onAddSectionAtBeat"
                        @open-context-menu="onOpenCanvasContextMenu"
                    />
                </div>

                <!-- Desktop `two` ResizeHandle -->
                <div v-if="form === 'two'" class="timing-area-divider relative z-10 w-px bg-fg/15">
                    <ResizeHandle
                        axis="x"
                        :label="i18n.commands.timing.sections"
                        :value="effectiveSideWidthPx"
                        :min="248"
                        :max="Math.max(248, Math.min(384, dialogWidthPx - 600))"
                        @start="onSideResizeStart"
                        @move="onSideResizeMove"
                        @end="onSideResizeEnd"
                        @cancel="onSideResizeCancel"
                        @step="
                            rawSideWidthPx = Math.max(
                                248,
                                Math.min(384, effectiveSideWidthPx - $event),
                            )
                        "
                        @set="rawSideWidthPx = Math.max(248, Math.min(384, $event))"
                        @reset="rawSideWidthPx = 272"
                    />
                </div>

                <!-- `two` Side Sections List + Lock Later Sections -->
                <div
                    v-if="form === 'two'"
                    class="timing-area-list flex min-h-0 flex-col overflow-hidden bg-modal"
                    data-timing-side
                >
                    <TimingSectionsSheet
                        mode="inline"
                        :draft="draft"
                        :selected-anchor-id="selectedAnchorId"
                        :suggestions="suggestions"
                        :lock-later="lockLater"
                        @select-section="onSelectSectionFromList"
                        @add-section="onAddSectionAtPlayhead"
                        @delete-section="onDeleteSection"
                        @use-suggestion="onUseSuggestion"
                        @dismiss-suggestion="onDismissSuggestion"
                        @toggle-lock-later="lockLater = !lockLater"
                    />
                </div>

                <div
                    v-if="form === 'two'"
                    class="timing-area-lock flex items-center border-y border-fg/15 bg-modal px-3"
                >
                    <button
                        type="button"
                        class="btn btn-secondary btn-toggle focus-out relative flex h-7 w-full items-center justify-center gap-1.5 rounded-full px-2.5 text-xs before:absolute before:inset-x-0 before:-inset-y-1"
                        :aria-pressed="lockLater"
                        data-timing-lock-later
                        @mousedown.prevent
                        @click="lockLater = !lockLater"
                    >
                        <svg
                            class="size-3 shrink-0 fill-current"
                            viewBox="0 0 16 16"
                            aria-hidden="true"
                        >
                            <path
                                d="M5 7V5a3 3 0 1 1 6 0v2h.5A1.5 1.5 0 0 1 13 8.5v5A1.5 1.5 0 0 1 11.5 15h-7A1.5 1.5 0 0 1 3 13.5v-5A1.5 1.5 0 0 1 4.5 7H5Zm1.5 0h3V5a1.5 1.5 0 1 0-3 0v2Z"
                            />
                        </svg>
                        <span class="truncate">{{ i18n.commands.timing.lockLater }}</span>
                    </button>
                </div>

                <!-- `land`, `one`, `short` Section Stepper Row -->
                <div
                    v-if="form !== 'two'"
                    class="timing-area-stepper flex items-center gap-1 bg-modal px-2"
                    :class="form === 'land' ? 'border-b border-l border-fg/15' : ''"
                >
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="ghost relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-label="i18n.commands.timing.previousSection"
                        :title="i18n.commands.timing.previousSection"
                        :disabled="selectedIndex <= 0"
                        data-timing-prev-section
                        @mousedown.prevent
                        @click="
                            inspectorRef?.commitPendingField() && onSelectIndex(selectedIndex - 1)
                        "
                    >
                        <ChevronIcon direction="left" />
                    </button>
                    <button
                        ref="sectionsTrigger"
                        type="button"
                        class="btn btn-secondary relative flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-full px-2 text-xs tabular-nums before:absolute before:inset-x-0 before:-inset-y-1"
                        aria-haspopup="dialog"
                        :aria-expanded="sectionsPopupOpen"
                        data-timing-sections-toggle
                        @mousedown.prevent
                        @click="toggleSectionsPopup"
                    >
                        <span class="truncate">{{
                            form === 'short' ? shortSectionPillText : sectionPillText
                        }}</span>
                        <ChevronIcon direction="down" class="size-2.5 shrink-0" />
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="ghost relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-label="i18n.commands.timing.nextSection"
                        :title="i18n.commands.timing.nextSection"
                        :disabled="selectedIndex >= draft.anchors.length - 1"
                        data-timing-next-section
                        @mousedown.prevent
                        @click="
                            inspectorRef?.commitPendingField() && onSelectIndex(selectedIndex + 1)
                        "
                    >
                        <ChevronIcon direction="right" />
                    </button>

                    <!-- `one`: inline -1 / +1 ms nudge buttons beside stepper -->
                    <template v-if="form === 'one'">
                        <button
                            v-for="delta in [-1, 1] as const"
                            :key="delta"
                            type="button"
                            class="btn btn-secondary relative h-8 shrink-0 touch-manipulation rounded-full px-2 text-xs tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            :class="{ 'is-pressed': activeNudgeDelta === delta }"
                            :data-timing-nudge="delta"
                            @mousedown.prevent
                            @pointerdown="onNudgePointerDown(delta, $event)"
                            @pointerup="onNudgePointerUp"
                            @pointercancel="onNudgePointerCancel"
                            @blur="stopNudgeHold('commit')"
                            @click="onNudgeClick(delta, $event)"
                        >
                            {{ formatNudgeBtn(delta) }}&nbsp;ms
                        </button>
                    </template>

                    <!-- `short`: inline Tap, Add, Lock beside stepper -->
                    <template v-if="form === 'short'">
                        <button
                            type="button"
                            class="btn btn-secondary relative h-8 shrink-0 rounded-full px-2.5 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            data-timing-tap
                            @mousedown.prevent
                            @pointerdown="onTapPointerDown"
                            @click="onTapClick"
                        >
                            {{ i18n.commands.timing.tap }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-secondary relative h-8 shrink-0 rounded-full px-2.5 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            data-timing-add-section
                            @mousedown.prevent
                            @click="onAddSectionAtPlayhead"
                        >
                            {{ i18n.commands.timing.addSection }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-secondary btn-toggle relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            :aria-pressed="lockLater"
                            :aria-label="i18n.commands.timing.lockLater"
                            :title="i18n.commands.timing.lockLater"
                            data-timing-lock-later
                            @mousedown.prevent
                            @click="lockLater = !lockLater"
                        >
                            <svg
                                class="size-3.5 fill-current"
                                viewBox="0 0 16 16"
                                aria-hidden="true"
                            >
                                <path
                                    d="M5 7V5a3 3 0 1 1 6 0v2h.5A1.5 1.5 0 0 1 13 8.5v5A1.5 1.5 0 0 1 11.5 15h-7A1.5 1.5 0 0 1 3 13.5v-5A1.5 1.5 0 0 1 4.5 7H5Zm1.5 0h3V5a1.5 1.5 0 1 0-3 0v2Z"
                                />
                            </svg>
                        </button>
                    </template>
                </div>

                <!-- 4 Editable Fields (Time/Offset, Beat, BPM, Meter) -->
                <div
                    class="timing-area-fields min-w-0 overflow-hidden bg-modal"
                    :class="form === 'land' ? 'border-l border-fg/15' : ''"
                >
                    <TimingInspector
                        ref="inspectorRef"
                        :form="form"
                        :draft="draft"
                        :selected-index="selectedIndex"
                        :error-id="errorId"
                        :apply-time-s="onCommitTimeS"
                        :apply-beat="onCommitBeat"
                        :apply-bpm="onCommitBpm"
                        :apply-meter="onCommitMeter"
                        @preview-step-time-s="
                            onPreviewStep(setTime(draft, selectedIndex, $event, lockLater, 'exact'))
                        "
                        @preview-step-beat="
                            onPreviewStep(setBeat(draft, selectedIndex, $event, lockLater))
                        "
                        @preview-step-bpm="
                            onPreviewStep(setBpm(draft, selectedIndex, $event, lockLater))
                        "
                        @preview-step-meter="onPreviewStep(setMeter(draft, selectedIndex, $event))"
                        @commit-step="onCommitStep"
                        @cancel-step="onCancelStep"
                        @validation-error="fieldErrorMessage = $event"
                        @update:has-uncommitted="hasUncommittedInput = $event"
                    />
                </div>

                <!-- `two` ms Nudge Row -->
                <div
                    v-if="form === 'two'"
                    class="timing-area-nudges flex items-center gap-1 bg-modal px-3"
                >
                    <button
                        v-for="delta in nudgeStepsDesktop"
                        :key="delta"
                        type="button"
                        class="btn btn-secondary focus-out relative h-7 min-w-0 flex-1 touch-manipulation rounded-full px-1 text-xs whitespace-nowrap tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :class="{ 'is-pressed': activeNudgeDelta === delta }"
                        :data-timing-nudge="delta"
                        @mousedown.prevent
                        @pointerdown="onNudgePointerDown(delta, $event)"
                        @pointerup="onNudgePointerUp"
                        @pointercancel="onNudgePointerCancel"
                        @blur="stopNudgeHold('commit')"
                        @click="onNudgeClick(delta, $event)"
                    >
                        {{ formatNudgeBtn(delta) }}
                    </button>
                    <span class="shrink-0 pl-0.5 text-xs text-fg/80">ms</span>
                </div>

                <!-- `two` Quick Actions Row: Tap, Fit, Snap to Sound -->
                <div
                    v-if="form === 'two'"
                    class="timing-area-actions flex items-center gap-1.5 bg-modal px-3 pb-1"
                >
                    <button
                        type="button"
                        class="btn btn-secondary focus-out relative h-7 min-w-0 flex-1 rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        data-timing-tap
                        @mousedown.prevent
                        @pointerdown="onTapPointerDown"
                        @click="onTapClick"
                    >
                        {{ i18n.commands.timing.tap }}
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-secondary focus-out relative h-7 min-w-0 flex-1 rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :disabled="isDetecting"
                        data-timing-fit
                        @mousedown.prevent
                        @click="onFitAction"
                    >
                        {{ i18n.commands.timing.fitAction }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-secondary focus-out relative flex size-7 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-1"
                        :aria-label="i18n.commands.timing.snapToSound"
                        :title="i18n.commands.timing.snapToSound"
                        data-timing-snap-sound
                        @mousedown.prevent
                        @click="onSnapToSound()"
                    >
                        <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M2 7h1.5v2H2V7Zm2.5-2.5H6v7H4.5v-7ZM7 2h1.5v12H7V2Zm2.5 2H11v8H9.5V4ZM12 6h1.5v4H12V6Z"
                            />
                        </svg>
                    </button>
                </div>

                <!-- `land` Compact Controls Row: -1 ms, +1 ms, Lock Later, Delete -->
                <div
                    v-if="form === 'land'"
                    class="timing-area-actions flex items-center gap-1 border-l border-fg/15 bg-modal px-2"
                >
                    <button
                        v-for="delta in [-1, 1] as const"
                        :key="delta"
                        type="button"
                        class="btn btn-secondary relative h-8 min-w-0 flex-1 touch-manipulation rounded-full px-1 text-xs tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :class="{ 'is-pressed': activeNudgeDelta === delta }"
                        :data-timing-nudge="delta"
                        @mousedown.prevent
                        @pointerdown="onNudgePointerDown(delta, $event)"
                        @pointerup="onNudgePointerUp"
                        @pointercancel="onNudgePointerCancel"
                        @blur="stopNudgeHold('commit')"
                        @click="onNudgeClick(delta, $event)"
                    >
                        {{ formatNudgeBtn(delta) }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-secondary btn-toggle relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-pressed="lockLater"
                        :aria-label="i18n.commands.timing.lockLater"
                        :title="i18n.commands.timing.lockLater"
                        data-timing-lock-later
                        @mousedown.prevent
                        @click="lockLater = !lockLater"
                    >
                        <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M5 7V5a3 3 0 1 1 6 0v2h.5A1.5 1.5 0 0 1 13 8.5v5A1.5 1.5 0 0 1 11.5 15h-7A1.5 1.5 0 0 1 3 13.5v-5A1.5 1.5 0 0 1 4.5 7H5Zm1.5 0h3V5a1.5 1.5 0 1 0-3 0v2Z"
                            />
                        </svg>
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-danger-quiet relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-label="i18n.commands.timing.deleteSection"
                        :title="i18n.commands.timing.deleteSection"
                        :disabled="selectedIndex <= 0"
                        data-timing-delete-section
                        @mousedown.prevent
                        @click="onDeleteSection()"
                    >
                        <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M6 2h4l.5 1H13v1.5H3V3h2.5L6 2Zm-2 3.5h8l-.6 7.5a1 1 0 0 1-1 .92H5.6a1 1 0 0 1-1-.92L4 5.5Z"
                            />
                        </svg>
                    </button>
                </div>

                <!-- `land` Spacer cell to fill remaining right-column height -->
                <div
                    v-if="form === 'land'"
                    class="timing-area-spacer border-l border-fg/15 bg-modal"
                    aria-hidden="true"
                />

                <!-- `one` Quick Actions Row: Tap, Add, Fit, Delete, Lock Later -->
                <div
                    v-if="form === 'one'"
                    class="timing-area-actions flex items-center gap-1.5 overflow-hidden bg-modal px-2.5"
                    :inert="keyboardOpen"
                >
                    <button
                        type="button"
                        class="btn btn-secondary relative h-8 min-w-0 flex-1 rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        data-timing-tap
                        @mousedown.prevent
                        @pointerdown="onTapPointerDown"
                        @click="onTapClick"
                    >
                        {{ i18n.commands.timing.tap }}
                    </button>
                    <button
                        type="button"
                        class="btn btn-secondary relative h-8 min-w-0 flex-1 rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        data-timing-add-section
                        @mousedown.prevent
                        @click="onAddSectionAtPlayhead"
                    >
                        {{ i18n.commands.timing.addSection }}
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-secondary relative h-8 min-w-0 flex-1 rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :disabled="isDetecting"
                        data-timing-fit
                        @mousedown.prevent
                        @click="onFitAction"
                    >
                        {{ i18n.commands.timing.fitAction }}
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-danger-quiet relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-label="i18n.commands.timing.deleteSection"
                        :title="i18n.commands.timing.deleteSection"
                        :disabled="selectedIndex <= 0"
                        data-timing-delete-section
                        @mousedown.prevent
                        @click="onDeleteSection()"
                    >
                        <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M6 2h4l.5 1H13v1.5H3V3h2.5L6 2Zm-2 3.5h8l-.6 7.5a1 1 0 0 1-1 .92H5.6a1 1 0 0 1-1-.92L4 5.5Z"
                            />
                        </svg>
                    </button>
                    <button
                        type="button"
                        class="btn btn-secondary btn-toggle relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-pressed="lockLater"
                        :aria-label="i18n.commands.timing.lockLater"
                        :title="i18n.commands.timing.lockLater"
                        data-timing-lock-later
                        @mousedown.prevent
                        @click="lockLater = !lockLater"
                    >
                        <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                            <path
                                d="M5 7V5a3 3 0 1 1 6 0v2h.5A1.5 1.5 0 0 1 13 8.5v5A1.5 1.5 0 0 1 11.5 15h-7A1.5 1.5 0 0 1 3 13.5v-5A1.5 1.5 0 0 1 4.5 7H5Zm1.5 0h3V5a1.5 1.5 0 1 0-3 0v2Z"
                            />
                        </svg>
                    </button>
                </div>

                <!-- Status Line -->
                <div class="timing-area-status min-w-0">
                    <TimingStatusLine
                        ref="statusRef"
                        :form="form"
                        :left-status="leftStatus"
                        :right-status="rightStatus"
                        :feedback-active="lastFeedbackMessage !== null"
                        :error-id="errorId"
                        :error-detail="detectErrorDetail"
                        :live-announcement="liveAnnouncement"
                        :side-width-px="effectiveSideWidthPx"
                        @action="onStatusAction"
                        @update:popup-open="onStatusPopupOpen"
                    />
                </div>
            </div>

            <!-- 1x1 anchor for canvas right-click / long-press context menu -->
            <div
                v-if="contextMenuReq"
                ref="contextAnchor"
                class="pointer-events-none fixed size-px"
                :style="{ left: `${contextMenuReq.clientX}px`, top: `${contextMenuReq.clientY}px` }"
                aria-hidden="true"
            />

            <!-- Top-layer More Actions menu -->
            <ManagerMenu
                v-if="moreOpen && moreTrigger"
                :anchor="moreTrigger"
                :label="i18n.commands.timing.moreActions"
                :items="moreMenuItems"
                @select="(key, kb) => onMoreMenuSelect(key, kb)"
                @close="(restore, outsidePointer) => closeMoreMenu(restore, !!outsidePointer)"
            />

            <!-- Top-layer Compact Sections Popup (`land`, `one`, `short`) -->
            <PopupPanel
                v-if="sectionsPopupOpen && sectionsTrigger"
                :anchor="sectionsTrigger"
                :label="i18n.commands.timing.sections"
                panel-class="sm:w-72"
                @close="(restore, outsidePointer) => closeSectionsPopup(restore, !!outsidePointer)"
            >
                <TimingSectionsSheet
                    mode="popup"
                    :draft="draft"
                    :selected-anchor-id="selectedAnchorId"
                    :suggestions="suggestions"
                    :lock-later="lockLater"
                    @select-section="onSelectSectionFromList"
                    @add-section="onAddSectionAtPlayhead"
                    @delete-section="onDeleteSection"
                    @use-suggestion="onUseSuggestion"
                    @dismiss-suggestion="onDismissSuggestion"
                    @toggle-lock-later="lockLater = !lockLater"
                />
            </PopupPanel>

            <!-- Top-layer Canvas Context Menu -->
            <ManagerMenu
                v-if="contextMenuReq && contextAnchor"
                :anchor="contextAnchor"
                :label="i18n.commands.timing.title"
                :items="contextMenuItems"
                @select="(key) => onContextMenuSelect(key)"
                @close="
                    () => {
                        contextMenuReq = null
                        root?.focus({ preventScroll: true })
                    }
                "
            />
        </div>
    </BaseModal>
</template>

<style scoped>
/* Fixed-track CSS Grid across all 4 layout forms: only the canvas track is 1fr. */
.timing-grid {
    display: grid;
}

.timing-grid-two {
    grid-template-columns: minmax(0, 1fr) 1px var(--timing-side, 272px);
    grid-template-rows: 3rem minmax(0, 1fr) 2.25rem 6.75rem 2.25rem 2.25rem 2.25rem;
    grid-template-areas:
        'transport divider list'
        'canvas    divider list'
        'canvas    divider lock'
        'canvas    divider fields'
        'canvas    divider nudges'
        'canvas    divider actions'
        'status    status  status';
}

.timing-grid-land {
    grid-template-columns: minmax(0, 1fr) clamp(13.5rem, 29%, 15rem);
    grid-template-rows: 2.5rem 6.5rem 2.5rem minmax(0, 1fr) 2rem;
    grid-template-areas:
        'transport stepper'
        'canvas    fields'
        'canvas    actions'
        'canvas    spacer'
        'status    status';
}

.timing-grid-one {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) 2.5rem 2.5rem 3.5rem 2.5rem 2.5rem;
    grid-template-areas:
        'canvas'
        'transport'
        'stepper'
        'fields'
        'actions'
        'status';
}

[data-keyboard] .timing-grid-one {
    grid-template-rows: minmax(0, 1fr) 0px 2.5rem 3.5rem 0px 2.5rem;
}

.timing-grid-short {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) 2.5rem 2.5rem 3.5rem 2rem;
    grid-template-areas:
        'canvas'
        'transport'
        'stepper'
        'fields'
        'status';
}

.timing-area-transport {
    grid-area: transport;
}
.timing-area-canvas {
    grid-area: canvas;
}
.timing-area-divider {
    grid-area: divider;
}
.timing-area-list {
    grid-area: list;
}
.timing-area-lock {
    grid-area: lock;
}
.timing-area-stepper {
    grid-area: stepper;
}
.timing-area-fields {
    grid-area: fields;
}
.timing-area-nudges {
    grid-area: nudges;
}
.timing-area-actions {
    grid-area: actions;
}
.timing-area-spacer {
    grid-area: spacer;
}
.timing-area-status {
    grid-area: status;
}
</style>
