<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue'
import { maxMeter } from '../../chart/limits'
import { i18n } from '../../i18n'
import { formatBpm } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { formatCount } from '../../utils/size'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import {
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
    parseDecimalInput,
    type ScaleEligibility,
    type TapTempoEstimate,
} from './core'
import type { FitSectionSummary, TimingAnchor, TimingDraft } from './types'

const props = defineProps<{
    mode: 'side' | 'dock'
    draft: TimingDraft
    selectedIndex: number
    canDelete: boolean
    canSplit: boolean
    hasCachedModel: boolean
    sectionHalfEligibility: ScaleEligibility
    sectionDoubleEligibility: ScaleEligibility
    wholeHalfEligibility: ScaleEligibility
    wholeDoubleEligibility: ScaleEligibility
    fitSummary?: FitSectionSummary | null
    tapEstimate?: TapTempoEstimate | null
    sectionsOpen?: boolean
    disabled?: boolean
}>()

const emit = defineEmits<{
    selectIndex: [index: number]
    commitOffsetMs: [offsetMs: number]
    commitBpm: [bpm: number]
    commitMeter: [meter: number]
    nudgeStep: [deltaMs: number]
    nudgeCommit: []
    nudgeCancel: []
    split: []
    deleteFlag: []
    tap: []
    snapToOnset: []
    scaleSection: [factor: 0.5 | 2]
    scaleWholeSong: [factor: 0.5 | 2]
    shiftPhase: [deltaBeats: number]
    fitSection: []
    jumpToTime: [timeS: number]
    toggleSections: []
    'update:hasUncommitted': [value: boolean]
    'update:overflowOpen': [value: boolean]
}>()

const anchor = computed<TimingAnchor | undefined>(() => props.draft.anchors[props.selectedIndex])
const isFirstFlag = computed(() => props.selectedIndex === 0)
const isSingleFlag = computed(() => props.draft.anchors.length === 1)
const isInteriorFlag = computed(
    () => props.draft.anchors.length > 1 && props.selectedIndex < props.draft.anchors.length - 1,
)

const formatOffsetDisplay = (offsetS: number): string => {
    const ms = Number((offsetS * 1000).toPrecision(12))
    return Number.isInteger(ms) ? String(ms) : String(Math.round(ms * 100) / 100)
}

const offsetInput = useTemplateRef<HTMLInputElement>('offsetInput')
const bpmInput = useTemplateRef<HTMLInputElement>('bpmInput')
const meterInput = useTemplateRef<HTMLInputElement>('meterInput')

const offsetText = ref('')
const bpmText = ref('')
const meterText = ref('')

// Track explicit user edits so blurring an unedited input never truncates full-precision values.
const offsetEdited = ref(false)
const bpmEdited = ref(false)
const meterEdited = ref(false)

const offsetInvalid = ref(false)
const bpmInvalid = ref(false)
const meterInvalid = ref(false)

const syncFromDraft = () => {
    const cur = anchor.value
    if (!offsetEdited.value) {
        offsetText.value = formatOffsetDisplay(props.draft.offset)
        offsetInvalid.value = false
    }
    if (cur && !bpmEdited.value) {
        bpmText.value = formatBpm(cur.bpm)
        bpmInvalid.value = false
    }
    if (cur && !meterEdited.value) {
        meterText.value = String(cur.meter)
        meterInvalid.value = false
    }
}

watch([() => props.draft, () => props.selectedIndex], syncFromDraft, { immediate: true })

const resetEditFlags = () => {
    offsetEdited.value = false
    bpmEdited.value = false
    meterEdited.value = false
    offsetInvalid.value = false
    bpmInvalid.value = false
    meterInvalid.value = false
    syncFromDraft()
}

watch(
    () => props.selectedIndex,
    () => {
        resetEditFlags()
    },
)

const onOffsetInput = (event: Event) => {
    offsetText.value = (event.target as HTMLInputElement).value
    offsetEdited.value = true
    offsetInvalid.value = false
}

const onBpmInput = (event: Event) => {
    bpmText.value = (event.target as HTMLInputElement).value
    bpmEdited.value = true
    bpmInvalid.value = false
}

const onMeterInput = (event: Event) => {
    meterText.value = (event.target as HTMLInputElement).value
    meterEdited.value = true
    meterInvalid.value = false
}

const commitOffset = (): boolean => {
    if (!offsetEdited.value) return true
    const parsed = parseDecimalInput(offsetText.value)
    if (parsed === null) {
        offsetInvalid.value = true
        return false
    }
    offsetInvalid.value = false
    offsetEdited.value = false
    emit('commitOffsetMs', parsed)
    return true
}

const commitBpm = (): boolean => {
    if (!bpmEdited.value) return true
    const parsed = parseDecimalInput(bpmText.value)
    if (parsed === null || !isValidTimingBpm(parsed)) {
        bpmInvalid.value = true
        return false
    }
    bpmInvalid.value = false
    bpmEdited.value = false
    emit('commitBpm', parsed)
    return true
}

const commitMeter = (): boolean => {
    if (!meterEdited.value) return true
    const parsed = parseDecimalInput(meterText.value)
    if (parsed === null || !isValidTimingMeter(parsed)) {
        meterInvalid.value = true
        return false
    }
    meterInvalid.value = false
    meterEdited.value = false
    emit('commitMeter', parsed)
    return true
}

const commitPendingField = (): boolean => {
    const okOffset = commitOffset()
    const okBpm = commitBpm()
    const okMeter = commitMeter()
    return okOffset && okBpm && okMeter
}

const revertPendingField = (): boolean => {
    const active = document.activeElement
    const hasPending =
        offsetEdited.value ||
        bpmEdited.value ||
        meterEdited.value ||
        offsetInvalid.value ||
        bpmInvalid.value ||
        meterInvalid.value
    if (!hasPending) {
        if (
            active === offsetInput.value ||
            active === bpmInput.value ||
            active === meterInput.value
        ) {
            ;(active as HTMLElement).blur()
            return true
        }
        return false
    }
    resetEditFlags()
    if (active instanceof HTMLElement) active.blur()
    return true
}

const hasUncommitted = computed(() => offsetEdited.value || bpmEdited.value || meterEdited.value)
const hasUncommittedText = (): boolean => hasUncommitted.value

watch(
    hasUncommitted,
    (value) => {
        emit('update:hasUncommitted', value)
    },
    { immediate: true },
)

const onFieldEnter = (field: 'offset' | 'bpm' | 'meter', event: KeyboardEvent) => {
    event.preventDefault()
    const ok = field === 'offset' ? commitOffset() : field === 'bpm' ? commitBpm() : commitMeter()
    if (ok && event.target instanceof HTMLElement) event.target.blur()
}

const onFieldEscape = (event: KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    revertPendingField()
}

// Explicit ± button for iOS decimal keypads (which lack a minus key).
const toggleOffsetSign = () => {
    if (props.disabled) return
    if (offsetEdited.value) {
        const parsed = parseDecimalInput(offsetText.value)
        if (parsed !== null) {
            offsetText.value = formatOffsetDisplay(-parsed / 1000)
            offsetEdited.value = false
            offsetInvalid.value = false
            emit('commitOffsetMs', parsed === 0 ? 0 : -parsed)
            return
        }
        offsetText.value = offsetText.value.startsWith('-')
            ? offsetText.value.slice(1)
            : `-${offsetText.value}`
        return
    }
    const currentMs = Number((props.draft.offset * 1000).toPrecision(15))
    emit('commitOffsetMs', currentMs === 0 ? 0 : -currentMs)
}

const validationMessage = computed(() => {
    if (offsetInvalid.value) return i18n.value.commands.timing.invalidOffset
    if (bpmInvalid.value)
        return interpolateRaw(i18n.value.commands.timing.invalidBpm, MAX_TIMING_BPM)
    if (meterInvalid.value) return interpolateRaw(i18n.value.commands.timing.invalidMeter, maxMeter)
    return undefined
})

const scaleReasonText = (eligibility: ScaleEligibility): string | undefined => {
    if (eligibility.allowed) return undefined
    switch (eligibility.reason) {
        case 'has_entities':
            return i18n.value.commands.timing.scaleDisabledEntities
        case 'non_integer_beat':
            return i18n.value.commands.timing.scaleDisabledBeats
        case 'beat_limit':
        case 'bpm_limit':
            return i18n.value.commands.timing.scaleDisabledLimits
    }
}

// --- Hold-to-repeat nudge buttons (pointerdown + keyboard detail === 0) ---
let repeatDelayTimer: ReturnType<typeof setTimeout> | undefined
let repeatIntervalTimer: ReturnType<typeof setInterval> | undefined
let activeNudgePointerId: number | undefined
const activeNudgeDelta = ref<number | undefined>()

const stopNudgeHold = (outcome: 'commit' | 'cancel' | 'none') => {
    clearTimeout(repeatDelayTimer)
    clearInterval(repeatIntervalTimer)
    repeatDelayTimer = undefined
    repeatIntervalTimer = undefined
    const wasActive = activeNudgeDelta.value !== undefined
    activeNudgePointerId = undefined
    activeNudgeDelta.value = undefined
    if (!wasActive) return
    if (outcome === 'commit') emit('nudgeCommit')
    else if (outcome === 'cancel') emit('nudgeCancel')
}

const onNudgePointerDown = (deltaMs: number, event: PointerEvent) => {
    if (props.disabled) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (!commitPendingField()) return
    stopNudgeHold('none')
    activeNudgePointerId = event.pointerId
    activeNudgeDelta.value = deltaMs
    try {
        ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
        // Synthetic pointer events may not support capture.
    }
    emit('nudgeStep', deltaMs)
    repeatDelayTimer = setTimeout(() => {
        repeatIntervalTimer = setInterval(() => {
            emit('nudgeStep', deltaMs)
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
    if (props.disabled) return
    // Keyboard / VoiceOver activation triggers click with detail === 0.
    if (event.detail !== 0) return
    if (!commitPendingField()) return
    emit('nudgeStep', deltaMs)
    emit('nudgeCommit')
}

const onTapPointerDown = (event: PointerEvent) => {
    if (props.disabled) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (!commitPendingField()) return
    emit('tap')
}

const onTapClick = (event: MouseEvent) => {
    if (props.disabled || event.detail !== 0) return
    if (!commitPendingField()) return
    emit('tap')
}

// --- Overflow (⋯) Menu ---
const overflowOpen = ref(false)
const overflowWrap = useTemplateRef<HTMLDivElement>('overflowWrap')

const closeOverflow = (): boolean => {
    if (!overflowOpen.value) return false
    overflowOpen.value = false
    return true
}

const onWindowPointerDown = (event: PointerEvent) => {
    if (!overflowOpen.value) return
    if (
        overflowWrap.value &&
        event.target instanceof Node &&
        overflowWrap.value.contains(event.target)
    )
        return
    overflowOpen.value = false
}

watch(
    overflowOpen,
    (open) => {
        emit('update:overflowOpen', open)
        if (open) window.addEventListener('pointerdown', onWindowPointerDown, true)
        else window.removeEventListener('pointerdown', onWindowPointerDown, true)
    },
    { immediate: true },
)

const runOverflowAction = (action: () => void) => {
    overflowOpen.value = false
    if (!commitPendingField()) return
    action()
}

onBeforeUnmount(() => {
    stopNudgeHold('cancel')
    emit('update:hasUncommitted', false)
    emit('update:overflowOpen', false)
    window.removeEventListener('pointerdown', onWindowPointerDown, true)
})

const flagLabel = computed(() =>
    interpolateRaw(i18n.value.commands.timing.flag, props.selectedIndex + 1),
)
const beatLabel = computed(() => {
    const beat = anchor.value?.beat ?? 0
    return interpolateRaw(i18n.value.commands.timing.beatShort, formatBpm(beat + 1))
})
const summaryLine = computed(() => {
    if (!anchor.value) return ''
    return `${flagLabel.value} · ${beatLabel.value} · ${formatBpm(anchor.value.bpm)}`
})

const fitButtonLabel = computed(() =>
    isInteriorFlag.value ? i18n.value.commands.timing.checkFit : i18n.value.commands.timing.fit,
)

const fitMedianText = computed(() => {
    const s = props.fitSummary
    if (s?.medianErrorMs == null) return undefined
    return interpolateRaw(i18n.value.commands.timing.fitSummary, s.medianErrorMs.toFixed(1))
})

const fitWorstText = computed(() => {
    const s = props.fitSummary
    if (!s?.showWorstError || s.worstErrorMs === null) return undefined
    return interpolateRaw(i18n.value.commands.timing.fitWorst, s.worstErrorMs.toFixed(1))
})

const tapStatusText = computed(() => {
    const est = props.tapEstimate
    if (!est || est.tapCount < 2) return undefined
    return interpolateRaw(
        i18n.value.commands.timing.tapHint,
        formatCount(est.tapCount),
        est.sigmaMs.toFixed(1),
    )
})

const nudgeSteps = [-10, -1, 1, 10] as const
const formatNudgeSide = (delta: number) =>
    delta > 0 ? `+${delta}\u00a0ms` : `−${Math.abs(delta)}\u00a0ms`
const formatNudgeDock = (delta: number) => (delta > 0 ? `+${delta}` : `−${Math.abs(delta)}`)

defineExpose({
    commitPendingField,
    revertPendingField,
    hasUncommittedText,
    closeOverflow,
})
</script>

<template>
    <!-- SIDE INSPECTOR (`two` desktop / `land` phone landscape) -->
    <div
        v-if="mode === 'side'"
        class="flex flex-col gap-3 p-3 text-sm"
        data-timing-inspector="side"
    >
        <!-- Flag stepper header -->
        <div class="flex items-center justify-between gap-1">
            <button
                type="button"
                class="ghost flex size-8 shrink-0 items-center justify-center rounded-full"
                :aria-label="i18n.commands.timing.previousFlag"
                :title="i18n.commands.timing.previousFlag"
                :disabled="disabled || selectedIndex <= 0"
                data-timing-prev-flag
                @mousedown.prevent
                @click="commitPendingField() && emit('selectIndex', selectedIndex - 1)"
            >
                <ChevronIcon direction="left" />
            </button>
            <div class="flex min-w-0 flex-1 flex-col items-center text-center">
                <span class="truncate font-bold text-fg tabular-nums" data-timing-flag-heading>
                    {{ flagLabel }}
                </span>
                <span class="truncate text-xs text-fg/80 tabular-nums">
                    {{ beatLabel }}
                </span>
            </div>
            <button
                type="button"
                class="ghost flex size-8 shrink-0 items-center justify-center rounded-full"
                :aria-label="i18n.commands.timing.nextFlag"
                :title="i18n.commands.timing.nextFlag"
                :disabled="disabled || selectedIndex >= draft.anchors.length - 1"
                data-timing-next-flag
                @mousedown.prevent
                @click="commitPendingField() && emit('selectIndex', selectedIndex + 1)"
            >
                <ChevronIcon direction="right" />
            </button>
        </div>

        <!-- Offset (Flag 0 only) -->
        <div v-if="isFirstFlag" class="flex flex-col gap-1">
            <div class="flex items-center justify-between gap-2">
                <label class="text-xs font-bold text-fg/80" for="timing-offset-side">
                    {{ i18n.commands.bgm.modal.offset }}
                </label>
                <button
                    type="button"
                    class="ghost h-6 rounded-full px-2 text-xs"
                    :disabled="disabled"
                    data-timing-snap-onset
                    @mousedown.prevent
                    @click="commitPendingField() && emit('snapToOnset')"
                >
                    {{ i18n.commands.timing.snapToOnset }}
                </button>
            </div>
            <div class="flex items-center gap-1.5">
                <button
                    type="button"
                    class="btn btn-secondary flex size-9 shrink-0 items-center justify-center rounded-full text-base"
                    :aria-label="i18n.commands.timing.toggleSign"
                    :title="i18n.commands.timing.toggleSign"
                    :disabled="disabled"
                    data-timing-offset-sign
                    @mousedown.prevent
                    @click="toggleOffsetSign"
                >
                    ±
                </button>
                <input
                    id="timing-offset-side"
                    ref="offsetInput"
                    type="text"
                    inputmode="decimal"
                    class="field h-9 min-w-0 flex-1 rounded-full px-3 text-base tabular-nums"
                    :value="offsetText"
                    :aria-invalid="offsetInvalid || undefined"
                    :disabled="disabled"
                    data-timing-offset-input
                    @input="onOffsetInput"
                    @blur="commitOffset"
                    @keydown.enter="onFieldEnter('offset', $event)"
                    @keydown.esc="onFieldEscape"
                />
            </div>
        </div>

        <!-- BPM & Meter inputs -->
        <div class="grid grid-cols-[minmax(0,1.35fr)_minmax(0,0.85fr)] gap-2">
            <div class="flex flex-col gap-1">
                <label class="text-xs font-bold text-fg/80" for="timing-bpm-side">
                    {{ i18n.modals.form.bpm.label }}
                </label>
                <input
                    id="timing-bpm-side"
                    ref="bpmInput"
                    type="text"
                    inputmode="decimal"
                    class="field h-9 min-w-0 rounded-full px-3 text-base tabular-nums"
                    :value="bpmText"
                    :aria-invalid="bpmInvalid || undefined"
                    :disabled="disabled"
                    data-timing-bpm-input
                    @input="onBpmInput"
                    @blur="commitBpm"
                    @keydown.enter="onFieldEnter('bpm', $event)"
                    @keydown.esc="onFieldEscape"
                />
            </div>
            <div class="flex flex-col gap-1">
                <label class="text-xs font-bold text-fg/80" for="timing-meter-side">
                    {{ i18n.modals.form.meter.label }}
                </label>
                <input
                    id="timing-meter-side"
                    ref="meterInput"
                    type="text"
                    inputmode="decimal"
                    class="field h-9 min-w-0 rounded-full px-3 text-base tabular-nums"
                    :value="meterText"
                    :aria-invalid="meterInvalid || undefined"
                    :disabled="disabled"
                    data-timing-meter-input
                    @input="onMeterInput"
                    @blur="commitMeter"
                    @keydown.enter="onFieldEnter('meter', $event)"
                    @keydown.esc="onFieldEscape"
                />
            </div>
        </div>

        <p v-if="validationMessage" role="alert" class="text-xs text-danger" data-timing-error>
            {{ validationMessage }}
        </p>

        <!-- Fine directional nudges (ALL flags, never snap) -->
        <div
            class="grid grid-cols-4 gap-1"
            role="group"
            :aria-label="isFirstFlag ? i18n.commands.bgm.modal.offset : flagLabel"
        >
            <button
                v-for="delta in nudgeSteps"
                :key="delta"
                type="button"
                class="btn btn-secondary h-8 touch-manipulation rounded-full px-0.5 text-xs whitespace-nowrap tabular-nums"
                :class="{ 'is-pressed': activeNudgeDelta === delta }"
                :disabled="disabled"
                :data-timing-nudge="delta"
                @mousedown.prevent
                @pointerdown="onNudgePointerDown(delta, $event)"
                @pointerup="onNudgePointerUp"
                @pointercancel="onNudgePointerCancel"
                @blur="stopNudgeHold('commit')"
                @click="onNudgeClick(delta, $event)"
            >
                {{ formatNudgeSide(delta) }}
            </button>
        </div>

        <!-- Quick actions: 0.5×, 2×, Fit/Check Fit, ⋯ overflow -->
        <div class="flex flex-wrap items-center gap-1.5">
            <button
                type="button"
                class="btn btn-secondary h-8 rounded-full px-2.5 text-xs tabular-nums"
                :disabled="disabled || !sectionHalfEligibility.allowed"
                :title="scaleReasonText(sectionHalfEligibility)"
                data-timing-half
                @mousedown.prevent
                @click="commitPendingField() && emit('scaleSection', 0.5)"
            >
                0.5×
            </button>
            <button
                type="button"
                class="btn btn-secondary h-8 rounded-full px-2.5 text-xs tabular-nums"
                :disabled="disabled || !sectionDoubleEligibility.allowed"
                :title="scaleReasonText(sectionDoubleEligibility)"
                data-timing-double
                @mousedown.prevent
                @click="commitPendingField() && emit('scaleSection', 2)"
            >
                2×
            </button>
            <button
                type="button"
                class="btn btn-secondary h-8 flex-1 rounded-full px-2.5 text-xs"
                :disabled="disabled || !hasCachedModel"
                data-timing-fit
                @mousedown.prevent
                @click="commitPendingField() && emit('fitSection')"
            >
                {{ fitButtonLabel }}
            </button>
            <div ref="overflowWrap" class="relative">
                <button
                    type="button"
                    class="btn btn-secondary flex size-8 items-center justify-center rounded-full text-sm"
                    aria-haspopup="menu"
                    :aria-expanded="overflowOpen"
                    :aria-label="i18n.commands.timing.moreActions"
                    :title="i18n.commands.timing.moreActions"
                    :disabled="disabled"
                    data-timing-more
                    @mousedown.prevent
                    @click="overflowOpen = !overflowOpen"
                >
                    ⋯
                </button>
                <div
                    v-if="overflowOpen"
                    role="menu"
                    class="popup-surface absolute right-0 z-40 mt-1 flex min-w-48 flex-col p-1"
                    data-timing-more-menu
                >
                    <button
                        v-if="!isFirstFlag"
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        @click="runOverflowAction(() => emit('snapToOnset'))"
                    >
                        {{ i18n.commands.timing.snapToOnset }}
                    </button>
                    <template v-if="isSingleFlag">
                        <button
                            type="button"
                            role="menuitem"
                            class="popup-item"
                            data-timing-phase="-1"
                            @click="runOverflowAction(() => emit('shiftPhase', -1))"
                        >
                            {{ i18n.commands.timing.phaseMinus1 }}
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            class="popup-item"
                            data-timing-phase="1"
                            @click="runOverflowAction(() => emit('shiftPhase', 1))"
                        >
                            {{ i18n.commands.timing.phasePlus1 }}
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            class="popup-item"
                            data-timing-phase="2"
                            @click="runOverflowAction(() => emit('shiftPhase', 2))"
                        >
                            {{ i18n.commands.timing.phasePlus2 }}
                        </button>
                        <div class="popup-separator" />
                    </template>
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!wholeHalfEligibility.allowed"
                        :title="scaleReasonText(wholeHalfEligibility)"
                        data-timing-whole-half
                        @click="runOverflowAction(() => emit('scaleWholeSong', 0.5))"
                    >
                        {{ i18n.commands.timing.wholeSongHalf }}
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!wholeDoubleEligibility.allowed"
                        :title="scaleReasonText(wholeDoubleEligibility)"
                        data-timing-whole-double
                        @click="runOverflowAction(() => emit('scaleWholeSong', 2))"
                    >
                        {{ i18n.commands.timing.wholeSongDouble }}
                    </button>
                    <p
                        v-if="scaleReasonText(wholeHalfEligibility)"
                        class="px-3 py-1 text-xs text-fg/80"
                    >
                        {{ scaleReasonText(wholeHalfEligibility) }}
                    </p>
                </div>
            </div>
        </div>

        <!-- Split / Delete Flag row -->
        <div class="flex items-center gap-1.5">
            <button
                type="button"
                class="btn btn-secondary h-8 flex-1 rounded-full px-3 text-xs"
                :disabled="disabled || !canSplit"
                data-timing-split
                @mousedown.prevent
                @click="commitPendingField() && emit('split')"
            >
                {{ i18n.commands.timing.split }}
            </button>
            <button
                type="button"
                class="btn btn-danger-quiet h-8 flex-1 rounded-full px-3 text-xs"
                :disabled="disabled || !canDelete"
                data-timing-delete-flag
                @mousedown.prevent
                @click="commitPendingField() && emit('deleteFlag')"
            >
                {{ i18n.commands.timing.deleteFlag }}
            </button>
        </div>

        <!-- Tap tempo feedback line (only when tapping) -->
        <div v-if="tapStatusText" class="text-xs text-fg/80 tabular-nums" data-timing-tap-status>
            {{ tapStatusText }}
        </div>

        <!-- Cached-logits Fit summary line -->
        <div
            v-if="fitSummary"
            class="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-fg/15 px-2.5 py-1.5 text-xs tabular-nums"
            data-timing-fit-summary
        >
            <span v-if="fitMedianText" class="text-fg">
                {{ fitMedianText }}
                <template v-if="fitWorstText"> · {{ fitWorstText }}</template>
            </span>
            <span v-else class="text-fg/80">{{ i18n.commands.timing.fitNoPeaks }}</span>
            <button
                v-if="fitSummary.showWorstError && fitSummary.worstErrorTimeS !== null"
                type="button"
                class="ghost h-6 rounded-full px-2 text-xs"
                data-timing-jump-worst
                @mousedown.prevent
                @click="emit('jumpToTime', fitSummary.worstErrorTimeS!)"
            >
                {{ i18n.commands.timing.jumpToWorst }}
            </button>
        </div>
    </div>

    <!-- FIXED 3-ROW BOTTOM DOCK (`one` portrait tablet / 390px phone & `short`) -->
    <div
        v-else
        class="flex shrink-0 flex-col gap-1.5 bg-modal px-2.5 py-2 text-sm"
        data-timing-inspector="dock"
    >
        <!-- Row 1: Prev · Flag summary · Next · Sections · Split · Delete -->
        <div class="flex items-center gap-1">
            <button
                type="button"
                class="ghost flex size-8 shrink-0 items-center justify-center rounded-full"
                :aria-label="i18n.commands.timing.previousFlag"
                :title="i18n.commands.timing.previousFlag"
                :disabled="disabled || selectedIndex <= 0"
                data-timing-prev-flag
                @mousedown.prevent
                @click="commitPendingField() && emit('selectIndex', selectedIndex - 1)"
            >
                <ChevronIcon direction="left" />
            </button>
            <button
                type="button"
                class="ghost h-8 min-w-0 flex-1 truncate rounded-full px-2 text-center text-xs font-bold tabular-nums"
                :aria-expanded="sectionsOpen"
                data-timing-sections-toggle
                @mousedown.prevent
                @click="emit('toggleSections')"
            >
                {{ summaryLine }}
            </button>
            <button
                type="button"
                class="ghost flex size-8 shrink-0 items-center justify-center rounded-full"
                :aria-label="i18n.commands.timing.nextFlag"
                :title="i18n.commands.timing.nextFlag"
                :disabled="disabled || selectedIndex >= draft.anchors.length - 1"
                data-timing-next-flag
                @mousedown.prevent
                @click="commitPendingField() && emit('selectIndex', selectedIndex + 1)"
            >
                <ChevronIcon direction="right" />
            </button>
            <button
                type="button"
                class="btn btn-secondary h-8 shrink-0 rounded-full px-2.5 text-xs"
                :disabled="disabled || !canSplit"
                data-timing-split
                @mousedown.prevent
                @click="commitPendingField() && emit('split')"
            >
                {{ i18n.commands.timing.split }}
            </button>
            <button
                type="button"
                class="btn btn-danger-quiet h-8 shrink-0 rounded-full px-2.5 text-xs"
                :disabled="disabled || !canDelete"
                data-timing-delete-flag
                @mousedown.prevent
                @click="commitPendingField() && emit('deleteFlag')"
            >
                {{ i18n.commands.timing.deleteFlag }}
            </button>
        </div>

        <!-- Row 2: Primary editable fields (16px text-base prevents iOS auto-zoom) -->
        <div
            class="grid items-center gap-1.5"
            :class="
                isFirstFlag
                    ? 'grid-cols-[2rem_minmax(0,1.15fr)_minmax(0,1.15fr)_minmax(0,0.7fr)]'
                    : 'grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)]'
            "
        >
            <template v-if="isFirstFlag">
                <button
                    type="button"
                    class="btn btn-secondary flex size-8 shrink-0 items-center justify-center rounded-full text-base"
                    :aria-label="i18n.commands.timing.toggleSign"
                    :title="i18n.commands.timing.toggleSign"
                    :disabled="disabled"
                    data-timing-offset-sign
                    @mousedown.prevent
                    @click="toggleOffsetSign"
                >
                    ±
                </button>
                <label class="relative flex min-w-0 items-center">
                    <span class="sr-only">{{ i18n.commands.bgm.modal.offset }}</span>
                    <input
                        ref="offsetInput"
                        type="text"
                        inputmode="decimal"
                        class="field h-8 w-full min-w-0 rounded-full pr-7 pl-2.5 text-base tabular-nums"
                        :value="offsetText"
                        :aria-label="i18n.commands.bgm.modal.offset"
                        :aria-invalid="offsetInvalid || undefined"
                        :disabled="disabled"
                        data-timing-offset-input
                        @input="onOffsetInput"
                        @blur="commitOffset"
                        @keydown.enter="onFieldEnter('offset', $event)"
                        @keydown.esc="onFieldEscape"
                    />
                    <span
                        class="pointer-events-none absolute right-2 text-xs text-fg/80"
                        aria-hidden="true"
                        >ms</span
                    >
                </label>
            </template>

            <label class="relative flex min-w-0 items-center">
                <span class="sr-only">{{ i18n.modals.form.bpm.label }}</span>
                <input
                    ref="bpmInput"
                    type="text"
                    inputmode="decimal"
                    class="field h-8 w-full min-w-0 rounded-full pr-10 pl-2.5 text-base tabular-nums"
                    :value="bpmText"
                    :aria-label="i18n.modals.form.bpm.label"
                    :aria-invalid="bpmInvalid || undefined"
                    :disabled="disabled"
                    data-timing-bpm-input
                    @input="onBpmInput"
                    @blur="commitBpm"
                    @keydown.enter="onFieldEnter('bpm', $event)"
                    @keydown.esc="onFieldEscape"
                />
                <span
                    class="pointer-events-none absolute right-2 text-xs text-fg/80"
                    aria-hidden="true"
                    >BPM</span
                >
            </label>

            <label class="relative flex min-w-0 items-center">
                <span class="sr-only">{{ i18n.modals.form.meter.label }}</span>
                <input
                    ref="meterInput"
                    type="text"
                    inputmode="decimal"
                    class="field h-8 w-full min-w-0 rounded-full pr-6 pl-2.5 text-base tabular-nums"
                    :value="meterText"
                    :aria-label="i18n.modals.form.meter.label"
                    :aria-invalid="meterInvalid || undefined"
                    :disabled="disabled"
                    data-timing-meter-input
                    @input="onMeterInput"
                    @blur="commitMeter"
                    @keydown.enter="onFieldEnter('meter', $event)"
                    @keydown.esc="onFieldEscape"
                />
                <span
                    class="pointer-events-none absolute right-2 text-xs text-fg/80"
                    aria-hidden="true"
                    >/4</span
                >
            </label>
        </div>

        <p v-if="validationMessage" role="alert" class="text-xs text-danger" data-timing-error>
            {{ validationMessage }}
        </p>

        <!-- Row 3: Fine nudges on ALL flags + Tap + ⋯ overflow -->
        <div class="flex items-center gap-1">
            <button
                v-for="delta in nudgeSteps"
                :key="delta"
                type="button"
                class="btn btn-secondary h-8 min-w-0 flex-1 touch-manipulation rounded-full px-1 text-xs tabular-nums"
                :class="{ 'is-pressed': activeNudgeDelta === delta }"
                :disabled="disabled"
                :data-timing-nudge="delta"
                @mousedown.prevent
                @pointerdown="onNudgePointerDown(delta, $event)"
                @pointerup="onNudgePointerUp"
                @pointercancel="onNudgePointerCancel"
                @blur="stopNudgeHold('commit')"
                @click="onNudgeClick(delta, $event)"
            >
                {{ formatNudgeDock(delta) }}
            </button>

            <button
                type="button"
                class="btn btn-secondary h-8 shrink-0 rounded-full px-3 text-xs"
                :disabled="disabled"
                data-timing-tap
                @mousedown.prevent
                @pointerdown="onTapPointerDown"
                @click="onTapClick"
            >
                {{ i18n.commands.timing.tap }}
            </button>

            <div ref="overflowWrap" class="relative shrink-0">
                <button
                    type="button"
                    class="btn btn-secondary flex size-8 items-center justify-center rounded-full text-sm"
                    aria-haspopup="menu"
                    :aria-expanded="overflowOpen"
                    :aria-label="i18n.commands.timing.moreActions"
                    :title="i18n.commands.timing.moreActions"
                    :disabled="disabled"
                    data-timing-more
                    @mousedown.prevent
                    @click="overflowOpen = !overflowOpen"
                >
                    ⋯
                </button>
                <div
                    v-if="overflowOpen"
                    role="menu"
                    class="popup-surface absolute right-0 bottom-full z-40 mb-1 flex min-w-48 flex-col p-1"
                    data-timing-more-menu
                >
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        data-timing-snap-onset
                        @click="runOverflowAction(() => emit('snapToOnset'))"
                    >
                        {{ i18n.commands.timing.snapToOnset }}
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!hasCachedModel"
                        data-timing-fit
                        @click="runOverflowAction(() => emit('fitSection'))"
                    >
                        {{ fitButtonLabel }}
                    </button>
                    <div class="popup-separator" />
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!sectionHalfEligibility.allowed"
                        data-timing-half
                        @click="runOverflowAction(() => emit('scaleSection', 0.5))"
                    >
                        0.5×
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!sectionDoubleEligibility.allowed"
                        data-timing-double
                        @click="runOverflowAction(() => emit('scaleSection', 2))"
                    >
                        2×
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!wholeHalfEligibility.allowed"
                        data-timing-whole-half
                        @click="runOverflowAction(() => emit('scaleWholeSong', 0.5))"
                    >
                        {{ i18n.commands.timing.wholeSongHalf }}
                    </button>
                    <button
                        type="button"
                        role="menuitem"
                        class="popup-item"
                        :disabled="!wholeDoubleEligibility.allowed"
                        data-timing-whole-double
                        @click="runOverflowAction(() => emit('scaleWholeSong', 2))"
                    >
                        {{ i18n.commands.timing.wholeSongDouble }}
                    </button>
                    <template v-if="isSingleFlag">
                        <div class="popup-separator" />
                        <button
                            type="button"
                            role="menuitem"
                            class="popup-item"
                            data-timing-phase="-1"
                            @click="runOverflowAction(() => emit('shiftPhase', -1))"
                        >
                            {{ i18n.commands.timing.phaseMinus1 }}
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            class="popup-item"
                            data-timing-phase="1"
                            @click="runOverflowAction(() => emit('shiftPhase', 1))"
                        >
                            {{ i18n.commands.timing.phasePlus1 }}
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            class="popup-item"
                            data-timing-phase="2"
                            @click="runOverflowAction(() => emit('shiftPhase', 2))"
                        >
                            {{ i18n.commands.timing.phasePlus2 }}
                        </button>
                    </template>
                </div>
            </div>
        </div>

        <!-- Inline fit summary in dock if active -->
        <div
            v-if="fitSummary"
            class="flex items-center justify-between gap-2 text-xs tabular-nums"
            data-timing-fit-summary
        >
            <span v-if="fitMedianText" class="truncate text-fg">
                {{ fitMedianText }}
                <template v-if="fitWorstText"> · {{ fitWorstText }}</template>
            </span>
            <span v-else class="truncate text-fg/80">{{ i18n.commands.timing.fitNoPeaks }}</span>
            <button
                v-if="fitSummary.showWorstError && fitSummary.worstErrorTimeS !== null"
                type="button"
                class="ghost h-6 shrink-0 rounded-full px-2 text-xs"
                data-timing-jump-worst
                @mousedown.prevent
                @click="emit('jumpToTime', fitSummary.worstErrorTimeS!)"
            >
                {{ i18n.commands.timing.jumpToWorst }}
            </button>
        </div>
    </div>
</template>
