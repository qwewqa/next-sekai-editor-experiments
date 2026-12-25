<script setup lang="ts">
import {
    computed,
    nextTick,
    onBeforeUnmount,
    reactive,
    ref,
    useId,
    useTemplateRef,
    watch,
} from 'vue'
import { maxMeter } from '../../../chart/limits'
import { liveState } from '../../../history'
import { i18n } from '../../../i18n'
import BaseModal from '../../../modals/BaseModal.vue'
import ChoiceField from '../../../modals/form/ChoiceField.vue'
import ToggleField from '../../../modals/form/ToggleField.vue'
import { startBpmPreviewPlayer } from '../../../player'
import { defaultTempoDetectAdjustments, mapReaderResultToChart } from '../../../tempoDetect/reader'
import {
    TempoDetectError,
    type AcceptedChangeCandidate,
    type InferenceProgress,
    type MappedTempoChart,
    type ReaderV2ChangeCandidate,
    type ReaderV2Result,
    type ReaderV2WeakRegion,
    type SectionUserEdit,
    type TempoDetectAdjustments,
    type TempoDetectClient,
    type TempoScale,
} from '../../../tempoDetect/types'
import { formatBpm, formatTime } from '../../../utils/format'
import { interpolateRaw } from '../../../utils/interpolate'
import { formatCount } from '../../../utils/size'
import SeverityIcon from '../../SeverityIcon.vue'
import ChevronIcon from '../../workspace/ChevronIcon.vue'
import CloseIcon from '../../workspace/CloseIcon.vue'
import WaitBar from '../../workspace/WaitBar.vue'
import { chooseAudio } from '../bgm/chooseAudio'
import {
    collectBpmEntities,
    isValidDetectedBpm,
    isValidDetectedMeter,
    MAX_DETECTED_BPM,
} from './applyTempoMap'

const emit = defineEmits<{
    close: [mapped?: MappedTempoChart]
}>()

const ids = useId()
const liveBgm = computed(() => liveState.value.bgm)
const bgmBuffer = computed(() => liveBgm.value.buffer)
const isDecodingBgm = computed(() => !!liveBgm.value.meta && !liveBgm.value.buffer)

type ModalPhase = 'idle' | 'running' | 'error' | 'ready'
const phase = ref<ModalPhase>('idle')
const progress = ref<InferenceProgress>({ phase: 'fetch' })
const errorKind = ref<'load' | 'analyze'>('analyze')
const errorDetail = ref<string>()
const isDetailOpen = ref(false)
const result = ref<ReaderV2Result>()
const analyzedBuffer = ref<AudioBuffer>()
const applyButton = useTemplateRef<HTMLButtonElement>('applyButton')
const tryAgainButton = useTemplateRef<HTMLButtonElement>('tryAgainButton')

let client: TempoDetectClient | undefined
let runController: AbortController | undefined

const isRunning = computed(() => phase.value === 'running')

const tempoScale = ref<TempoScale>(1)
const barPhaseOffsetBeats = ref(0)
const singleTempo = ref(false)
const removedIndices = ref<number[]>([])
const sectionOverrides = reactive<Record<number, { bpm?: number; meter?: number }>>({})
const acceptedCandidates = ref<AcceptedChangeCandidate[]>([])
const inputDrafts = reactive<Record<number, { bpm?: string; meter?: string }>>({})

const clearDrafts = () => {
    for (const key of Object.keys(inputDrafts)) Reflect.deleteProperty(inputDrafts, Number(key))
}

const resetAdjustments = () => {
    const defaults = defaultTempoDetectAdjustments()
    tempoScale.value = defaults.tempoScale
    barPhaseOffsetBeats.value = defaults.barPhaseOffsetBeats
    singleTempo.value = defaults.singleTempo
    removedIndices.value = []
    acceptedCandidates.value = []
    for (const key of Object.keys(sectionOverrides))
        Reflect.deleteProperty(sectionOverrides, Number(key))
    clearDrafts()
}

const tempoScaleOptions = computed<(readonly [string, TempoScale])[]>(() => [
    ['0.5×', 0.5],
    ['1×', 1],
    ['2×', 2],
])

const firstSectionMeter = computed(() => {
    const first = result.value?.sections[0]
    if (!first) return 4
    const parsed = Number.parseInt(first.beats_per_bar, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 4
})

const barPhaseOptions = computed<(readonly [string, number])[]>(() => {
    const meter = firstSectionMeter.value
    const candidates = result.value?.sections[0]?.bar_phase_candidates ?? []
    const order: number[] = []
    for (const candidate of candidates) {
        const shift = ((Math.round(candidate.offset_beats) % meter) + meter) % meter
        if (!order.includes(shift)) order.push(shift)
    }
    if (meter >= 2) {
        const halfBar = Math.floor(meter / 2)
        if (!order.includes(halfBar)) order.push(halfBar)
    }
    for (let shift = 0; shift < meter; shift++) {
        if (!order.includes(shift)) order.push(shift)
    }
    order.sort((a, b) => a - b)
    return order.map((shift) => [
        interpolateRaw(i18n.value.commands.detectBpm.beatNumber, shift + 1),
        shift,
    ])
})

const adjustments = computed<TempoDetectAdjustments>(() => {
    const edits: SectionUserEdit[] = []
    const touched = new Set<number>([
        ...removedIndices.value,
        ...Object.keys(sectionOverrides).map(Number),
    ])
    for (const index of [...touched].sort((a, b) => a - b)) {
        const override = sectionOverrides[index]
        const removed = removedIndices.value.includes(index)
        edits.push({
            index,
            ...(override?.bpm !== undefined ? { bpm: override.bpm } : {}),
            ...(override?.meter !== undefined ? { meter: override.meter } : {}),
            ...(removed ? { removed: true } : {}),
        })
    }
    return {
        tempoScale: tempoScale.value,
        barPhaseOffsetBeats: barPhaseOffsetBeats.value,
        singleTempo: singleTempo.value,
        sectionEdits: edits,
        acceptedCandidates: acceptedCandidates.value,
    }
})

const mapped = computed<MappedTempoChart | undefined>(() => {
    if (!result.value || !analyzedBuffer.value) return
    return mapReaderResultToChart(result.value, adjustments.value, analyzedBuffer.value.duration)
})

const unacceptedCandidates = computed<readonly ReaderV2ChangeCandidate[]>(() => {
    if (!result.value || singleTempo.value) return []
    return result.value.change_candidates.filter(
        (candidate) =>
            !candidate.accepted &&
            !acceptedCandidates.value.some((added) => Math.abs(added.t_s - candidate.t_s) <= 0.25),
    )
})

const weakRegions = computed<readonly ReaderV2WeakRegion[]>(() => result.value?.weak_regions ?? [])

// Validation over visible section rows (strictly enforces BPM [1, 10000] and Meter (0, maxMeter]).
const bpmInvalidIndices = computed(() => {
    const invalid = new Set<number>()
    const sections = mapped.value?.sections ?? []
    sections.forEach((section, index) => {
        const draft = inputDrafts[index]?.bpm
        const value = draft === undefined ? section.bpm : Number(draft)
        if (draft === '' || !isValidDetectedBpm(value)) invalid.add(index)
    })
    return invalid
})

const meterInvalidIndices = computed(() => {
    const invalid = new Set<number>()
    const sections = mapped.value?.sections ?? []
    sections.forEach((section, index) => {
        const draft = inputDrafts[index]?.meter
        const value = draft === undefined ? section.meter : Number(draft)
        if (draft === '' || !isValidDetectedMeter(value)) invalid.add(index)
    })
    return invalid
})

const validationError = computed(() => {
    if (bpmInvalidIndices.value.size > 0)
        return interpolateRaw(i18n.value.commands.detectBpm.invalidBpm, MAX_DETECTED_BPM)
    if (meterInvalidIndices.value.size > 0)
        return interpolateRaw(i18n.value.commands.detectBpm.invalidMeter, maxMeter)
    return undefined
})

const bpmSummaryText = computed(() => {
    const sections = mapped.value?.sections ?? []
    if (!sections.length) return ''
    const values = sections.map((section) => section.bpm)
    const min = Math.min(...values)
    const max = Math.max(...values)
    const unit = i18n.value.modals.form.bpm.label
    if (Math.abs(max - min) < 0.05) return `${formatBpm(min)} ${unit}`
    return `${formatBpm(min)}–${formatBpm(max)} ${unit}`
})

const offsetSummaryText = computed(() => {
    if (!mapped.value) return ''
    const ms = Math.round(mapped.value.offset * 1000)
    const sign = ms > 0 ? '+' : ''
    return `${sign}${formatCount(ms)} ms`
})

const offsetLineText = computed(() =>
    interpolateRaw(
        i18n.value.modals.form.choiceLine,
        i18n.value.commands.detectBpm.offset,
        offsetSummaryText.value,
    ),
)

const existingBpmCount = computed(() => collectBpmEntities(liveState.value).length)
const hasNonDefaultInitialBpm = computed(() => {
    const entities = collectBpmEntities(liveState.value)
    if (entities.length !== 1) return entities.length > 1
    const first = entities[0]
    return !!first && (first.bpm !== 60 || first.meter !== 4 || liveState.value.bgm.offset !== 0)
})
const hasExistingNotes = computed(() => liveState.value.store.slides.note.size > 0)

const overwriteWarningText = computed(() => {
    const hasBpms = existingBpmCount.value > 1 || hasNonDefaultInitialBpm.value
    const hasNotes = hasExistingNotes.value
    if (hasBpms && hasNotes)
        return interpolateRaw(
            i18n.value.commands.detectBpm.overwriteBpmsAndNotes,
            existingBpmCount.value,
        )
    if (hasBpms)
        return interpolateRaw(i18n.value.commands.detectBpm.overwriteBpms, existingBpmCount.value)
    if (hasNotes) return i18n.value.commands.detectBpm.overwriteNotes
    return undefined
})

const statusText = computed(() => {
    switch (progress.value.phase) {
        case 'fetch':
            return i18n.value.commands.detectBpm.loading
        case 'decompress':
            return i18n.value.commands.detectBpm.preparing
        case 'mel':
        case 'infer':
        case 'decode':
            return i18n.value.commands.detectBpm.analyzing
    }
})

const progressPercent = computed(() => {
    if (
        progress.value.phase === 'decompress' ||
        progress.value.fraction === undefined ||
        progress.value.fraction <= 0
    )
        return undefined
    return Math.round(Math.max(0, Math.min(1, progress.value.fraction)) * 100)
})

const changeKindLabel = (kind: string | null) => {
    if (kind === null) return undefined
    switch (kind) {
        case 'restart':
        case 'gap':
            return i18n.value.commands.detectBpm.changeRestart
        case 'ramp':
            return i18n.value.commands.detectBpm.changeRamp
        case 'meter':
        case 'odd_bar':
            return i18n.value.commands.detectBpm.changeMeter
        default:
            return undefined
    }
}

const weakReasonLabel = (reason: ReaderV2WeakRegion['reason']) => {
    switch (reason) {
        case 'quiet_passage':
            return i18n.value.commands.detectBpm.weakQuiet
        case 'carried_grid':
        case 'low_beat_salience':
            return i18n.value.commands.detectBpm.weakCarried
    }
}

// Click-track preview audio state (shares Play's managed context via startBpmPreviewPlayer).
const isPreviewPlaying = ref(false)
const previewTimeS = ref(0)
const clicksEnabled = ref(true)
let previewPlayer: ReturnType<typeof startBpmPreviewPlayer> | undefined
let previewFrame = 0

const stopPreview = (immediately = false) => {
    cancelAnimationFrame(previewFrame)
    previewFrame = 0
    if (previewPlayer) {
        previewPlayer.stop(immediately)
        previewPlayer = undefined
    }
    isPreviewPlaying.value = false
}

const syncPreviewClock = () => {
    if (!previewPlayer || !isPreviewPlaying.value) return
    previewTimeS.value = previewPlayer.time()
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const startPreviewAt = (timeS: number) => {
    const buffer = analyzedBuffer.value
    if (!buffer || !mapped.value) return
    stopPreview(true)
    const clamped = Math.max(0, Math.min(buffer.duration, timeS))
    previewTimeS.value = clamped
    isPreviewPlaying.value = true
    previewPlayer = startBpmPreviewPlayer({
        buffer,
        startTimeS: clamped,
        beats: () => mapped.value?.previewBeats ?? [],
        clicksEnabled: () => clicksEnabled.value,
        onEnded: () => {
            stopPreview(true)
            previewTimeS.value = 0
        },
        onFailure: () => {
            stopPreview(true)
        },
    })
    previewFrame = requestAnimationFrame(syncPreviewClock)
}

const togglePreview = () => {
    if (isPreviewPlaying.value) {
        if (previewPlayer) previewTimeS.value = previewPlayer.time()
        stopPreview()
    } else {
        startPreviewAt(previewTimeS.value)
    }
}

const toggleClicks = () => {
    clicksEnabled.value = !clicksEnabled.value
    previewPlayer?.rescheduleClicks()
}

const onScrubInput = (event: Event) => {
    const value = Number((event.target as HTMLInputElement).value)
    if (!Number.isFinite(value)) return
    previewTimeS.value = value
    if (isPreviewPlaying.value) startPreviewAt(value)
}

const jumpToTime = (timeS: number) => {
    startPreviewAt(timeS)
}

watch(
    () => mapped.value?.previewBeats,
    () => {
        previewPlayer?.rescheduleClicks()
    },
)

watch([tempoScale, singleTempo], () => {
    clearDrafts()
})

const bpmDisplayValue = (index: number, bpm: number) => inputDrafts[index]?.bpm ?? formatBpm(bpm)

const meterDisplayValue = (index: number, meter: number) =>
    inputDrafts[index]?.meter ?? String(meter)

const resolveSectionTarget = (visibleIndex: number) => {
    const sections = mapped.value?.sections ?? []
    const visible = sections[visibleIndex]
    const rawSections = result.value?.sections ?? []
    if (!visible || !rawSections.length) return undefined

    if (singleTempo.value) return { kind: 'original' as const, index: 0 }

    const candIdx = acceptedCandidates.value.findIndex(
        (candidate) => Math.abs(candidate.t_s - visible.startTimeS) <= 0.1,
    )
    if (candIdx !== -1) return { kind: 'candidate' as const, index: candIdx }

    let closestIdx = -1
    let closestDiff = Number.POSITIVE_INFINITY
    rawSections.forEach((sec, idx) => {
        if (removedIndices.value.includes(idx)) return
        const diff = Math.abs(sec.start_s - visible.startTimeS)
        if (diff < closestDiff) {
            closestDiff = diff
            closestIdx = idx
        }
    })
    if (closestIdx !== -1) return { kind: 'original' as const, index: closestIdx }
    return undefined
}

const onBpmInput = (index: number, event: Event) => {
    const text = (event.target as HTMLInputElement).value
    inputDrafts[index] = { ...inputDrafts[index], bpm: text }
    const parsed = Number(text)
    if (text === '' || !isValidDetectedBpm(parsed)) return
    const unscaled = parsed / tempoScale.value
    const target = resolveSectionTarget(index)
    if (!target) return
    if (target.kind === 'candidate') {
        acceptedCandidates.value = acceptedCandidates.value.map((candidate, idx) =>
            idx === target.index ? { ...candidate, new_bpm: unscaled } : candidate,
        )
    } else {
        sectionOverrides[target.index] = { ...sectionOverrides[target.index], bpm: unscaled }
    }
}

const onMeterInput = (index: number, event: Event) => {
    const text = (event.target as HTMLInputElement).value
    inputDrafts[index] = { ...inputDrafts[index], meter: text }
    const parsed = Number(text)
    if (text === '' || !isValidDetectedMeter(parsed)) return
    const target = resolveSectionTarget(index)
    if (!target) return
    if (target.kind === 'candidate') {
        acceptedCandidates.value = acceptedCandidates.value.map((candidate, idx) =>
            idx === target.index ? { ...candidate, meter: parsed } : candidate,
        )
    } else {
        sectionOverrides[target.index] = { ...sectionOverrides[target.index], meter: parsed }
    }
}

const onRemoveSection = (index: number) => {
    if (index <= 0) return
    const target = resolveSectionTarget(index)
    if (!target) return
    if (target.kind === 'candidate') {
        acceptedCandidates.value = acceptedCandidates.value.filter((_, idx) => idx !== target.index)
    } else if (target.index > 0 && !removedIndices.value.includes(target.index)) {
        removedIndices.value = [...removedIndices.value, target.index]
    }
    clearDrafts()
}

const onAddCandidate = (candidate: ReaderV2ChangeCandidate) => {
    acceptedCandidates.value = [
        ...acceptedCandidates.value,
        { t_s: candidate.t_s, new_bpm: candidate.new_bpm },
    ]
    clearDrafts()
}

const runDetection = async (buffer: AudioBuffer) => {
    runController?.abort()
    stopPreview(true)
    const controller = new AbortController()
    runController = controller
    phase.value = 'running'
    progress.value = { phase: 'fetch', fraction: 0 }
    errorDetail.value = undefined
    isDetailOpen.value = false
    analyzedBuffer.value = buffer

    try {
        if (!client) {
            const { createTempoDetectClient } =
                await import('../../../tempoDetect/inference/client')
            if (controller.signal.aborted) return
            client = createTempoDetectClient()
        }
        const output = await client.detect(buffer, {
            signal: controller.signal,
            onProgress: (next) => {
                if (!controller.signal.aborted) progress.value = next
            },
        })
        if (controller.signal.aborted) return
        result.value = output.result
        resetAdjustments()
        previewTimeS.value = 0
        phase.value = 'ready'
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
            errorKind.value = 'load'
        } else {
            errorKind.value = 'analyze'
        }
        errorDetail.value = error instanceof Error ? error.message : String(error)
        phase.value = 'error'
    } finally {
        if (runController === controller) runController = undefined
    }
}

watch(phase, async (next, prev) => {
    if (prev !== 'running') return
    if (next !== 'ready' && next !== 'error') return
    await nextTick()
    const target = next === 'ready' ? applyButton.value : tryAgainButton.value
    target?.focus()
})

watch(
    bgmBuffer,
    (buffer) => {
        if (buffer && buffer !== analyzedBuffer.value) {
            void runDetection(buffer)
        } else if (!buffer) {
            runController?.abort()
            stopPreview(true)
            analyzedBuffer.value = undefined
            result.value = undefined
            phase.value = 'idle'
        }
    },
    { immediate: true },
)

const onChooseAudio = () => {
    void chooseAudio()
}

const onTryAgain = () => {
    if (bgmBuffer.value) void runDetection(bgmBuffer.value)
}

const onCancelRun = () => {
    runController?.abort()
    stopPreview(true)
    emit('close')
}

const onClose = () => {
    runController?.abort()
    stopPreview(true)
    emit('close')
}

const onApply = () => {
    if (!mapped.value || validationError.value) return
    stopPreview(true)
    emit('close', mapped.value)
}

onBeforeUnmount(() => {
    runController?.abort()
    stopPreview(true)
    client?.dispose()
    client = undefined
})
</script>

<template>
    <BaseModal :title="i18n.commands.detectBpm.dialogTitle" @close="onClose">
        <div
            :data-modal-busy="isRunning || undefined"
            class="flex flex-col gap-4"
            @modalcancel="onCancelRun"
        >
            <!-- State 1: No BGM or BGM still decoding -->
            <template v-if="phase === 'idle'">
                <div v-if="isDecodingBgm" class="flex flex-col gap-2">
                    <span :id="`${ids}-decoding`" role="status">{{
                        i18n.commands.bgm.modal.decoding
                    }}</span>
                    <WaitBar :labelledby="`${ids}-decoding`" />
                </div>
                <div v-else class="flex flex-col items-start gap-3">
                    <p class="text-fg/80">{{ i18n.commands.detectBpm.noBgm }}</p>
                    <button
                        type="button"
                        class="btn btn-primary h-9 max-w-full min-w-24 rounded-full px-4"
                        data-autofocus
                        @click="onChooseAudio"
                    >
                        {{ i18n.notice.chooseAudio }}
                    </button>
                </div>
            </template>

            <!-- State 2: Detecting -->
            <div v-else-if="phase === 'running'" class="flex flex-col gap-2">
                <span :id="`${ids}-status`" role="status">{{ statusText }}</span>
                <WaitBar :value="progressPercent" :labelledby="`${ids}-status`" />
            </div>

            <!-- State 3: Error / Offline -->
            <div v-else-if="phase === 'error'" class="flex flex-col gap-3">
                <div class="flex items-start gap-2" role="status">
                    <SeverityIcon severity="error" class="mt-0.5 size-4" />
                    <span>{{
                        errorKind === 'load'
                            ? i18n.commands.detectBpm.loadFailed
                            : i18n.commands.detectBpm.analyzeFailed
                    }}</span>
                </div>
                <details
                    v-if="errorDetail"
                    class="max-h-32 max-w-full overflow-auto text-sm wrap-break-word"
                    @toggle="isDetailOpen = ($event.target as HTMLDetailsElement).open"
                >
                    <summary
                        class="focus-ring flex h-8 w-fit list-none items-center gap-2 rounded-full pr-3 [&::-webkit-details-marker]:hidden"
                    >
                        <ChevronIcon :direction="isDetailOpen ? 'down' : 'right'" />
                        {{ i18n.preview.errorDetails }}
                    </summary>
                    <p class="whitespace-break-spaces">{{ errorDetail }}</p>
                </details>
            </div>

            <!-- State 4: Review & Adjust -->
            <template v-else-if="phase === 'ready' && result && mapped && analyzedBuffer">
                <!-- Low confidence / fallback warning -->
                <div
                    v-if="result.fallback !== null || result.confidence < 0.55"
                    class="flex items-start gap-2 rounded-xl border border-fg/15 p-3 text-sm"
                    role="status"
                >
                    <SeverityIcon severity="warning" class="mt-0.5 size-4" />
                    <span>{{
                        result.fallback !== null
                            ? i18n.commands.detectBpm.fallbackWarning
                            : i18n.commands.detectBpm.uncertainWarning
                    }}</span>
                </div>

                <!-- Summary & Click-Track Preview -->
                <div class="flex flex-col gap-3 rounded-xl border border-fg/15 p-3">
                    <div class="flex flex-wrap items-baseline justify-between gap-2">
                        <span class="text-base font-bold tabular-nums">{{ bpmSummaryText }}</span>
                        <span class="text-sm text-fg/80 tabular-nums">
                            {{ offsetLineText }}
                        </span>
                    </div>

                    <div class="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            class="btn btn-secondary flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm"
                            :aria-label="
                                isPreviewPlaying
                                    ? i18n.commands.detectBpm.stop
                                    : i18n.commands.detectBpm.play
                            "
                            @click="togglePreview"
                        >
                            <svg
                                v-if="!isPreviewPlaying"
                                class="size-3.5 fill-current"
                                viewBox="0 0 16 16"
                                aria-hidden="true"
                            >
                                <path d="M4 2.5v11l9-5.5-9-5.5Z" />
                            </svg>
                            <svg
                                v-else
                                class="size-3.5 fill-current"
                                viewBox="0 0 16 16"
                                aria-hidden="true"
                            >
                                <rect x="3" y="3" width="10" height="10" rx="1.5" />
                            </svg>
                            <span>{{
                                isPreviewPlaying
                                    ? i18n.commands.detectBpm.stop
                                    : i18n.commands.detectBpm.play
                            }}</span>
                        </button>

                        <input
                            type="range"
                            class="detect-bpm-range focus-edge min-w-28 flex-1"
                            :aria-label="i18n.commands.detectBpm.preview"
                            :min="0"
                            :max="analyzedBuffer.duration"
                            :step="0.05"
                            :value="previewTimeS"
                            @input="onScrubInput"
                        />

                        <span class="shrink-0 text-xs text-fg/80 tabular-nums">
                            {{ formatTime(previewTimeS) }} /
                            {{ formatTime(analyzedBuffer.duration) }}
                        </span>

                        <button
                            type="button"
                            class="btn btn-secondary btn-toggle h-9 shrink-0 rounded-full px-3 text-sm"
                            :aria-pressed="clicksEnabled"
                            @click="toggleClicks"
                        >
                            {{ i18n.commands.detectBpm.clicks }}
                        </button>
                    </div>
                </div>

                <!-- Always-visible quick adjustments -->
                <div class="flex flex-col gap-3">
                    <ChoiceField
                        v-model="tempoScale"
                        :label="i18n.commands.detectBpm.tempoScale"
                        :options="tempoScaleOptions"
                    />
                    <ChoiceField
                        v-model="barPhaseOffsetBeats"
                        :label="i18n.commands.detectBpm.barPhase"
                        :options="barPhaseOptions"
                    />
                    <ToggleField
                        v-if="result.sections.length > 1"
                        v-model="singleTempo"
                        :label="i18n.commands.detectBpm.singleTempo"
                    />
                </div>

                <!-- Sections Table -->
                <div class="flex flex-col gap-2">
                    <h3 class="text-sm font-bold">{{ i18n.commands.detectBpm.sections }}</h3>
                    <div
                        class="grid items-center gap-2 text-xs font-bold text-fg/80"
                        :class="
                            mapped.sections.length > 1 && !singleTempo
                                ? 'grid-cols-[minmax(4.25rem,auto)_minmax(5rem,1fr)_minmax(4.5rem,0.8fr)_2rem]'
                                : 'grid-cols-[minmax(4.25rem,auto)_minmax(5rem,1fr)_minmax(4.5rem,0.8fr)]'
                        "
                    >
                        <span class="px-2">{{ i18n.commands.detectBpm.time }}</span>
                        <span class="px-1">{{ i18n.modals.form.bpm.label }}</span>
                        <span class="px-1">{{ i18n.modals.form.meter.label }}</span>
                        <span
                            v-if="mapped.sections.length > 1 && !singleTempo"
                            aria-hidden="true"
                        />
                    </div>
                    <div class="flex flex-col gap-1">
                        <div
                            v-for="(section, index) in mapped.sections"
                            :key="index"
                            class="grid items-center gap-2"
                            :class="
                                mapped.sections.length > 1 && !singleTempo
                                    ? 'grid-cols-[minmax(4.25rem,auto)_minmax(5rem,1fr)_minmax(4.5rem,0.8fr)_2rem]'
                                    : 'grid-cols-[minmax(4.25rem,auto)_minmax(5rem,1fr)_minmax(4.5rem,0.8fr)]'
                            "
                        >
                            <div class="flex min-w-0 items-center gap-1">
                                <button
                                    type="button"
                                    class="ghost h-8 shrink-0 rounded-full px-2 text-xs tabular-nums"
                                    @click="jumpToTime(section.startTimeS)"
                                >
                                    {{ formatTime(section.startTimeS) }}
                                </button>
                                <span
                                    v-if="changeKindLabel(section.changeKind)"
                                    class="truncate rounded-full bg-fg/8 px-2 py-0.5 text-xs text-fg/80"
                                >
                                    {{ changeKindLabel(section.changeKind) }}
                                </span>
                                <SeverityIcon
                                    v-if="section.confidence < 0.55"
                                    severity="warning"
                                    class="size-3.5"
                                />
                            </div>
                            <input
                                type="number"
                                step="any"
                                min="1"
                                :max="MAX_DETECTED_BPM"
                                class="field h-8 w-full min-w-0 rounded-full px-3 text-sm tabular-nums"
                                :aria-label="i18n.modals.form.bpm.label"
                                :aria-invalid="bpmInvalidIndices.has(index) || undefined"
                                :value="bpmDisplayValue(index, section.bpm)"
                                @input="onBpmInput(index, $event)"
                            />
                            <input
                                type="number"
                                step="any"
                                :min="Number.EPSILON"
                                :max="maxMeter"
                                class="field h-8 w-full min-w-0 rounded-full px-3 text-sm tabular-nums"
                                :aria-label="i18n.modals.form.meter.label"
                                :aria-invalid="meterInvalidIndices.has(index) || undefined"
                                :value="meterDisplayValue(index, section.meter)"
                                @input="onMeterInput(index, $event)"
                            />
                            <button
                                v-if="index > 0 && !singleTempo"
                                type="button"
                                class="ghost focus-out flex size-8 items-center justify-center rounded-full"
                                :aria-label="i18n.commands.detectBpm.removeChange"
                                :title="i18n.commands.detectBpm.removeChange"
                                @click="onRemoveSection(index)"
                            >
                                <CloseIcon class="size-3.5" />
                            </button>
                            <span
                                v-else-if="mapped.sections.length > 1 && !singleTempo"
                                aria-hidden="true"
                            />
                        </div>
                    </div>
                    <p v-if="validationError" role="alert" class="text-sm text-danger">
                        {{ validationError }}
                    </p>
                </div>

                <!-- Possible Tempo Changes (unmounted when empty) -->
                <div v-if="unacceptedCandidates.length > 0" class="flex flex-col gap-2">
                    <h3 class="text-sm font-bold">
                        {{ i18n.commands.detectBpm.possibleChanges }}
                    </h3>
                    <div class="flex flex-col gap-1">
                        <div
                            v-for="(candidate, idx) in unacceptedCandidates"
                            :key="idx"
                            class="flex items-center justify-between gap-2 rounded-full px-1 py-0.5"
                        >
                            <div class="flex min-w-0 items-center gap-2">
                                <button
                                    type="button"
                                    class="ghost h-8 shrink-0 rounded-full px-2 text-xs tabular-nums"
                                    @click="jumpToTime(candidate.t_s)"
                                >
                                    {{ formatTime(candidate.t_s) }}
                                </button>
                                <span class="truncate text-sm text-fg/80 tabular-nums">
                                    {{ formatBpm(candidate.old_bpm) }} →
                                    {{ formatBpm(candidate.new_bpm) }}
                                    {{ i18n.modals.form.bpm.label }}
                                </span>
                            </div>
                            <button
                                type="button"
                                class="btn btn-secondary h-8 shrink-0 rounded-full px-3 text-sm"
                                @click="onAddCandidate(candidate)"
                            >
                                {{ i18n.commands.detectBpm.addChange }}
                            </button>
                        </div>
                    </div>
                </div>

                <!-- Uncertain Passages (unmounted when empty) -->
                <div v-if="weakRegions.length > 0" class="flex flex-col gap-2">
                    <h3 class="text-sm font-bold">
                        {{ i18n.commands.detectBpm.uncertainRegions }}
                    </h3>
                    <div class="flex flex-col gap-1">
                        <button
                            v-for="(region, idx) in weakRegions"
                            :key="idx"
                            type="button"
                            class="ghost flex h-8 items-center justify-between gap-2 rounded-full px-2.5 text-left text-sm"
                            @click="jumpToTime(region.start_s)"
                        >
                            <span class="shrink-0 text-xs tabular-nums">
                                {{ formatTime(region.start_s) }}–{{ formatTime(region.end_s) }}
                            </span>
                            <span class="truncate text-xs text-fg/80">
                                {{ weakReasonLabel(region.reason) }}
                            </span>
                        </button>
                    </div>
                </div>

                <!-- Overwrite warning -->
                <div
                    v-if="overwriteWarningText"
                    class="flex items-start gap-2 border-t border-fg/15 pt-3 text-sm text-fg/80"
                >
                    <SeverityIcon severity="warning" class="mt-0.5 size-4" />
                    <span>{{ overwriteWarningText }}</span>
                </div>
            </template>
        </div>

        <template v-if="phase !== 'idle'" #footer>
            <button
                type="button"
                class="btn btn-secondary h-9 max-w-full min-w-24 truncate rounded-full px-4"
                @click="onCancelRun"
            >
                {{ i18n.modals.confirm.cancel }}
            </button>
            <button
                v-if="phase === 'error'"
                ref="tryAgainButton"
                type="button"
                class="btn btn-primary h-9 max-w-full min-w-24 truncate rounded-full px-4"
                data-autofocus
                @click="onTryAgain"
            >
                {{ i18n.commands.detectBpm.tryAgain }}
            </button>
            <button
                v-else-if="phase === 'ready'"
                ref="applyButton"
                type="button"
                class="btn btn-primary h-9 max-w-full min-w-24 truncate rounded-full px-4"
                data-autofocus
                :disabled="!!validationError"
                @click="onApply"
            >
                {{ i18n.commands.detectBpm.apply }}
            </button>
        </template>
    </BaseModal>
</template>

<style scoped>
@reference '../../../index.css';

.detect-bpm-range {
    appearance: none;
    background: transparent;
    height: 2rem;
    @apply rounded-full;
}

.detect-bpm-range::-webkit-slider-runnable-track {
    @apply h-1.5 rounded-full bg-recess shadow-track;
}

.detect-bpm-range::-moz-range-track {
    @apply h-1.5 rounded-full bg-recess shadow-track;
}

.detect-bpm-range::-webkit-slider-thumb {
    @apply -mt-1.25 size-4 rounded-full bg-knob shadow-md transition-ink;
    appearance: none;
}

.detect-bpm-range::-moz-range-thumb {
    @apply size-4 rounded-full border-0 bg-knob shadow-md transition-ink;
}

@media (hover: hover) and (pointer: fine) {
    .detect-bpm-range:hover::-webkit-slider-thumb {
        @apply ring-2 ring-fg/20;
    }

    .detect-bpm-range:hover::-moz-range-thumb {
        @apply ring-2 ring-fg/20;
    }
}

.detect-bpm-range:active::-webkit-slider-thumb {
    @apply bg-press;
}

.detect-bpm-range:active::-moz-range-thumb {
    @apply bg-press;
}
</style>
