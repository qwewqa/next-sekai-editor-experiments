<script setup lang="ts">
import {
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    reactive,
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
import { showModal } from '../../modals'
import BaseModal from '../../modals/BaseModal.vue'
import { showChoice } from '../../modals/choice'
import InfoModal from '../../modals/InfoModal.vue'
import { platform } from '../../platform'
import { startBpmPreviewPlayer } from '../../player'
import { settings } from '../../settings'
import { beatToMeasure } from '../../state/integrals/bpms'
import { searchSorted } from '../../tempoDetect/reader/primitives'
import { generatePreviewBeats } from '../../timingClicks'
import { focusAfterRemoval } from '../../utils/focusFallback'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { clamp } from '../../utils/math'
import { formatCount, formatDecimal } from '../../utils/size'
import { chooseAudio } from '../commands/bgm/chooseAudio'
import { bgmStatus, knownRefusal, waitForCurrentBgm } from '../media/heldBgm'
import { notify } from '../notification'
import { isInWorkspaceDock } from '../workspace'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import ManagerMenu, { type ManagerMenuItem } from '../workspace/manager/ManagerMenu.vue'
import ResizeHandle from '../workspace/ResizeHandle.vue'
import WaitBar from '../workspace/WaitBar.vue'
import {
    addSection,
    alignBar,
    alignWholeBeat,
    buildTimingSuggestions,
    canAutoReplaceDraftOnDetect,
    checkFitWithModel,
    collectChartNoteBeats,
    computeLoopRangeForAnchor,
    computeTimingShift,
    connectSections,
    createTapTempoSession,
    createTimingDraftHistory,
    deleteSection,
    draftAudioSToBeat,
    draftBeatToAudioS,
    draftToBpmIntegrals,
    findSectionIndexAtAudioS,
    formatSectionBeat,
    formatSectionBpm,
    getAnchorTimesS,
    hasNotesOrEvents,
    importChartToTimingDraft,
    mapDetectedTiming,
    type DetectedTiming,
    isSectionInWeakRegion,
    isTimingDraftEqual,
    MAX_TIMING_BPM,
    MIN_LOOP_DURATION_S,
    nudgeSectionByMs,
    planFit,
    previewFitSectionWithModel,
    scaleSection,
    scaleSong,
    setBeat,
    setBpm,
    setMeter,
    setTime,
    snapForBeatEdit,
    startBar,
    TAP_RESET_GAP_S,
    useTimingSuggestion,
    validateTimingDraft,
    type TapTempoResult,
} from './core'
import {
    formatLaterImpact,
    shiftStatus,
    previewBpm,
    previewStatus,
    suggestionCount,
} from './status'
import TimingInspector from './TimingInspector.vue'
import TimingLockButton from './TimingLockButton.vue'
import TimingSectionsSheet from './TimingSectionsSheet.vue'
import TimingStatusLine from './TimingStatusLine.vue'
import TimingTimelineCanvas from './TimingTimelineCanvas.vue'
import TimingTransportBar from './TimingTransportBar.vue'
import { resolveSelectedBarline } from './canvas'
import type {
    ActiveFitPreview,
    CachedTimingModel,
    CanvasContextMenuRequest,
    FitPreview,
    InspectorField,
    SnapConfig,
    SnapTarget,
    TimingDraft,
    TimingEditFailureReason,
    TimingEditResult,
    TimingLayoutForm,
    TimingLoopRange,
    TimingPlaybackSpeed,
    TimingPreview,
    TimingSelection,
    TimingStatusState,
    TimingSuggestion,
} from './types'
import { useTimingAnalysis } from './useTimingAnalysis'

const props = defineProps<{ chartTime: number; isChartCurrent: () => boolean }>()

const emit = defineEmits<{
    close: [draft?: TimingDraft]
}>()

const ids = useId()
const errorId = `${ids}-field-error`
const warningId = `${ids}-shift`
const root = useTemplateRef<HTMLDivElement>('root')
const timelineRef = useTemplateRef<{
    zoomBy(factor: number): void
    zoomToRange(startS: number, endS: number): void
    showWholeSong(): void
    revealTime(timeS: number): void
    cancelActiveDrag(): boolean
    isDragging: boolean
}>('timelineRef')
const inspectorRef = useTemplateRef<{
    hasTextHistory(redo: boolean): boolean
    commitPendingField(): boolean
    revertPendingField(): boolean
    readonly pendingEdit?: { field: InspectorField; value: number | null }
    readonly validationMessage: string | null
    readonly editingTime: boolean
}>('inspectorRef')
const moreTrigger = useTemplateRef<HTMLButtonElement>('moreTrigger')
const sectionsTrigger = useTemplateRef<HTMLButtonElement>('sectionsTrigger')
const contextAnchor = useTemplateRef<HTMLDivElement>('contextAnchor')

// Audio and notes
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
            await waitForCurrentBgm(30_000)
            if (seq === bgmDecodeCheckSeq) bgmDecodePending.value = false
        })()
    },
    { immediate: true },
)
const isDecodingBgm = computed(
    () => !!liveBgm.value.meta && !liveBgm.value.buffer && bgmDecodePending.value,
)
const durationS = computed(() => bgmBuffer.value?.duration ?? 0)
const noteBeats = computed(() => collectChartNoteBeats(liveState.value))
const hasContent = computed(() => hasNotesOrEvents(liveState.value))

// Draft, undo and selection
const clampTime = (timeS: number) => Math.max(0, Math.min(durationS.value, timeS))
const openingTimeS = (draft: TimingDraft) => {
    const cursorS = props.chartTime + draft.offset
    return clampTime(cursorS < durationS.value ? cursorS : draft.offset)
}
const anchorIdAt = (draft: TimingDraft, timeS: number) =>
    draft.anchors[findSectionIndexAtAudioS(draft, timeS)]?.id ?? 'anchor-0'
const initialDraft = importChartToTimingDraft(liveState.value)
const initialTimeS = openingTimeS(initialDraft)
const history = createTimingDraftHistory(initialDraft, anchorIdAt(initialDraft, initialTimeS))
const draft = shallowRef<TimingDraft>(history.current().draft)
const canUndo = ref(false)
const canRedo = ref(false)
const selection = shallowRef<TimingSelection>({
    kind: 'flag',
    anchorId: history.current().selectedId,
})
const lockLater = ref(!hasContent.value)
const snap = shallowRef<SnapConfig>({ enabled: true, target: 1 })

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

const timingPreview = shallowRef<TimingPreview | null>(null)
const suggested = computed(() =>
    timingPreview.value?.kind === 'suggestion' ? timingPreview.value : null,
)
const fitPreview = computed(() =>
    timingPreview.value?.kind === 'fit' ? timingPreview.value : null,
)
const selectedRowId = computed(() => suggested.value?.suggestion.id ?? selectedAnchorId.value)

const isDirty = computed(() => !isTimingDraftEqual(draft.value, initialDraft))
const draftError = computed(() => validateTimingDraft(draft.value, initialDraft))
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

const previewDraft = computed(() => timingPreview.value?.previewDraft ?? draft.value)
const previewIndex = computed(() => timingPreview.value?.sectionIndex ?? selectedIndex.value)

// Using a suggestion keeps later sections at their audio times.
const lockButton = computed(() => ({
    locked: !!suggested.value || lockLater.value,
    disabled:
        !!suggested.value ||
        draft.value.anchors.length < 2 ||
        (!!fitPreview.value && !draft.value.anchors[selectedIndex.value + 1]),
}))

const timelineSelection = computed<TimingSelection>(() => {
    const anchor = timingPreview.value?.previewDraft.anchors[previewIndex.value]
    return anchor ? { kind: 'flag', anchorId: anchor.id } : selection.value
})

const clearPreview = () => {
    timingPreview.value = null
}

// Update at most every 100 ms during a drag and immediately on commit or preview.
const shiftDraft = shallowRef(previewDraft.value)
const setters = { time: setTime, beat: setBeat, bpm: setBpm, meter: setMeter }
const editField = (field: InspectorField, value: number) =>
    setters[field](draft.value, selectedIndex.value, value, lockLater.value)

// Apply can commit a field while it still has focus. Show that edit's effect before the click.
const pendingDraft = computed(() => {
    const pending = inspectorRef.value?.pendingEdit
    if (pending?.value == null) return undefined
    const edit = editField(pending.field, pending.value)
    return edit.ok ? edit.draft : undefined
})
const timingShift = computed(() =>
    computeTimingShift(liveState.value, pendingDraft.value ?? shiftDraft.value),
)
let shiftTimer: ReturnType<typeof setTimeout> | undefined
const updateShiftNow = () => {
    clearTimeout(shiftTimer)
    shiftTimer = undefined
    shiftDraft.value = previewDraft.value
}
const scheduleShift = () => {
    shiftTimer ??= setTimeout(updateShiftNow, 100)
}
watch(timingPreview, updateShiftNow)

const hasUncommittedInput = computed(() => !!inspectorRef.value?.pendingEdit)
const fieldErrorMessage = computed(() => inspectorRef.value?.validationMessage)
const lastFeedback = shallowRef<TimingStatusState | null>(null)

const showFeedback = (message: string) => {
    detectError.value = undefined
    lastFeedback.value = { kind: 'feedback', message }
}

const failureReasonText = (reason: TimingEditFailureReason): string => {
    const t = i18n.value.commands.timing
    switch (reason) {
        case 'previousSection':
            return t.cannotEditPrevious
        case 'nextSection':
            return t.cannotEditNext
        case 'sameBeat':
            return t.sectionTooClose
        case 'alreadyBarStart':
            return t.alreadyBarStart
        case 'bpmRange':
            return interpolateRaw(t.invalidBpm, MAX_TIMING_BPM)
        case 'beatRange':
            return t.invalidBeat
        case 'firstSection':
            return t.cannotEditPrevious
    }
}

const canFollowMarker = (timeS: number) =>
    !isPlaying.value &&
    !activeLoopRange.value &&
    typeof playheadPosition.value === 'number' &&
    timeS >= 0 &&
    timeS <= durationS.value &&
    Math.abs(playheadS.value - timeS) <= 1e-3

// When playback would start on this marker, keep its first click audible
// after a field edit, a nudge or Undo. Leave a separate lead-in alone.
const updateDraftFollowingMarker = (next: TimingDraft) => {
    const id = selection.value.kind === 'flag' ? selection.value.anchorId : undefined
    const markerS = !timingPreview.value && id ? previewTimes.value[selectedIndex.value] : undefined
    draft.value = next
    if (markerS !== undefined && canFollowMarker(markerS)) {
        // Fitting the section can add or remove an adjustment just before it.
        const index = next.anchors.findIndex((a) => a.id === id)
        const nextS = previewTimes.value[index]
        if (nextS !== undefined && nextS !== markerS) playheadPosition.value = clampTime(nextS)
    }
}

const syncHistoryState = (nextSelection?: TimingSelection) => {
    const snap = history.current()
    updateDraftFollowingMarker(snap.draft)
    clearPreview()
    canUndo.value = history.canUndo()
    canRedo.value = history.canRedo()
    selection.value = nextSelection ?? { kind: 'flag', anchorId: snap.selectedId }
    updateShiftNow()
}

const commitDraftInternal = (next: TimingDraft, nextSelection?: TimingSelection) => {
    lastFeedback.value = null
    detectError.value = undefined
    const targetId =
        nextSelection?.kind === 'flag'
            ? nextSelection.anchorId
            : (next.anchors[nextSelection?.sectionIndex ?? selectedIndex.value]?.id ??
              selectedAnchorId.value)
    history.commit(next, targetId, selectedAnchorId.value)
    const selected = selection.value
    syncHistoryState(
        nextSelection ??
            (selected.kind === 'barline' && resolveSelectedBarline(next, selected)
                ? selected
                : { kind: 'flag', anchorId: targetId }),
    )
}

const commitDraft = (next: TimingDraft, nextSelection?: TimingSelection) => {
    settleActivePreview('commit')
    commitDraftInternal(next, nextSelection)
}

const commitEdit = (res: TimingEditResult): string | null => {
    if (!res.ok) return failureReasonText(res.reason)
    commitDraft(res.draft, { kind: 'flag', anchorId: res.selectedId })
    return null
}

const applyEditResult = (res: TimingEditResult): boolean => {
    const error = commitEdit(res)
    if (error !== null) showFeedback(error)
    return error === null
}

// Detect, suggestions and Fit
const { analyze, cachedModel, cancelDetect, detectError, isDetecting, progress } =
    useTimingAnalysis(bgmBuffer)
const detectedTiming = shallowRef<DetectedTiming>()
const dismissedSuggestionIds = ref<ReadonlySet<string>>(new Set())
const lastDetectWasForFit = ref(false)

watch(bgmBuffer, (_, previous) => {
    if (snap.value.target === 'detected') snap.value = { ...snap.value, target: 1 }
    stopPreview(true)
    settleActivePreview('cancel')
    activeLoopRange.value = null
    const timeS = previous ? clampTime(draft.value.offset) : openingTimeS(draft.value)
    playheadPosition.value = timeS
    selectDraft({ kind: 'flag', anchorId: anchorIdAt(draft.value, timeS) })
    detectedTiming.value = undefined
    dismissedSuggestionIds.value = new Set()
})

const suggestions = computed(() =>
    detectedTiming.value
        ? buildTimingSuggestions(detectedTiming.value, draft.value, {
              dismissedIds: dismissedSuggestionIds.value,
              hasContent: hasContent.value,
          })
        : [],
)

const withHint = (text: string, hint: string) =>
    text.endsWith('。') ? text + hint : `${text} ${hint}`

const canReplaceAll = computed(
    () => detectedTiming.value && !isTimingDraftEqual(draft.value, detectedTiming.value.draft),
)

const weakRegions = computed(() => cachedModel.value?.result.weak_regions ?? [])

const selectedSectionInWeakRegion = computed(() =>
    isSectionInWeakRegion(
        previewDraft.value,
        previewIndex.value,
        weakRegions.value,
        durationS.value,
    ),
)

const detectErrorMessage = computed(() =>
    detectError.value?.kind === 'load'
        ? i18n.value.commands.timing.loadFailed
        : i18n.value.commands.timing.analyzeFailed,
)

const replaceWithDetected = (next: TimingDraft) => {
    const followStart = canFollowMarker(clampTime(draft.value.offset))
    const timeS = followStart ? clampTime(next.offset) : playheadS.value
    commitDraft(next, { kind: 'flag', anchorId: anchorIdAt(next, timeS) })
    if (followStart) jumpToTime(next.offset)
    if (cachedModel.value?.beatPeakTimes.length && !selectedSectionInWeakRegion.value) {
        const t = i18n.value.commands.timing
        lastFeedback.value = {
            kind: 'hint',
            message: weakRegions.value.length ? t.hintStriped : t.hintDetected,
        }
    }
}

const previewMessage = computed(() =>
    timingPreview.value
        ? previewStatus(
              timingPreview.value,
              draft.value,
              hasContent.value,
              selectedSectionInWeakRegion.value,
          )
        : null,
)

const applyModelDetectResult = (model: CachedTimingModel, unchanged: boolean) => {
    const t = i18n.value.commands.timing
    const previous = detectedTiming.value?.draft
    const detected = mapDetectedTiming(model, durationS.value)
    detectedTiming.value = detected
    dismissedSuggestionIds.value = new Set()

    if (
        !model.result.fallback &&
        unchanged &&
        canAutoReplaceDraftOnDetect(draft.value, hasContent.value, previous) &&
        !isTimingDraftEqual(draft.value, detected.draft)
    ) {
        replaceWithDetected(detected.draft)
    } else if (!suggestions.value.length) {
        showFeedback(
            weakRegions.value.length ? withHint(t.noSuggestions, t.hintStriped) : t.noSuggestions,
        )
    }
}

const runDetect = async (forFitOnly = false) => {
    const buffer = bgmBuffer.value
    if (!buffer || isDetecting.value) return
    if (!inspectorRef.value?.commitPendingField()) return
    settleActivePreview('commit')
    clearPreview()
    lastFeedback.value = null

    const source = draft.value
    const selected = selection.value
    lastDetectWasForFit.value = forFitOnly
    const model = await analyze()
    if (!model || bgmBuffer.value !== buffer) return

    const t = i18n.value.commands.timing
    const reason = model.result.fallback?.reason
    if (
        reason === 'silent' ||
        reason === 'short_audio' ||
        (reason === 'few_beats' && model.beatPeakTimes.length < 2)
    ) {
        showFeedback(forFitOnly ? t.fitNoPeaks : t.detectNoPeaks)
        return
    }
    const unchanged =
        draft.value === source &&
        !hasUncommittedInput.value &&
        !heldEdit.value &&
        !contextMenuReq.value &&
        popup.value?.kind !== 'more' &&
        !timelineRef.value?.isDragging
    if (!forFitOnly) {
        applyModelDetectResult(model, unchanged)
    } else if (unchanged && selection.value === selected) {
        triggerFitPreview(model)
    } else {
        showFeedback(t.fitChanged)
    }
}

const triggerFitPreview = (model: CachedTimingModel) => {
    const preview = previewFitSectionWithModel(
        draft.value,
        selectedIndex.value,
        model,
        durationS.value,
        { lockLaterSections: lockLater.value, hasContent: hasContent.value },
    )
    if (!preview.ok) {
        clearPreview()
        const t = i18n.value.commands.timing
        if (preview.reason === 'noPeaks') showFeedback(t.fitNoPeaks)
        else if (preview.reason === 'offBeat') showFeedback(t.fitOffBeat)
        else showFeedback(failureReasonText(preview.reason))
        return
    }
    showFit({ ...preview, kind: 'fit' })
}

const showFit = (preview: ActiveFitPreview) => {
    // With no edits to audition, keep the fields and markers available.
    if (isTimingDraftEqual(preview.previewDraft, draft.value)) {
        clearPreview()
        lastFeedback.value = previewStatus(
            preview,
            draft.value,
            hasContent.value,
            selectedSectionInWeakRegion.value,
        )
        return
    }
    const index = preview.sectionIndex
    const oldStart = previewTimes.value[previewIndex.value] ?? previewDraft.value.offset
    const opening = !fitPreview.value
    timingPreview.value = preview
    const { startS, endS } = previewSectionRange(index)
    const loop = activeLoopRange.value
    // A one-second step back fits even at a fast tempo. Keep that cue when
    // adjusting the preview, even if Fit moved the marker forward.
    const previous = draft.value.anchors[selectedIndex.value - 1]
    const leadIn = previous ? clamp((previous.meter * 60) / previous.bpm, 1, 4) : Infinity
    if (loop && (loop.endS <= Math.max(oldStart, startS) + 1e-9 || loop.startS >= endS)) {
        activeLoopRange.value = null
        jumpToTime(startS)
    } else if (
        playheadS.value >= endS ||
        (opening && !loop && playheadS.value < oldStart - leadIn - 1e-9)
    ) {
        jumpToTime(loop?.startS ?? startS)
    } else if ((previous || startS < oldStart) && canFollowMarker(oldStart)) {
        playheadPosition.value = clampTime(startS)
    }
}

// A transition in the preview can move the selected marker to a different
// index. Refit from its original position using the time being auditioned.
const editFit = (fit: FitPreview, bpm: number) =>
    planFit(
        draft.value,
        selectedIndex.value,
        previewTimes.value[fit.sectionIndex] ?? fit.previewDraft.offset,
        bpm,
        lockLater.value,
        cachedModel.value?.beatPeakTimes,
        true,
    )

const adjustFit = (fit: ActiveFitPreview, bpm = fit.fittedBpm) => {
    const model = cachedModel.value
    if (!model) return
    const edit = editFit(fit, bpm)
    if (!edit.ok) {
        clearPreview()
        showFeedback(
            edit.reason === 'offBeat'
                ? i18n.value.commands.timing.fitOffBeat
                : failureReasonText(edit.reason),
        )
        return
    }
    const sectionIndex = edit.draft.anchors.findIndex((a) => a.id === edit.selectedId)
    showFit({
        ...fit,
        sectionIndex,
        adjusted: true,
        fittedBpm: bpm,
        previewDraft: edit.draft,
        ...checkFitWithModel(edit.draft, sectionIndex, model, durationS.value, lockLater.value),
    })
}

const setLockLater = (locked: boolean) => {
    if (lockButton.value.disabled || lockLater.value === locked) return
    lockLater.value = locked
    const fit = fitPreview.value
    if (!fit) return
    // Refit against the new constraint unless the author chose an exact factor.
    if (fit.adjusted) adjustFit(fit)
    else if (cachedModel.value) triggerFitPreview(cachedModel.value)
}

const canFit = computed(() => !isDetecting.value && !timingPreview.value)
const onFitAction = () => void runDetect(true)

const onCancelPreview = () => {
    const index = fitPreview.value?.sectionIndex
    const start = index === undefined ? undefined : previewTimes.value[index]
    clearPreview()
    // A selected tick or a loop belongs to the recording, even after Cancel.
    if (index !== undefined && start !== undefined && canFollowMarker(start)) {
        playheadPosition.value = clampTime(previewTimes.value[selectedIndex.value] ?? start)
    }
    restoreDialogFocus(() => root.value)
}

const onUsePreview = () => {
    const preview = timingPreview.value
    if (!preview) return
    if (preview.kind === 'suggestion') {
        onUseSuggestion(preview.suggestion)
        return
    }
    const targetId =
        preview.previewDraft.anchors[preview.sectionIndex]?.id ?? selectedAnchorId.value
    commitDraft(preview.previewDraft, { kind: 'flag', anchorId: targetId })
}

const onReplaceAllSuggestions = () => {
    const detected = detectedTiming.value
    if (!detected || !inspectorRef.value?.commitPendingField()) return
    // Give every replacement fresh IDs so Undo cannot follow an unrelated marker.
    replaceWithDetected(connectSections(detected.events, detected.beatPeaks))
}

const focusSuggestion = (index: number) => {
    dialogEl?.querySelector<HTMLElement>(`[data-timing-suggestion-jump="${index}"]`)?.focus()
}

const afterSuggestion = (index: number) => {
    const count = suggestions.value.length
    if (!count && sectionsOpen.value) {
        closePopup(true, true)
        return
    }
    if (
        count &&
        (sectionsOpen.value || document.activeElement?.closest('[data-timing-suggestion-row]'))
    ) {
        void nextTick(() => {
            focusSuggestion(Math.min(index, count - 1))
        })
    } else restoreDialogFocus(() => root.value)
}

const onSelectSuggestion = (id: string, fromStart = false) => {
    if (!inspectorRef.value?.commitPendingField()) return false
    settleActivePreview('commit')
    const sug = suggestions.value.find((s) => s.id === id)
    if (!sug) return false
    if (sectionsOpen.value) closePopup()
    const edit = useTimingSuggestion(draft.value, sug)
    const sectionIndex = edit.draft.anchors.findIndex((a) => a.id === edit.selectedId)
    const anchorId =
        sug.updatesSectionIndex === undefined ? anchorIdAt(draft.value, sug.timeS) : edit.selectedId
    selectDraft({ kind: 'flag', anchorId })
    timingPreview.value = {
        kind: 'suggestion',
        suggestion: sug,
        previewDraft: edit.draft,
        sectionIndex,
    }
    // Keep the same passage playing when comparing tempos inside a loop.
    const loop = activeLoopRange.value
    const { startS, endS } = previewSectionRange(sectionIndex)
    if (
        fromStart ||
        sug.updatesSectionIndex === undefined ||
        !loop ||
        loop.startS < startS ||
        loop.endS > endS
    )
        jumpToTime(sug.timeS)
    return true
}

const onUseSuggestion = (sug: TimingSuggestion) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const index = suggestions.value.findIndex((s) => s.id === sug.id)
    const current = suggestions.value[index]
    if (!current) return
    const preview = suggested.value
    if (preview?.suggestion.id === current.id) {
        const target = preview.previewDraft.anchors[preview.sectionIndex]
        if (target) commitDraft(preview.previewDraft, { kind: 'flag', anchorId: target.id })
    } else {
        const edit = useTimingSuggestion(draft.value, current)
        commitDraft(edit.draft, { kind: 'flag', anchorId: edit.selectedId })
        if (!isPlaying.value) jumpToTime(previewTimes.value[selectedIndex.value] ?? current.timeS)
    }
    afterSuggestion(index)
}

const dismissSuggestions = (ids: string[]) => {
    dismissedSuggestionIds.value = new Set([...dismissedSuggestionIds.value, ...ids])
    if (suggested.value && ids.includes(suggested.value.suggestion.id)) clearPreview()
}

const onDismissSuggestion = (id: string) => {
    const index = suggestions.value.findIndex((s) => s.id === id)
    if (index < 0) return
    dismissSuggestions([id])
    afterSuggestion(index)
}

// Playback
const player = shallowRef<ReturnType<typeof startBpmPreviewPlayer>>()
const isPlaying = computed(() => !!player.value)
// A picked tick is already a precise target for Add and Start Bar. Any
// subsequent seek or playback replaces it with an ordinary audio time.
const playheadPosition = shallowRef<number | { readonly tickS: number }>(initialTimeS)
const playheadS = computed(() =>
    typeof playheadPosition.value === 'number'
        ? playheadPosition.value
        : playheadPosition.value.tickS,
)
const clicksEnabled = ref(true)
const followEnabled = ref(settings.playFollow)
const speed = ref<TimingPlaybackSpeed>(1)
// Keep the chosen audio times when the grid changes.
const activeLoopRange = shallowRef<TimingLoopRange | null>(null)
const bgmVolume = computed(() => settings.timingBgmVolume)
const clickVolume = computed(() => settings.timingClickVolume)

const previewBpms = computed(() => draftToBpmIntegrals(previewDraft.value))
const previewTimes = computed(() =>
    previewBpms.value.map((bpm) => bpm.y + previewDraft.value.offset),
)
const playheadBeat = computed(() =>
    draftAudioSToBeat(previewDraft.value, playheadS.value, previewTimes.value),
)
const playheadBar = computed(
    () => beatToMeasure(previewBpms.value, Math.max(0, playheadBeat.value)).measure,
)
// Pass one clock to the timeline and readout so each frame skips the rest of the dialog.
const playhead = reactive({
    timeS: playheadS,
    beat: playheadBeat,
    bar: playheadBar,
    onTick: computed(() => typeof playheadPosition.value !== 'number'),
})
const previewBeats = computed(() =>
    generatePreviewBeats(previewBpms.value, previewDraft.value.offset, durationS.value),
)
const playheadLoopRange = computed(() =>
    computeLoopRangeForAnchor(
        previewDraft.value,
        findSectionIndexAtAudioS(previewDraft.value, playheadS.value, previewTimes.value),
        durationS.value,
        playheadS.value,
        previewTimes.value,
    ),
)
const canLoop = computed(() => activeLoopRange.value !== null || playheadLoopRange.value !== null)

let previewFrame = 0
let isScrubbing = false

watch(previewDraft, () => {
    player.value?.rescheduleClicks()
})

const stopPreview = (immediately = false) => {
    cancelAnimationFrame(previewFrame)
    previewFrame = 0
    clearArrowSeek()
    isScrubbing = false
    player.value?.stop(immediately)
    player.value = undefined
}

const syncPreviewClock = () => {
    if (!player.value) return
    if (!isScrubbing && pendingArrowSeekS === undefined) {
        playheadPosition.value = player.value.time()
    }
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

// Adding two bar lengths can put the exclusive end just past the same beat.
const outsideLoop = (timeS: number, loop: TimingLoopRange) =>
    timeS < loop.startS - 1e-9 || timeS >= loop.endS - 1e-9

const startPreviewAt = (timeS: number) => {
    const buffer = bgmBuffer.value
    if (!buffer) return
    stopPreview(true)
    const loop = activeLoopRange.value
    const startOffset = loop && outsideLoop(timeS, loop) ? loop.startS : timeS
    playheadPosition.value = clampTime(startOffset)
    player.value = startBpmPreviewPlayer({
        buffer,
        startTimeS: playheadS.value,
        beats: () => previewBeats.value,
        clicksEnabled: () => clicksEnabled.value,
        bgmVolume: () => bgmVolume.value,
        clickVolume: () => clickVolume.value,
        playbackRate: speed.value,
        loopRange: loop,
        onInterrupted: () => {
            if (player.value) playheadPosition.value = player.value.time()
            stopPreview(true)
            notify(() => i18n.value.commands.timing.playbackStopped)
        },
        onEnded: () => {
            stopPreview(true)
            playheadPosition.value = 0
        },
        onFailure: () => {
            stopPreview(true)
            notify(() => i18n.value.player.startFailed)
        },
    })
    if (tapReturnTimer !== undefined) player.value.setTapMuted(true)
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const togglePlay = () => {
    if (!bgmBuffer.value) return
    if (!player.value && !inspectorRef.value?.commitPendingField()) return
    endTapSession()
    if (player.value) {
        playheadPosition.value = pendingArrowSeekS ?? player.value.time()
        stopPreview(false)
    } else {
        startPreviewAt(playheadS.value)
    }
}

const toggleClicks = () => {
    clicksEnabled.value = !clicksEnabled.value
    player.value?.setVolumes(bgmVolume.value, clickVolume.value)
    player.value?.rescheduleClicks()
}

const onUpdateVolumes = (nextBgmPct: number, nextClickPct: number) => {
    settings.timingBgmVolume = nextBgmPct
    settings.timingClickVolume = nextClickPct
    player.value?.setVolumes(nextBgmPct, nextClickPct)
}

const setLoopRange = (range: TimingLoopRange | null) => {
    activeLoopRange.value = range
    player.value?.setLoopRange(range)
}

// When paused, cue the new loop start. Keep the playhead in place if only the end
// moved and the playhead is still inside the loop.
const cueLoop = (range: TimingLoopRange) => {
    const movedStart = range.startS !== activeLoopRange.value?.startS
    setLoopRange(range)
    if (isPlaying.value) return
    if (movedStart || outsideLoop(playheadS.value, range)) jumpToTime(range.startS)
}

const toggleLoop = () => {
    setLoopRange(activeLoopRange.value ? null : playheadLoopRange.value)
}

const previewSectionRange = (index: number): TimingLoopRange => ({
    startS: Math.max(0, previewTimes.value[index] ?? previewDraft.value.offset),
    endS: Math.min(durationS.value, previewTimes.value[index + 1] ?? durationS.value),
})

const sectionLoop = (index: number) => {
    const range = previewSectionRange(index)
    return range.endS - range.startS >= MIN_LOOP_DURATION_S ? range : null
}

const setSpeed = (nextSpeed: TimingPlaybackSpeed) => {
    if (speed.value === nextSpeed) return
    speed.value = nextSpeed
    endTapSession()
    player.value?.setPlaybackRate(nextSpeed)
}

const cycleSpeed = () => {
    const order: readonly TimingPlaybackSpeed[] = [1, 0.75, 0.5]
    const next = order[(order.indexOf(speed.value) + 1) % order.length] ?? 1
    setSpeed(next)
}

let arrowSeekTimer: ReturnType<typeof setTimeout> | undefined
let pendingArrowSeekS: number | undefined

const clearArrowSeek = () => {
    clearTimeout(arrowSeekTimer)
    arrowSeekTimer = undefined
    pendingArrowSeekS = undefined
}

// Seek on the first repeat, then at most once per interval while the key stays down.
const flushArrowSeek = () => {
    const target = pendingArrowSeekS
    pendingArrowSeekS = undefined
    arrowSeekTimer = undefined
    if (target === undefined || !player.value) return
    player.value.seek(target, activeLoopRange.value)
    arrowSeekTimer = setTimeout(flushArrowSeek, 120)
}

const onSeek = (timeS: number, source?: 'repeat' | 'tick') => {
    endTapSession()
    lastFeedback.value = null
    const target = clampTime(timeS)
    const loop = activeLoopRange.value
    if (loop && outsideLoop(target, loop)) activeLoopRange.value = null
    playheadPosition.value = source === 'tick' && !player.value ? { tickS: target } : target
    if (!player.value) return
    if (source === 'repeat' && loop === activeLoopRange.value) {
        pendingArrowSeekS = playheadS.value
        if (arrowSeekTimer === undefined) flushArrowSeek()
    } else {
        clearArrowSeek()
        player.value.seek(playheadS.value, activeLoopRange.value)
    }
}

const jumpToTime = (timeS: number, source?: 'tick') => {
    onSeek(timeS, source)
    timelineRef.value?.revealTime(timeS)
}

const onScrubStart = (timeS: number) => {
    endTapSession()
    lastFeedback.value = null
    clearArrowSeek()
    isScrubbing = true
    playheadPosition.value = clampTime(timeS)
    player.value?.beginScrub()
}

const onScrubMove = (timeS: number) => {
    playheadPosition.value = clampTime(timeS)
}

const onScrubEnd = (timeS: number) => {
    isScrubbing = false
    onSeek(timeS)
}

// The history cursor stays at the start of the edit until release. Switching
// controls commits it. A late repeat or release belongs to the old control.
type HeldEdit =
    | { kind: 'tap'; result: TapTempoResult }
    | { kind: 'step' }
    | { kind: 'key'; code: string }
    | { kind: 'pointer'; id: number; delta: number }
const heldEdit = shallowRef<HeldEdit>()
const activeNudgeDelta = computed(() =>
    heldEdit.value?.kind === 'pointer' ? heldEdit.value.delta : undefined,
)
const hasHeldEdit = computed(() => !!heldEdit.value && draft.value !== history.current().draft)
const tapSession = createTapTempoSession()
let tapReturnTimer: ReturnType<typeof setTimeout> | undefined
let tapEndTimer: ReturnType<typeof setTimeout> | undefined
let repeatTimer: ReturnType<typeof setTimeout> | undefined

const finishEdit = (mode: 'commit' | 'cancel') => {
    const edit = heldEdit.value
    if (!edit) return false
    heldEdit.value = undefined
    if (edit.kind === 'tap') {
        clearTimeout(tapReturnTimer)
        clearTimeout(tapEndTimer)
        tapReturnTimer = undefined
        tapSession.reset()
        player.value?.setTapMuted(false)
    }
    if (edit.kind === 'pointer') clearTimeout(repeatTimer)
    const base = history.current().draft
    if (draft.value !== base) {
        if (mode === 'commit') {
            commitDraftInternal(draft.value)
            if (edit.kind !== 'tap') reportTimeEdit(base)
        } else {
            if (edit.kind === 'tap') draft.value = base
            else updateDraftFollowingMarker(base)
            updateShiftNow()
        }
    }
    return true
}

const settleActivePreview = (mode: 'commit' | 'cancel') => {
    timelineRef.value?.cancelActiveDrag()
    finishEdit(mode)
}

const settleStep = (mode: 'commit' | 'cancel') =>
    heldEdit.value?.kind === 'step' && finishEdit(mode)

const endTapSession = () => {
    if (heldEdit.value?.kind === 'tap') finishEdit('commit')
}

const onTap = (event: UIEvent) => {
    if (timingPreview.value || timelineRef.value?.isDragging) return
    // Pointer taps count on press. Keep clicks from the keyboard and assistive technology.
    if (event.type === 'click' && event.detail !== 0) return
    if (event instanceof PointerEvent && event.pointerType === 'mouse' && event.button !== 0) return
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return
    if (
        event.type === 'pointerdown' &&
        event instanceof PointerEvent &&
        (event.pointerType !== 'touch' || !keyboardOpen.value)
    ) {
        root.value?.focus({ preventScroll: true })
    }
    if (heldEdit.value?.kind !== 'tap') finishEdit('commit')
    const delayS = Math.max(0, performance.now() - event.timeStamp) / 1000
    const position = player.value?.tapPosition(delayS)
    detectError.value = undefined
    const res = tapSession.tap({
        wallTimeS: event.timeStamp / 1000,
        unwrappedAudioS: position?.unwrapped ?? null,
    })

    if (res.isNewSession) {
        // A gap can start a new session before the timer fires.
        if (hasHeldEdit.value) commitDraftInternal(draft.value)
        if (position) {
            const playingSec = findSectionIndexAtAudioS(draft.value, position.wrapped)
            const target = draft.value.anchors[playingSec]
            if (target) selection.value = { kind: 'flag', anchorId: target.id }
        }
    }

    heldEdit.value = { kind: 'tap', result: res }
    player.value?.setTapMuted(true)
    clearTimeout(tapReturnTimer)
    clearTimeout(tapEndTimer)
    tapReturnTimer = setTimeout(() => {
        tapReturnTimer = undefined
        player.value?.setTapMuted(false)
    }, res.clickReturnDelayS * 1000)
    tapEndTimer = setTimeout(endTapSession, TAP_RESET_GAP_S * 1000)

    if (!res.estimate) return
    const base = history.current().draft
    const bpm = res.estimate.snappedBpm
    if (bpm === base.anchors[selectedIndex.value]?.bpm) draft.value = base
    else {
        const result = setBpm(base, selectedIndex.value, bpm, lockLater.value)
        if (!result.ok) return
        draft.value = result.draft
    }
    scheduleShift()
}

// Section edits
const onSelectIndex = (index: number, shouldJump = true) => {
    if (!inspectorRef.value?.commitPendingField()) return
    if (index === selectedIndex.value && selection.value.kind === 'flag' && !timingPreview.value)
        return
    const target = draft.value.anchors[index]
    if (!target) return
    selectDraft({ kind: 'flag', anchorId: target.id })
    if (shouldJump) {
        const times = getAnchorTimesS(draft.value)
        jumpToTime(times[index] ?? 0)
    }
}

const restoreDialogFocus = (opener?: () => HTMLElement | null | undefined) => {
    void focusAfterRemoval(() => opener?.() ?? root.value)
}

const onSelectSectionFromList = (anchorId: string) => {
    if (!inspectorRef.value?.commitPendingField()) return
    selectDraft({ kind: 'flag', anchorId })
    if (sectionsOpen.value) closePopup()
    // Section rows return to the draft. Waveform labels seek within the preview.
    jumpToTime(previewTimes.value[selectedIndex.value] ?? 0)
}

const selectDraft = (nextSel: TimingSelection) => {
    finishEdit('commit')
    lastFeedback.value = null
    clearPreview()
    selection.value = nextSel
}

const commitBeforeCanvasInteract = (): TimingDraft | null => {
    finishEdit('commit')
    if (inspectorRef.value && !inspectorRef.value.commitPendingField()) return null
    return previewDraft.value
}

// Beat Time can change a BPM outside the inspector, or both sides of a marker.
const reportTimeEdit = (before: TimingDraft) => {
    const index = selectedIndex.value
    const after = draft.value.anchors
    if (index === 0 || before.anchors[index - 1]?.bpm === after[index - 1]?.bpm) return
    const changes: string[] = []
    for (const i of [index - 1, index]) {
        const previous = before.anchors[i]?.bpm
        const bpm = after[i]?.bpm
        if (
            bpm === undefined ||
            previous === undefined ||
            formatSectionBpm(bpm) === formatSectionBpm(previous)
        )
            continue
        const section = interpolateRaw(i18n.value.commands.timing.sectionHeading, String(i + 1))
        changes.push(`${section} (${previewBpm(bpm, previous)})`)
    }
    if (changes.length) showFeedback(changes.join(' · '))
}

const onCommitField = (field: InspectorField, value: number) => {
    const before = draft.value
    const error = commitEdit(editField(field, value))
    if (!error && field === 'time') reportTimeEdit(before)
    return error
}

const onPreviewStep = (field: InspectorField, value: number) => {
    if (timelineRef.value?.isDragging) return false
    if (heldEdit.value?.kind !== 'step') {
        finishEdit('commit')
        heldEdit.value = { kind: 'step' }
    }
    const res = editField(field, value)
    if (!res.ok) return false
    detectError.value = undefined
    updateDraftFollowingMarker(res.draft)
    scheduleShift()
    return true
}

const stepNudge = (deltaMs: number) => {
    detectError.value = undefined
    const res = nudgeSectionByMs(draft.value, selectedIndex.value, deltaMs, lockLater.value)
    if (res.ok) {
        updateDraftFollowingMarker(res.draft)
        scheduleShift()
    } else {
        showFeedback(failureReasonText(res.reason))
    }
}

const startNudge = () => {
    if (timingPreview.value || timelineRef.value?.isDragging) return false
    if (!inspectorRef.value?.commitPendingField()) return false
    finishEdit('commit')
    return true
}

const onNudgePointerDown = (deltaMs: number, event: PointerEvent) => {
    if (event.button !== 0 || !startNudge()) return
    if (event.pointerType !== 'touch' || !keyboardOpen.value) {
        root.value?.focus({ preventScroll: true })
    }
    heldEdit.value = { kind: 'pointer', id: event.pointerId, delta: deltaMs }
    try {
        ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
        // Ignore synthetic pointer capture failure.
    }
    stepNudge(deltaMs)
    const repeat = () => {
        stepNudge(deltaMs)
        repeatTimer = setTimeout(repeat, 65)
    }
    repeatTimer = setTimeout(repeat, 385)
}

const onNudgeRelease = (event: PointerEvent) => {
    const edit = heldEdit.value
    if (edit?.kind === 'pointer' && edit.id === event.pointerId)
        finishEdit(event.type === 'pointercancel' ? 'cancel' : 'commit')
}

const onNudgeClick = (deltaMs: number, event: MouseEvent) => {
    if (event.detail !== 0 || !startNudge()) return
    heldEdit.value = { kind: 'step' }
    stepNudge(deltaMs)
    finishEdit('commit')
}

const beatAtPlayhead = () => {
    if (typeof playheadPosition.value !== 'number')
        return draftAudioSToBeat(draft.value, playheadPosition.value.tickS)
    const bar = resolveSelectedBarline(draft.value, selection.value)
    return snapForBeatEdit({
        draft: draft.value,
        config: snap.value,
        timeS: playheadS.value,
        barlineBeat: bar && Math.abs(playheadS.value - bar.timeS) < 1e-9 ? bar.beat : undefined,
        beatPeakTimes: cachedModel.value?.beatPeakTimes,
    }).beat
}

const placeSection = (
    action: 'add' | 'startBar',
    at?: number | { beat: number; snap: boolean },
) => {
    if (timingPreview.value || !inspectorRef.value?.commitPendingField()) return
    const before = draft.value
    const fromMenu = typeof at === 'object'
    const target = fromMenu ? at.beat : (at ?? beatAtPlayhead())
    const result =
        action === 'add'
            ? addSection(before, target)
            : startBar(before, target, {
                  hasContent: hasContent.value,
                  snap: fromMenu ? at.snap : snap.value.enabled,
              })
    // Start Bar can change the offset. Keep the beat the user picked in the song.
    if (applyEditResult(result) && !fromMenu && !isPlaying.value)
        onSeek(draftBeatToAudioS(before, target))
}

const onDeleteSection = (index = selectedIndex.value) => {
    if (timingPreview.value || !inspectorRef.value?.commitPendingField()) return
    const res = deleteSection(draft.value, index, lockLater.value)
    const deleted = draft.value.anchors[index]
    if (res.ok && deleted) {
        finishEdit('commit')
        selection.value = { kind: 'flag', anchorId: deleted.id }
    }
    applyEditResult(res)
    restoreDialogFocus(() => root.value)
}

const onAlignBarAt = (timeS: number) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const before = draft.value
    const secIdx = findSectionIndexAtAudioS(before, timeS)
    if (applyEditResult(alignBar(before, secIdx, timeS, lockLater.value))) reportTimeEdit(before)
}

const onSetOffsetAt = (timeS: number) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const res = setTime(draft.value, 0, timeS, lockLater.value)
    applyEditResult(res)
}

const scaleEdit = (index: number | undefined, factor: 0.5 | 2) =>
    index === undefined
        ? scaleSong(draft.value, factor, selectedIndex.value)
        : scaleSection(draft.value, index, factor, lockLater.value)

const onScaleBpm = (index: number | undefined, factor: 0.5 | 2) => {
    if (!inspectorRef.value?.commitPendingField()) return
    const fit = fitPreview.value
    if (fit && fit.sectionIndex === index) adjustFit(fit, fit.fittedBpm * factor)
    else if (!timingPreview.value) applyEditResult(scaleEdit(index, factor))
}

const onZoomToSection = () => {
    const start = previewTimes.value[previewIndex.value] ?? previewDraft.value.offset
    const end = previewTimes.value[previewIndex.value + 1] ?? durationS.value
    timelineRef.value?.zoomToRange(start, end)
}

// Timeline gestures
const onPreviewDraft = (next: TimingDraft, nextSel?: TimingSelection) => {
    draft.value = next
    if (nextSel) selection.value = nextSel
    scheduleShift()
}

const onCommitDrag = (next: TimingDraft, nextSel?: TimingSelection) => {
    commitDraft(next, nextSel)
}

const onCancelDrag = (baseDraft: TimingDraft, baseSel: TimingSelection) => {
    draft.value = baseDraft
    selection.value = baseSel
    updateShiftNow()
}

// Undo and redo
const undoLabel = computed(() =>
    timingPreview.value ? i18n.value.commands.timing.cancelPreview : i18n.value.commands.undo.title,
)
const stepHistory = (direction: 'undo' | 'redo') => {
    if (isDetecting.value || timelineRef.value?.cancelActiveDrag()) return
    if (timingPreview.value) {
        if (direction === 'undo') onCancelPreview()
        return
    }
    finishEdit('commit')
    const inspector = inspectorRef.value
    if (!inspector) return
    if (!inspector.commitPendingField()) {
        if (direction === 'undo') inspector.revertPendingField()
        return
    }
    detectError.value = undefined
    lastFeedback.value = null
    if (!history[direction]()) return
    syncHistoryState()
}

// Popups and menus
type PopupKind = 'more' | 'sections' | 'volume' | 'snap' | 'detail'
const popup = shallowRef<
    | { kind: PopupKind; opener?: HTMLElement; initialFocus?: string }
    | { kind: 'context'; request: CanvasContextMenuRequest }
>()
const contextMenuReq = computed(() =>
    popup.value?.kind === 'context' ? popup.value.request : undefined,
)
const sectionsOpen = computed(() => popup.value?.kind === 'sections')

const closePopup = (restoreFocus = true, outsidePointer = false) => {
    const active = popup.value
    if (!active) return false
    popup.value = undefined
    const opener = !outsidePointer && active.kind !== 'context' ? active.opener : undefined
    if (restoreFocus) (opener ?? root.value)?.focus({ preventScroll: true })
    else restoreDialogFocus(() => opener)
    return true
}

const togglePopup = (kind: PopupKind, event: MouseEvent, initialFocus?: string) => {
    if (popup.value?.kind === kind) {
        closePopup(true, event.detail !== 0)
        return
    }
    const opener =
        event.detail === 0 && event.currentTarget instanceof HTMLElement
            ? event.currentTarget
            : undefined
    popup.value = { kind, opener, initialFocus }
}

const toggleSectionsPopup = (event: MouseEvent, review = false) => {
    if (review && (!inspectorRef.value?.commitPendingField() || !suggestions.value.length)) return
    if (form.value === 'two') {
        focusSuggestion(0)
        return
    }
    togglePopup(
        'sections',
        event,
        review ? '[data-timing-suggestion-jump="0"]' : '[aria-current="true"]',
    )
}

const menuShift = (next: TimingDraft) => {
    if (!hasContent.value) return
    const current = {
        store: liveState.value.store,
        bpms: previewBpms.value,
        bgm: { offset: previewDraft.value.offset },
    }
    return shiftStatus(computeTimingShift(current, next))?.message
}

const scaleMenuItems = (group: string, index?: number) => {
    const t = i18n.value.commands.timing
    const fit = fitPreview.value
    const preview = fit?.sectionIndex === index ? fit : null
    return ([0.5, 2] as const).map((factor) => {
        const result = preview
            ? editFit(preview, preview.fittedBpm * factor)
            : scaleEdit(index, factor)
        let description: string | undefined
        if (!result.ok) description = t.scaleLimitHint
        else if (preview) description = previewBpm(preview.fittedBpm * factor, preview.fittedBpm)
        else description = menuShift(result.draft)
        const scale = factor === 2 ? t.sectionDouble : t.sectionHalf
        return {
            key: `${index === undefined ? 'whole' : 'section'}-${factor === 2 ? 'double' : 'half'}`,
            group,
            label:
                index === undefined ? interpolateRaw(t.scaleAllBpms, formatDecimal(factor)) : scale,
            disabled: !result.ok,
            description,
        }
    })
}

const loopItem = (index: number, group: string) => ({
    key: 'section-loop',
    group,
    label: i18n.value.commands.timing.loopSection,
    disabled: !sectionLoop(index),
})

const wholeBeatItem = (index: number, group: string) => {
    const t = i18n.value.commands.timing
    const item = { key: 'section-align', label: t.alignWholeBeat, group }
    const before = draft.value
    const result = alignWholeBeat(before, index, lockLater.value)
    if (!result.ok)
        return {
            ...item,
            disabled: true,
            description: index > 0 ? failureReasonText(result.reason) : undefined,
        }
    const after = result.draft
    const prev = after.anchors[index - 1]
    const cur = after.anchors[index]
    if (!prev || !cur || after === before) return { ...item, disabled: true }

    const heading = interpolateRaw(t.sectionHeading, String(index))
    const tempo = previewBpm(prev.bpm, before.anchors[index - 1]?.bpm)
    const description = [
        interpolateRaw(t.beatShort, formatSectionBeat(cur.beat)),
        `${heading} (${tempo})`,
        formatLaterImpact(before, after, index),
        menuShift(after),
    ]
        .filter(Boolean)
        .join(' · ')
    return { ...item, description }
}

const buildSectionMenuItems = (index: number) => {
    const t = i18n.value.commands.timing
    const group = interpolateRaw(t.sectionHeading, String(index + 1))
    const loop = loopItem(index, group)
    if (timingPreview.value) {
        return fitPreview.value?.sectionIndex === index
            ? [...scaleMenuItems(group, index), loop]
            : [{ ...loop, group: formatTime(previewTimes.value[index] ?? 0) }]
    }
    return [
        ...scaleMenuItems(group, index),
        { key: 'section-fit', group, label: t.fitAction, disabled: !canFit.value },
        wholeBeatItem(index, group),
        loop,
        {
            key: 'section-delete',
            group,
            label: t.deleteSection,
            destructive: true,
            disabled: index <= 0,
        },
    ]
}

const onSectionMenuSelect = (key: string, contextIndex?: number) => {
    const index = contextIndex ?? previewIndex.value
    if (key === 'section-half') onScaleBpm(index, 0.5)
    else if (key === 'section-double') onScaleBpm(index, 2)
    else if (key === 'section-fit') {
        onSelectIndex(index, false)
        onFitAction()
    } else if (key === 'section-align') {
        if (!inspectorRef.value?.commitPendingField()) return
        const before = draft.value
        if (applyEditResult(alignWholeBeat(before, index, lockLater.value))) reportTimeEdit(before)
    } else if (key === 'section-loop') {
        const range = sectionLoop(contextIndex ?? previewIndex.value)
        if (range) cueLoop(range)
    } else if (key === 'section-delete') onDeleteSection(index)
}

const moreMenuItems = computed((): ManagerMenuItem[] => {
    const t = i18n.value.commands.timing
    return [
        ...(suggested.value
            ? [loopItem(previewIndex.value, t.suggestions)]
            : buildSectionMenuItems(previewIndex.value)),
        ...(timingPreview.value
            ? []
            : [
                  { key: 'playhead-start-bar', group: t.atPlayhead, label: t.startBar },
                  { key: 'playhead-align-bar', group: t.atPlayhead, label: t.alignBar },
              ]),
        ...(draft.value.anchors.length > 1 && !timingPreview.value
            ? scaleMenuItems(t.wholeSong)
            : []),
        ...(canReplaceAll.value && !timingPreview.value
            ? [
                  {
                      key: 'whole-replace-all',
                      group: t.wholeSong,
                      label: t.replaceAll,
                      description: t.replaceTimingHint,
                  },
              ]
            : []),
        ...(suggestions.value.length
            ? [{ key: 'whole-dismiss', group: t.wholeSong, label: t.dismissSuggestions }]
            : []),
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
    closePopup(true, !keyboard)
    if (key === 'playhead-start-bar') placeSection('startBar')
    else if (key === 'playhead-align-bar') onAlignBarAt(playheadS.value)
    else if (key === 'whole-half') onScaleBpm(undefined, 0.5)
    else if (key === 'whole-double') onScaleBpm(undefined, 2)
    else if (key === 'whole-replace-all') onReplaceAllSuggestions()
    else if (key === 'whole-dismiss') dismissSuggestions(suggestions.value.map((s) => s.id))
    else if (key === 'view-follow') followEnabled.value = !followEnabled.value
    else if (key === 'view-zoom-section') onZoomToSection()
    else if (key === 'view-whole-song') timelineRef.value?.showWholeSong()
    else onSectionMenuSelect(key)
}

const contextMenuItems = computed((): ManagerMenuItem[] => {
    const target = contextMenuReq.value?.target
    if (!target) return []
    if (target.kind === 'flag') return buildSectionMenuItems(target.index)
    const t = i18n.value.commands.timing
    const group = formatTime(target.timeS)
    const play = { key: 'ctx-play', group, label: t.play, separated: target.kind !== 'playhead' }
    if (target.kind === 'suggestion') {
        return [
            {
                key: 'ctx-sug-use',
                group,
                label: t.useSuggestion,
                disabled: !!timingPreview.value && selectedRowId.value !== target.suggestionId,
            },
            { key: 'ctx-sug-dismiss', group, label: t.dismissSuggestion },
            play,
        ]
    }

    if (target.kind === 'playhead') return [play]

    const beatGroup = formatTime(target.beatTimeS)
    return [
        ...(target.beat > 0 ? [{ key: 'ctx-add', group: beatGroup, label: t.addSection }] : []),
        ...(target.beat > 0 && (target.kind === 'time' || beatGroup !== group)
            ? [{ key: 'ctx-start-bar', group: beatGroup, label: t.startBar }]
            : []),
        ...(target.kind === 'time' ? [{ key: 'ctx-align-bar', group, label: t.alignBar }] : []),
        { key: 'ctx-set-offset', group, label: t.setOffset },
        play,
    ]
})

const onOpenCanvasContextMenu = (req: CanvasContextMenuRequest) => {
    const { target } = req
    if (target.kind === 'flag' && suggested.value && target.index === previewIndex.value) {
        const { id, timeS, bpm } = suggested.value.suggestion
        req = { ...req, target: { kind: 'suggestion', suggestionId: id, timeS, bpm } }
    }
    popup.value = { kind: 'context', request: req }
}

const onContextMenuSelect = (key: string) => {
    const target = contextMenuReq.value?.target
    closePopup()
    if (!target) return

    if (target.kind === 'flag') {
        onSectionMenuSelect(key, target.index)
    } else if (key === 'ctx-play') {
        if (target.kind === 'suggestion') {
            if (!onSelectSuggestion(target.suggestionId, true)) return
        } else jumpToTime(target.timeS)
        if (!isPlaying.value) startPreviewAt(playheadS.value)
    } else if (target.kind === 'suggestion') {
        if (key === 'ctx-sug-dismiss') onDismissSuggestion(target.suggestionId)
        else if (key === 'ctx-sug-use') {
            const sug = suggestions.value.find((s) => s.id === target.suggestionId)
            if (sug) onUseSuggestion(sug)
        }
    } else if (key === 'ctx-add' && target.kind !== 'playhead') placeSection('add', target)
    else if (key === 'ctx-start-bar' && target.kind !== 'playhead') placeSection('startBar', target)
    else if (key === 'ctx-align-bar') onAlignBarAt(target.timeS)
    else if (key === 'ctx-set-offset') onSetOffsetAt(target.timeS)
}

// Status line
const rightStatus = computed<TimingStatusState | null>(() => {
    if (fieldErrorMessage.value) {
        return { kind: 'fieldError', message: fieldErrorMessage.value }
    }
    if (draftErrorMessage.value) {
        return { kind: 'fieldError', message: draftErrorMessage.value }
    }
    return shiftStatus(timingShift.value)
})

const timeHint = computed(() => {
    const t = i18n.value.commands.timing
    if (selectedIndex.value === 0) return t.hintOffset
    const pinned = lockLater.value && selectedIndex.value + 1 < draft.value.anchors.length
    return pinned ? t.hintBetween : t.hintSection
})

const shiftId = computed(() => (rightStatus.value?.kind === 'timingShift' ? warningId : undefined))

const leftStatus = computed<TimingStatusState | null>(() => {
    const t = i18n.value.commands.timing
    if (progress.value) {
        const { phase, fraction } = progress.value
        return {
            kind: 'analyzing',
            message:
                phase === 'fetch'
                    ? t.loading
                    : phase === 'decompress' || phase === 'mel'
                      ? t.preparing
                      : t.analyzing,
            actionLabel: i18n.value.modals.confirm.cancel,
            progressPercent: fraction === undefined ? undefined : Math.round(fraction * 100),
        }
    }
    if (detectError.value) {
        return {
            kind: 'analysisError',
            message: detectErrorMessage.value,
            actionLabel: t.tryAgain,
            severity: 'error',
        }
    }
    if (heldEdit.value?.kind === 'tap') {
        const { estimate, tapCount } = heldEdit.value.result
        const msg =
            estimate && tapCount >= 2
                ? interpolateRaw(
                      t.tapStatus,
                      formatCount(tapCount),
                      formatSectionBpm(estimate.snappedBpm),
                  )
                : t.tapStart
        return { kind: 'tapping', message: msg }
    }
    if (previewMessage.value) return previewMessage.value
    if (inspectorRef.value?.editingTime) return { kind: 'feedback', message: timeHint.value }
    if (lastFeedback.value) return lastFeedback.value
    if (suggestions.value.length) {
        const fallback = detectedTiming.value?.result.fallback
        const count = suggestionCount(suggestions.value.length)
        return {
            kind: 'suggestions',
            message: fallback ? withHint(count, t.fallbackWarning) : count,
            severity: fallback ? 'warning' : undefined,
        }
    }
    if (selectedSectionInWeakRegion.value) {
        return { kind: 'weakRegion', message: t.weakSectionWarning, severity: 'warning' }
    }
    if (selection.value.kind === 'barline') return { kind: 'hint', message: t.hintBarline }
    return { kind: 'hint', message: timeHint.value }
})

// Keep the announcement in sync when a preview closes. Repeated taps and
// drags have their own readouts and would interrupt each other here.
const liveAnnouncement = computed(() => {
    const status = leftStatus.value
    if (!status || status.kind === 'tapping') return ''
    if (status.kind === 'hint' && status === lastFeedback.value) {
        const first = draft.value.anchors[0]
        return first ? `${formatSectionBpm(first.bpm)} BPM. ${status.message}` : status.message
    }
    if (status.kind !== 'hint' && status.kind !== 'feedback') return status.message
    // The time field already has the hint as its accessible description.
    const feedback =
        status.kind === 'feedback' && !inspectorRef.value?.editingTime ? status.message : ''
    if (draft.value !== history.current().draft || hasUncommittedInput.value) return feedback
    const shift = rightStatus.value
    if (shift?.kind !== 'timingShift') return feedback
    return feedback ? `${feedback} · ${shift.message}` : shift.message
})

const onStatusAction = (kind: TimingStatusState['kind']) => {
    if (kind === 'analyzing') cancelDetect()
    else if (kind === 'analysisError') void runDetect(lastDetectWasForFit.value)
    else if (kind === 'fitPreview' || kind === 'suggestionPreview') onUsePreview()
    restoreDialogFocus(() => root.value)
}

// Layout
const form = ref<TimingLayoutForm>('two')
const dialogWidthPx = ref(1152)
const rawSideWidthPx = ref(272)
const maxSideWidthPx = computed(() => Math.max(248, Math.min(384, dialogWidthPx.value - 600)))
const clampSideWidth = (px: number) => Math.max(248, Math.min(maxSideWidthPx.value, px))
const effectiveSideWidthPx = computed(() => clampSideWidth(rawSideWidthPx.value))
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
        h < 30 * rem ? (w >= 26.5 * rem ? 'land' : 'short') : w >= 53 * rem ? 'two' : 'one'

    const isKeyboardShrink =
        lastDialogWidth > 0 &&
        w === lastDialogWidth &&
        h < lastDialogHeight - 60 &&
        isTypingInDialog(dialog)
    if (isKeyboardShrink) {
        keyboardOpen.value = true
        return
    }
    keyboardOpen.value = false
    lastDialogWidth = w
    lastDialogHeight = h
    form.value = next
    if (next === 'two' && sectionsOpen.value) closePopup(true, true)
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
    rawSideWidthPx.value = clampSideWidth(Math.round(sideResizeStart.origin - delta))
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
    if (keyboardOpen.value) setTimeout(measureForm, 0)
}

const onWindowBlur = () => {
    if (heldEdit.value?.kind !== 'tap') finishEdit('commit')
}

const onKeyup = (event: KeyboardEvent) => {
    const edit = heldEdit.value
    if (edit?.kind === 'key' && edit.code === event.code) finishEdit('commit')
}

const hasInvalidInspectorInput = () => {
    if (hasUncommittedInput.value) return true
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
    if (event.detail === 0) return
    if (isInWorkspaceDock(target)) {
        // Clicking a row after opening the list with the keyboard should leave Space ready to play.
        if (popup.value?.kind === 'sections') popup.value.opener = undefined
        return
    }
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
    window.addEventListener('blur', onWindowBlur)
    measureForm()
})

onBeforeUnmount(() => {
    bgmDecodeCheckSeq++
    clearTimeout(shiftTimer)
    finishEdit('cancel')
    stopPreview(true)
    dialogObserver?.disconnect()
    window.visualViewport?.removeEventListener('resize', measureForm)
    dialogEl?.removeEventListener('click', onPointerClick, true)
    dialogEl?.removeEventListener('focusout', onDialogFocusOut)
    dialogEl?.removeEventListener('keydown', onKeydown)
    dialogEl?.removeEventListener('keyup', onKeyup)
    window.removeEventListener('blur', onWindowBlur)
})

// Escape, discard and Apply

const hasChanges = computed(() =>
    pendingDraft.value
        ? !isTimingDraftEqual(pendingDraft.value, initialDraft)
        : isDirty.value || hasUncommittedInput.value,
)
const stopClose = platform.onCloseRequested(() => !hasChanges.value)
onBeforeUnmount(stopClose)

const modalBusy = computed(
    () =>
        !!popup.value ||
        !!timelineRef.value?.isDragging ||
        !!heldEdit.value ||
        hasChanges.value ||
        timingPreview.value !== null ||
        isDetecting.value,
)

const confirmDiscard = async (): Promise<boolean> => {
    if (!hasChanges.value) return true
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
    settleActivePreview('commit')
    stopPreview(true)
    if (!(await confirmDiscard())) return
    cancelDetect()
    emit('close')
}

// Escape cancels one interaction at a time, starting with the innermost popup.
const handleInnerEscape = (): boolean => {
    if (closePopup()) return true
    if (timelineRef.value?.cancelActiveDrag()) return true
    if (inspectorRef.value?.revertPendingField()) return true
    if (finishEdit('cancel')) return true
    if (timingPreview.value) {
        onCancelPreview()
        return true
    }
    if (isDetecting.value) {
        cancelDetect()
        return true
    }
    return false
}

const onModalCancel = () => {
    if (handleInnerEscape()) return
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
    if (!bgmBuffer.value) return
    const target = event.target as HTMLElement | null
    const inInput = !!target?.matches(
        'input:not([type="button"], [type="checkbox"], [type="radio"]), textarea, select',
    )

    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const lower = event.key.toLowerCase()
        if (lower === 'z' || lower === 'y') {
            const redo = lower === 'y' || event.shiftKey
            if (inInput && inspectorRef.value?.hasTextHistory(redo)) return
            event.preventDefault()
            event.stopPropagation()
            stepHistory(redo ? 'redo' : 'undo')
            return
        }
    }

    if (inInput || event.ctrlKey || event.metaKey || event.altKey) return

    const control = target?.matches(
        'button, input, summary, [role="separator"], [role="menuitem"], [role="switch"]',
    )
    if (event.key === 'Enter' && timingPreview.value && !control) {
        event.preventDefault()
        onUsePreview()
        return
    }

    if (event.key === ' ') {
        if (control) return
        event.preventDefault()
        if (!event.repeat) togglePlay()
        return
    }

    const lower = event.key.toLowerCase()
    if (lower === 'j' || lower === 'k') {
        const ticks = cachedModel.value?.beatPeakTimes
        if (!ticks?.length || isScrubbing) return
        event.preventDefault()
        const time = pendingArrowSeekS ?? playheadS.value
        const i = searchSorted(ticks, time)
        const next = lower === 'j' ? i - 1 : ticks[i] === time ? i + 1 : i
        const tick = ticks[next]
        if (tick !== undefined) {
            if (player.value) onSeek(tick, event.repeat ? 'repeat' : undefined)
            else jumpToTime(tick, 'tick')
        }
        return
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (target?.matches('input[type="radio"], input[type="range"]')) {
            return
        }
        event.preventDefault()
        if (isScrubbing) return
        const baseTimeS = pendingArrowSeekS ?? playheadS.value
        const step = event.shiftKey ? 1 : 0.1
        const timeS = baseTimeS + (event.key === 'ArrowLeft' ? -step : step)
        if (player.value) onSeek(timeS, event.repeat ? 'repeat' : undefined)
        else jumpToTime(timeS)
        return
    }

    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (target?.matches('input[type="radio"], input[type="range"]')) {
            return
        }
        event.preventDefault()
        stepSection(event.key === 'ArrowUp' ? -1 : 1)
        return
    }

    // Tabbing to another row leaves the original section selected.
    const row = target?.closest('[data-timing-section-row], [data-timing-suggestion-row]')
    const otherRow = row && !row.hasAttribute('data-selected')

    // Match the comma and period keys by code so nudges work on JIS keyboards.
    if (event.code === 'Comma' || event.code === 'Period') {
        event.preventDefault()
        if (otherRow) return
        const edit = heldEdit.value
        if (event.repeat) {
            if (edit?.kind !== 'key' || edit.code !== event.code) return
        } else {
            if (!startNudge()) return
            heldEdit.value = { kind: 'key', code: event.code }
        }
        const delta = (event.code === 'Comma' ? -1 : 1) * (event.shiftKey ? 10 : 1)
        stepNudge(delta)
        return
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
        if (otherRow) return
        if (suggested.value) {
            event.preventDefault()
            if (!event.repeat) onDismissSuggestion(suggested.value.suggestion.id)
        } else if (
            !timingPreview.value &&
            selection.value.kind === 'flag' &&
            selectedIndex.value > 0
        ) {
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

    if (lower === 't') {
        event.preventDefault()
        if (!event.repeat) onTap(event)
    } else if (lower === 'a') {
        event.preventDefault()
        if (!event.repeat) placeSection('add')
    } else if (lower === 'f') {
        event.preventDefault()
        if (!event.repeat && canFit.value) onFitAction()
    } else if (lower === 'l') {
        event.preventDefault()
        if (!event.repeat) toggleLoop()
    } else if (lower === 'c') {
        event.preventDefault()
        if (!event.repeat) toggleClicks()
    }
}

const onApply = async () => {
    if (timingPreview.value || isDetecting.value) return
    settleActivePreview('commit')
    if (!inspectorRef.value?.commitPendingField()) return
    if (draftError.value || !isDirty.value) return
    stopPreview(true)
    const pending = draft.value
    await nextTick()
    if (!props.isChartCurrent()) {
        await showModal(InfoModal, {
            title: () => i18n.value.commands.timing.apply,
            message: () => i18n.value.commands.timing.chartChanged,
        })
        return
    }
    emit('close', pending)
}

const onChooseAudio = () => {
    void chooseAudio()
}

const canApply = computed(
    () =>
        hasChanges.value &&
        !draftError.value &&
        !fieldErrorMessage.value &&
        !isDetecting.value &&
        !timingPreview.value,
)
const stepper = computed(() => {
    const t = i18n.value.commands.timing
    const reviewing = !!suggested.value
    const index = reviewing
        ? suggestions.value.findIndex((row) => row.id === selectedRowId.value)
        : selectedIndex.value
    const count = reviewing ? suggestions.value.length : draft.value.anchors.length
    const position = formatCount(index + 1)
    const total = formatCount(count)
    const short = `${position}/${total}`
    return {
        index,
        count,
        short,
        label: reviewing
            ? `${t.suggestions} ${short}`
            : interpolateRaw(t.sectionCount, position, total),
        previous: reviewing ? t.previousSuggestion : t.previousSection,
        next: reviewing ? t.nextSuggestion : t.nextSection,
    }
})
const stepSection = (delta: -1 | 1) => {
    const index = stepper.value.index + delta
    if (!suggested.value) {
        onSelectIndex(index)
        return
    }
    const target = suggestions.value[index]
    if (!target || !onSelectSuggestion(target.id)) return
    if (document.activeElement?.closest('[data-timing-suggestion-row]')) focusSuggestion(index)
}
const nudgeSteps = computed(() => (form.value === 'two' ? [-10, -1, 1, 10] : [-1, 1]))
const actionButton = computed(() => [
    'btn btn-secondary relative min-w-0 rounded-full text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1',
    form.value === 'two' ? 'focus-out h-7 flex-1 px-2' : 'h-8 flex-auto px-1.5 whitespace-nowrap',
])
const formatNudgeBtn = (delta: number) => (delta > 0 ? `+${delta}` : `−${Math.abs(delta)}`)

const workspaceGridStyle = computed(() =>
    form.value === 'two' ? { '--timing-side': `${effectiveSideWidthPx.value}px` } : undefined,
)
</script>

<template>
    <BaseModal :title="i18n.commands.timing.title" fill @close="onRequestClose">
        <template #header>
            <div
                class="flex min-w-0 flex-1 items-center justify-between gap-1.5 pl-0.5 min-[28rem]:pl-2"
            >
                <span
                    aria-hidden="true"
                    class="hidden min-w-0 truncate text-lg leading-tight font-bold min-[35rem]:inline"
                >
                    {{ i18n.commands.timing.title }}
                </span>

                <div
                    class="ml-auto flex max-w-full min-w-0 shrink-0 flex-wrap items-center justify-end gap-1 py-1"
                >
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="ghost ghost-band flex size-8 shrink-0 items-center justify-center rounded-full"
                        :aria-label="undoLabel"
                        :title="undoLabel"
                        :disabled="
                            isDetecting ||
                            (!timingPreview && !canUndo && !hasHeldEdit && !hasUncommittedInput)
                        "
                        data-timing-undo
                        @mousedown.prevent
                        @click="stepHistory('undo')"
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
                        :disabled="
                            !canRedo ||
                            hasHeldEdit ||
                            hasUncommittedInput ||
                            isDetecting ||
                            !!timingPreview
                        "
                        data-timing-redo
                        @mousedown.prevent
                        @click="stepHistory('redo')"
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
                        :aria-expanded="popup?.kind === 'more'"
                        :aria-label="i18n.commands.timing.moreActions"
                        :title="i18n.commands.timing.moreActions"
                        data-timing-more
                        @mousedown.prevent
                        @click="togglePopup('more', $event)"
                    >
                        ⋯
                    </button>
                    <!-- Keep the Detect label during analysis to preserve the header width. -->
                    <button
                        v-if="bgmBuffer"
                        v-focus-rescue="() => root"
                        type="button"
                        class="btn btn-secondary h-8 shrink-0 rounded-full px-3 text-sm font-normal max-[23rem]:px-2 max-[23rem]:text-xs"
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
                        class="btn btn-primary h-8 shrink-0 rounded-full px-3 text-sm font-normal max-[23rem]:px-2 max-[23rem]:text-xs"
                        :disabled="!canApply"
                        :aria-describedby="timingPreview ? undefined : shiftId"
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
            role="group"
            :aria-label="i18n.commands.timing.title"
            data-timing-root
            :data-autofocus="bgmBuffer || isDecodingBgm ? '' : undefined"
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
                class="timing-grid relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
                :class="`timing-grid-${form}`"
                :style="workspaceGridStyle"
            >
                <div class="timing-area-transport min-w-0 overflow-hidden">
                    <TimingTransportBar
                        :volume-open="popup?.kind === 'volume'"
                        :snap-open="popup?.kind === 'snap'"
                        :form
                        :is-playing="isPlaying"
                        :clicks-enabled="clicksEnabled"
                        :loop-enabled="activeLoopRange !== null"
                        :can-loop="canLoop"
                        :speed="speed"
                        :snap="snap"
                        :has-detected-beats="!!cachedModel?.beatPeakTimes.length"
                        :bgm-volume="bgmVolume"
                        :click-volume="clickVolume"
                        :playhead
                        :duration-s="durationS"
                        @toggle-play="togglePlay"
                        @toggle-clicks="toggleClicks"
                        @toggle-loop="toggleLoop"
                        @set-speed="setSpeed"
                        @cycle-speed="cycleSpeed"
                        @toggle-snap="snap = { ...snap, enabled: !snap.enabled }"
                        @set-snap-target="
                            (target: SnapTarget) => (snap = { enabled: true, target })
                        "
                        @update-volumes="onUpdateVolumes"
                        @zoom-in="timelineRef?.zoomBy(1.35)"
                        @zoom-out="timelineRef?.zoomBy(1 / 1.35)"
                        @toggle-popup="togglePopup"
                        @close-popup="closePopup"
                    />
                </div>

                <div
                    class="timing-area-canvas min-h-0 min-w-0 overflow-hidden"
                    @pointerdown="onCanvasPointerDown"
                >
                    <TimingTimelineCanvas
                        ref="timelineRef"
                        :buffer="bgmBuffer"
                        :draft="previewDraft"
                        :form="form"
                        :playhead
                        :is-playing="isPlaying"
                        :follow-enabled="followEnabled"
                        :selection="timelineSelection"
                        :loop-range="activeLoopRange"
                        :snap="snap"
                        :lock-later="lockLater"
                        :model="cachedModel"
                        :suggestions="suggestions"
                        :weak-regions="weakRegions"
                        :note-beats="noteBeats"
                        :previewing="!!timingPreview"
                        :context-guide-time-s="contextMenuReq?.target.timeS"
                        :before-interact="commitBeforeCanvasInteract"
                        :can-follow-marker="canFollowMarker"
                        @seek="onSeek"
                        @track-marker="playheadPosition = clampTime($event)"
                        @scrub-start="onScrubStart"
                        @scrub-move="onScrubMove"
                        @scrub-end="onScrubEnd"
                        @select="selectDraft"
                        @select-suggestion="onSelectSuggestion"
                        @preview-draft="onPreviewDraft"
                        @commit-drag="onCommitDrag"
                        @cancel-drag="onCancelDrag"
                        @update-loop-range="cueLoop"
                        @add-section-at-beat="placeSection('add', $event)"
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
                        :max="maxSideWidthPx"
                        @start="onSideResizeStart"
                        @move="onSideResizeMove"
                        @end="onSideResizeEnd"
                        @cancel="onSideResizeCancel"
                        @step="rawSideWidthPx = clampSideWidth(effectiveSideWidthPx - $event)"
                        @set="rawSideWidthPx = $event"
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
                        :shift-id="shiftId"
                        :previewing="!!timingPreview"
                        :draft="draft"
                        :selected-row-id="selectedRowId"
                        :suggestions="suggestions"
                        :lock-button="lockButton"
                        @select-section="onSelectSectionFromList"
                        @add-section="placeSection('add')"
                        @delete-section="onDeleteSection"
                        @select-suggestion="onSelectSuggestion"
                        @use-suggestion="onUseSuggestion"
                        @dismiss-suggestion="onDismissSuggestion"
                        @set-lock-later="setLockLater"
                    />
                </div>

                <div
                    v-if="form === 'two'"
                    class="timing-area-lock flex items-center border-y border-fg/15 bg-modal px-2"
                >
                    <TimingLockButton
                        v-bind="lockButton"
                        data-timing-lock-later
                        @update:locked="setLockLater"
                    />
                </div>

                <!-- `land`, `one`, `short` Section Stepper Row -->
                <div
                    v-if="form !== 'two'"
                    class="timing-area-stepper flex items-center gap-1 bg-modal"
                    :class="[
                        form === 'land'
                            ? 'border-b border-l border-fg/15 px-1.5'
                            : form === 'short'
                              ? 'timing-short-stepper px-1.5'
                              : 'px-2',
                    ]"
                >
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="timing-step-arrow ghost relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-label="stepper.previous"
                        :title="stepper.previous"
                        :disabled="stepper.index <= 0"
                        data-timing-prev-section
                        @mousedown.prevent
                        @click="stepSection(-1)"
                    >
                        <ChevronIcon direction="left" />
                    </button>
                    <button
                        ref="sectionsTrigger"
                        type="button"
                        class="btn btn-secondary @container relative flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-full px-1.5 text-xs tabular-nums before:absolute before:inset-x-0 before:-inset-y-1"
                        aria-haspopup="dialog"
                        :aria-label="stepper.label"
                        :aria-expanded="sectionsOpen"
                        data-timing-sections-toggle
                        @mousedown.prevent
                        @click="toggleSectionsPopup"
                    >
                        <template v-if="suggested">
                            <span class="truncate @max-[5rem]:hidden">{{
                                i18n.commands.timing.suggestions
                            }}</span>
                            <span class="shrink-0">{{ stepper.short }}</span>
                        </template>
                        <template v-else>
                            <span class="truncate @max-[7rem]:hidden">{{ stepper.label }}</span>
                            <span class="truncate @min-[7rem]:hidden">{{ stepper.short }}</span>
                        </template>
                        <ChevronIcon
                            direction="down"
                            class="size-2.5 shrink-0 @max-[4rem]:hidden"
                        />
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        class="timing-step-arrow ghost relative flex size-8 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :aria-label="stepper.next"
                        :title="stepper.next"
                        :disabled="stepper.index >= stepper.count - 1"
                        data-timing-next-section
                        @mousedown.prevent
                        @click="stepSection(1)"
                    >
                        <ChevronIcon direction="right" />
                    </button>

                    <!-- `one` & `short`: inline -1 / +1 ms nudge buttons beside stepper -->
                    <TimingLockButton
                        v-if="form === 'short' && timingPreview"
                        v-bind="lockButton"
                        compact
                        data-timing-lock-later
                        @update:locked="setLockLater"
                    />
                    <template v-else-if="form === 'one' || form === 'short'">
                        <button
                            v-for="delta in nudgeSteps"
                            :key="delta"
                            type="button"
                            class="btn btn-secondary relative h-8 shrink-0 touch-manipulation rounded-full px-1.5 text-xs whitespace-nowrap tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            :class="{ 'is-pressed': activeNudgeDelta === delta }"
                            :disabled="!!timingPreview"
                            :aria-description="timeHint"
                            :data-timing-nudge="delta"
                            @mousedown.prevent
                            @pointerdown="onNudgePointerDown(delta, $event)"
                            @pointerup="onNudgeRelease"
                            @pointercancel="onNudgeRelease"
                            @click="onNudgeClick(delta, $event)"
                        >
                            {{ formatNudgeBtn(delta) }}&nbsp;ms
                        </button>
                    </template>

                    <template v-if="form === 'short' && !timingPreview">
                        <button
                            type="button"
                            class="btn btn-secondary relative h-8 shrink-0 rounded-full px-2 text-xs whitespace-nowrap before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            data-timing-tap
                            @mousedown.prevent
                            @pointerdown="onTap"
                            @click="onTap"
                        >
                            {{ i18n.commands.timing.tap }}
                        </button>
                        <button
                            type="button"
                            class="btn btn-secondary relative h-8 shrink-0 rounded-full px-2 text-xs whitespace-nowrap before:absolute before:-inset-x-0.5 before:-inset-y-1"
                            data-timing-add-section
                            @mousedown.prevent
                            @click="placeSection('add')"
                        >
                            {{ i18n.commands.timing.addSection }}
                        </button>
                    </template>
                </div>

                <fieldset
                    :disabled="!!timingPreview"
                    class="timing-area-fields min-w-0 overflow-hidden bg-modal"
                    :class="form === 'land' && !keyboardOpen && 'border-l border-fg/15'"
                >
                    <TimingInspector
                        ref="inspectorRef"
                        :form="keyboardOpen ? 'short' : form"
                        :draft="previewDraft"
                        :selected-index="previewIndex"
                        :error-id="errorId"
                        :time-hint="timeHint"
                        :apply-field="onCommitField"
                        :settle-step="settleStep"
                        :preview-step="onPreviewStep"
                    />
                </fieldset>

                <div
                    v-if="form === 'two' || form === 'land'"
                    class="timing-area-nudges flex items-center gap-1 bg-modal"
                    :class="form === 'land' ? 'border-l border-fg/15 px-2' : 'px-3'"
                >
                    <button
                        v-for="delta in nudgeSteps"
                        :key="delta"
                        type="button"
                        :aria-label="`${formatNudgeBtn(delta)} ms`"
                        class="btn btn-secondary relative min-w-0 flex-1 touch-manipulation rounded-full px-1 text-xs whitespace-nowrap tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1"
                        :class="[
                            form === 'two' ? 'focus-out h-7' : 'h-8',
                            { 'is-pressed': activeNudgeDelta === delta },
                        ]"
                        :disabled="!!timingPreview"
                        :aria-description="timeHint"
                        :data-timing-nudge="delta"
                        @mousedown.prevent
                        @pointerdown="onNudgePointerDown(delta, $event)"
                        @pointerup="onNudgeRelease"
                        @pointercancel="onNudgeRelease"
                        @click="onNudgeClick(delta, $event)"
                    >
                        {{ formatNudgeBtn(delta)
                        }}<template v-if="form === 'land'">&nbsp;ms</template>
                    </button>
                    <span v-if="form === 'two'" class="shrink-0 pl-0.5 text-xs text-fg/80">ms</span>
                    <TimingLockButton
                        v-else
                        v-bind="lockButton"
                        compact
                        data-timing-lock-later
                        @update:locked="setLockLater"
                    />
                </div>

                <div
                    v-if="form !== 'short'"
                    class="timing-area-actions flex items-center bg-modal"
                    :class="[
                        form === 'two' ? 'gap-1.5 px-3 pb-1' : 'gap-1 px-2',
                        form === 'land' && 'border-l border-fg/15',
                    ]"
                >
                    <button
                        type="button"
                        :class="actionButton"
                        :disabled="!!timingPreview"
                        data-timing-tap
                        @mousedown.prevent
                        @pointerdown="onTap"
                        @click="onTap"
                    >
                        {{ i18n.commands.timing.tap }}
                    </button>
                    <button
                        v-if="form !== 'two'"
                        type="button"
                        :class="actionButton"
                        :disabled="!!timingPreview"
                        data-timing-add-section
                        @mousedown.prevent
                        @click="placeSection('add')"
                    >
                        {{ i18n.commands.timing.addSection }}
                    </button>
                    <button
                        v-focus-rescue="() => root"
                        type="button"
                        :class="actionButton"
                        :disabled="!canFit"
                        data-timing-fit
                        @mousedown.prevent
                        @click="onFitAction"
                    >
                        {{ i18n.commands.timing.fitAction }}
                    </button>
                    <TimingLockButton
                        v-if="form === 'one'"
                        v-bind="lockButton"
                        compact
                        data-timing-lock-later
                        @update:locked="setLockLater"
                    />
                </div>

                <!-- `land` Spacer cell to fill remaining right-column height -->
                <div
                    v-if="form === 'land'"
                    class="timing-area-spacer border-l border-fg/15 bg-modal"
                    aria-hidden="true"
                />

                <div class="timing-area-status min-w-0">
                    <TimingStatusLine
                        :detail-open="popup?.kind === 'detail'"
                        :sections-open
                        :form="form"
                        :left-status="leftStatus"
                        :right-status="rightStatus"
                        :warning-id="warningId"
                        :error-id="errorId"
                        :error-detail="detectError?.detail"
                        :live-announcement="liveAnnouncement"
                        :side-width-px="effectiveSideWidthPx"
                        @action="onStatusAction"
                        @cancel-preview="onCancelPreview"
                        @review-suggestions="toggleSectionsPopup($event, true)"
                        @toggle-popup="togglePopup"
                        @close-popup="closePopup"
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
                v-if="popup?.kind === 'more' && moreTrigger"
                :anchor="moreTrigger"
                :label="i18n.commands.timing.moreActions"
                :items="moreMenuItems"
                @select="onMoreMenuSelect"
                @close="closePopup"
            />

            <!-- Top-layer Compact Sections Popup (`land`, `one`, `short`) -->
            <PopupPanel
                v-if="popup?.kind === 'sections' && sectionsTrigger"
                :initial-focus="popup.initialFocus"
                :anchor="sectionsTrigger"
                :label="i18n.commands.timing.sections"
                panel-class="sm:w-72"
                @close="closePopup"
            >
                <TimingSectionsSheet
                    mode="popup"
                    :shift-id="shiftId"
                    :previewing="!!timingPreview"
                    :draft="draft"
                    :selected-row-id="selectedRowId"
                    :suggestions="suggestions"
                    :lock-button="lockButton"
                    @select-section="onSelectSectionFromList"
                    @add-section="placeSection('add')"
                    @delete-section="onDeleteSection"
                    @select-suggestion="onSelectSuggestion"
                    @use-suggestion="onUseSuggestion"
                    @dismiss-suggestion="onDismissSuggestion"
                    @set-lock-later="setLockLater"
                />
            </PopupPanel>

            <!-- Top-layer Canvas Context Menu -->
            <ManagerMenu
                v-if="contextMenuReq && contextAnchor"
                :anchor="contextAnchor"
                :beside="contextMenuReq.beside"
                :touch="contextMenuReq.touch"
                :label="i18n.commands.timing.title"
                :items="contextMenuItems"
                @select="onContextMenuSelect"
                @close="closePopup"
            />
        </div>
    </BaseModal>
</template>

<style scoped>
[data-timing-root] {
    container-type: size;
}

/* Reserve two lines for feedback. Longer translations can take a third
   line from the canvas without pushing the actions off the screen. */
.timing-grid {
    display: grid;
}

.timing-grid-two {
    grid-template-columns: minmax(0, 1fr) 1px var(--timing-side, 272px);
    grid-template-rows: 3rem minmax(0, 1fr) 2.5rem 6.75rem 2.25rem 2.25rem minmax(
            2.25rem,
            max-content
        );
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
    grid-template-columns: minmax(0, 1fr) clamp(12.75rem, 31%, 15rem);
    grid-template-rows: 2.25rem 5.75rem 2.125rem auto minmax(0, 1fr) minmax(2.25rem, max-content);
    grid-template-areas:
        'transport stepper'
        'canvas    fields'
        'canvas    nudges'
        'canvas    actions'
        'canvas    spacer'
        'status    status';
}

.timing-grid-land .timing-area-actions {
    min-height: 2.125rem;
}

.timing-grid-one {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) 2.5rem 2.5rem minmax(3.5rem, max-content) 2.5rem minmax(
            2.5rem,
            max-content
        );
    grid-template-areas:
        'canvas'
        'transport'
        'stepper'
        'fields'
        'actions'
        'status';
}

.timing-grid-short {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) 2.25rem 2.25rem minmax(3rem, max-content) minmax(
            2.25rem,
            max-content
        );
    grid-template-areas:
        'canvas'
        'transport'
        'stepper'
        'fields'
        'status';
}

/* Make room for the proposed values and any note shift. */
@container (max-height: 19.5rem) {
    .timing-grid-short:has(.timing-area-fields:disabled) {
        grid-template-rows: minmax(0, 1fr) 2.25rem 2.25rem 0 minmax(2.25rem, max-content);
    }
    .timing-grid-land:has(.timing-area-fields:disabled) .timing-area-actions,
    .timing-grid-short .timing-area-fields:disabled {
        display: none;
    }
}

/* Put actions beside nudges to keep the status and preview controls visible. */
@container (max-height: 14.5rem) {
    .timing-grid-land {
        grid-template-rows: 2.125rem minmax(5.25rem, 1fr) 2.125rem minmax(2.125rem, max-content);
        grid-template-areas:
            'transport stepper'
            'canvas    fields'
            'actions   nudges'
            'status    status';
    }

    .timing-grid-land:has(.timing-area-fields:disabled) .timing-area-canvas {
        grid-row-end: 4;
    }
    .timing-grid-land .timing-area-spacer {
        display: none;
    }
}

/* Keep the focused input mounted and all four fields above the on-screen keyboard. */
[data-keyboard] .timing-grid {
    grid-template:
        'canvas' minmax(0, 1fr)
        'fields' minmax(3rem, max-content)
        'status' minmax(2rem, max-content)
        / minmax(0, 1fr);
}

[data-keyboard] .timing-grid > :not(.timing-area-canvas, .timing-area-fields, .timing-area-status) {
    display: none;
}

.timing-short-stepper {
    container-type: inline-size;
}

@container (max-width: 22.99rem) {
    .timing-short-stepper .timing-step-arrow {
        display: none;
    }
}

/* The section list also has Add. */
@container (max-width: 14rem) {
    .timing-short-stepper [data-timing-add-section] {
        display: none;
    }
}

@container (max-width: 16.5rem) {
    .timing-short-stepper button {
        padding-inline: 0.2rem;
    }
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
.timing-area-fields:disabled :deep(.field) {
    opacity: 1;
    background: transparent;
    box-shadow: none;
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
    display: grid;
    grid-area: status;
}
</style>
