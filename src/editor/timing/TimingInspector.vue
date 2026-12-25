<script setup lang="ts">
import { computed, nextTick, ref, useId, useTemplateRef, watch } from 'vue'
import { maxBeat, maxMeter } from '../../chart/limits'
import { i18n } from '../../i18n'
import { stepNumber } from '../../modals/form/numberStep'
import { formatBpm } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { fromDisplayedBeat, toDisplayedBeat } from '../beatDisplay'
import {
    formatSectionTimeS,
    getAnchorTimesS,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    parseDecimalInput,
    parseTimeInput,
} from './core'
import type { TimingAnchor, TimingDraft, TimingLayoutForm } from './types'

const props = defineProps<{
    form: TimingLayoutForm
    draft: TimingDraft
    selectedIndex: number
    errorId: string
    disabled?: boolean
    applyTimeS: (timeS: number) => string | null
    applyBeat: (beat: number) => string | null
    applyBpm: (bpm: number) => string | null
    applyMeter: (meter: number) => string | null
}>()

const emit = defineEmits<{
    previewStepTimeS: [timeS: number]
    previewStepBeat: [beat: number]
    previewStepBpm: [bpm: number]
    previewStepMeter: [meter: number]
    commitStep: []
    validationError: [message: string | null]
    'update:hasUncommitted': [value: boolean]
}>()

const ids = useId()
const isCompact = computed(() => props.form === 'one' || props.form === 'short')
const anchor = computed<TimingAnchor | undefined>(() => props.draft.anchors[props.selectedIndex])
const isFirstSection = computed(() => props.selectedIndex === 0)
const sectionTimeS = computed(() => {
    const times = getAnchorTimesS(props.draft)
    return times[props.selectedIndex] ?? props.draft.offset
})

const formatOffsetDisplay = (offsetS: number): string => {
    const ms = Number((offsetS * 1000).toPrecision(12))
    return Number.isInteger(ms) ? String(ms) : String(Math.round(ms * 100) / 100)
}

const formatBeatDisplay = (chartBeat: number): string => {
    const displayed = toDisplayedBeat(chartBeat)
    const rounded = Math.round(displayed * 100) / 100
    return Number.isInteger(rounded) ? String(rounded) : formatBpm(rounded)
}

const formatBpmDisplay = (bpm: number): string => formatBpm(Number(bpm.toFixed(3)))

const timeInput = useTemplateRef<HTMLInputElement>('timeInput')
const beatInput = useTemplateRef<HTMLInputElement>('beatInput')
const bpmInput = useTemplateRef<HTMLInputElement>('bpmInput')
const meterInput = useTemplateRef<HTMLInputElement>('meterInput')

const timeText = ref('')
const beatText = ref('')
const bpmText = ref('')
const meterText = ref('')

// Track explicit user edits so blurring an unedited input never truncates full-precision values.
const timeEdited = ref(false)
const beatEdited = ref(false)
const bpmEdited = ref(false)
const meterEdited = ref(false)

const timeInvalid = ref(false)
const beatInvalid = ref(false)
const bpmInvalid = ref(false)
const meterInvalid = ref(false)
const rejectionError = ref<{
    field: 'time' | 'beat' | 'bpm' | 'meter'
    message: string
} | null>(null)

let steppingActive = false

const validationMessage = computed<string | null>(() => {
    if (rejectionError.value) return rejectionError.value.message
    if (timeInvalid.value) {
        return isFirstSection.value
            ? i18n.value.commands.timing.invalidOffset
            : i18n.value.commands.timing.invalidTime
    }
    if (beatInvalid.value) return i18n.value.commands.timing.invalidBeat
    if (bpmInvalid.value)
        return interpolateRaw(i18n.value.commands.timing.invalidBpm, MAX_TIMING_BPM)
    if (meterInvalid.value) return interpolateRaw(i18n.value.commands.timing.invalidMeter, maxMeter)
    return null
})

watch(
    validationMessage,
    (msg) => {
        emit('validationError', msg)
    },
    { immediate: true },
)

const syncFromDraft = () => {
    const cur = anchor.value
    if (!timeEdited.value) {
        timeText.value = isFirstSection.value
            ? formatOffsetDisplay(props.draft.offset)
            : formatSectionTimeS(sectionTimeS.value)
        timeInvalid.value = false
        if (rejectionError.value?.field === 'time') rejectionError.value = null
    }
    if (cur && !beatEdited.value) {
        beatText.value = isFirstSection.value ? '1' : formatBeatDisplay(cur.beat)
        beatInvalid.value = false
        if (rejectionError.value?.field === 'beat') rejectionError.value = null
    }
    if (cur && !bpmEdited.value) {
        bpmText.value = formatBpmDisplay(cur.bpm)
        bpmInvalid.value = false
        if (rejectionError.value?.field === 'bpm') rejectionError.value = null
    }
    if (cur && !meterEdited.value) {
        meterText.value = formatBpm(cur.meter)
        meterInvalid.value = false
        if (rejectionError.value?.field === 'meter') rejectionError.value = null
    }
}

watch([() => props.draft, () => props.selectedIndex], syncFromDraft, { immediate: true })

const resetEditFlags = () => {
    timeEdited.value = false
    beatEdited.value = false
    bpmEdited.value = false
    meterEdited.value = false
    timeInvalid.value = false
    beatInvalid.value = false
    bpmInvalid.value = false
    meterInvalid.value = false
    rejectionError.value = null
    syncFromDraft()
}

watch(
    () => props.selectedIndex,
    () => {
        if (steppingActive) {
            steppingActive = false
            emit('commitStep')
        }
        resetEditFlags()
    },
)

const hasUncommitted = computed(
    () => timeEdited.value || beatEdited.value || bpmEdited.value || meterEdited.value,
)

watch(
    hasUncommitted,
    (val) => {
        emit('update:hasUncommitted', val)
    },
    { immediate: true },
)

const onFocusSelect = (event: FocusEvent) => {
    const input = event.target as HTMLInputElement | null
    if (input && !input.readOnly) input.select()
}

const onTimeInput = (event: Event) => {
    timeText.value = (event.target as HTMLInputElement).value
    timeEdited.value = true
    timeInvalid.value = false
    if (rejectionError.value?.field === 'time') rejectionError.value = null
}

const onBeatInput = (event: Event) => {
    if (isFirstSection.value) return
    beatText.value = (event.target as HTMLInputElement).value
    beatEdited.value = true
    beatInvalid.value = false
    if (rejectionError.value?.field === 'beat') rejectionError.value = null
}

const onBpmInput = (event: Event) => {
    bpmText.value = (event.target as HTMLInputElement).value
    bpmEdited.value = true
    bpmInvalid.value = false
    if (rejectionError.value?.field === 'bpm') rejectionError.value = null
}

const onMeterInput = (event: Event) => {
    meterText.value = (event.target as HTMLInputElement).value
    meterEdited.value = true
    meterInvalid.value = false
    if (rejectionError.value?.field === 'meter') rejectionError.value = null
}

const commitTime = (): boolean => {
    if (!timeEdited.value) return true
    if (isFirstSection.value) {
        const parsedMs = parseDecimalInput(timeText.value)
        if (parsedMs === null) {
            timeInvalid.value = true
            rejectionError.value = null
            return false
        }
        const err = props.applyTimeS(Number((parsedMs / 1000).toPrecision(15)))
        if (err) {
            timeInvalid.value = true
            rejectionError.value = { field: 'time', message: err }
            return false
        }
        timeInvalid.value = false
        timeEdited.value = false
        if (rejectionError.value?.field === 'time') rejectionError.value = null
        return true
    }
    const parsedS = parseTimeInput(timeText.value)
    if (parsedS === null) {
        timeInvalid.value = true
        rejectionError.value = null
        return false
    }
    const err = props.applyTimeS(parsedS)
    if (err) {
        timeInvalid.value = true
        rejectionError.value = { field: 'time', message: err }
        return false
    }
    timeInvalid.value = false
    timeEdited.value = false
    if (rejectionError.value?.field === 'time') rejectionError.value = null
    return true
}

const commitBeat = (): boolean => {
    if (!beatEdited.value || isFirstSection.value) return true
    const parsedDisplayed = parseDecimalInput(beatText.value)
    if (parsedDisplayed === null) {
        beatInvalid.value = true
        rejectionError.value = null
        return false
    }
    const chartBeat = fromDisplayedBeat(parsedDisplayed)
    if (!Number.isFinite(chartBeat) || chartBeat <= 0 || chartBeat > maxBeat) {
        beatInvalid.value = true
        rejectionError.value = null
        return false
    }
    const err = props.applyBeat(chartBeat)
    if (err) {
        beatInvalid.value = true
        rejectionError.value = { field: 'beat', message: err }
        return false
    }
    beatInvalid.value = false
    beatEdited.value = false
    if (rejectionError.value?.field === 'beat') rejectionError.value = null
    return true
}

const commitBpm = (): boolean => {
    if (!bpmEdited.value) return true
    const parsed = parseDecimalInput(bpmText.value)
    if (parsed === null || !isValidTimingBpm(parsed)) {
        bpmInvalid.value = true
        rejectionError.value = null
        return false
    }
    const err = props.applyBpm(parsed)
    if (err) {
        bpmInvalid.value = true
        rejectionError.value = { field: 'bpm', message: err }
        return false
    }
    bpmInvalid.value = false
    bpmEdited.value = false
    if (rejectionError.value?.field === 'bpm') rejectionError.value = null
    return true
}

const commitMeter = (): boolean => {
    if (!meterEdited.value) return true
    const parsed = parseDecimalInput(meterText.value)
    if (parsed === null || !isValidTimingMeter(parsed)) {
        meterInvalid.value = true
        rejectionError.value = null
        return false
    }
    const err = props.applyMeter(parsed)
    if (err) {
        meterInvalid.value = true
        rejectionError.value = { field: 'meter', message: err }
        return false
    }
    meterInvalid.value = false
    meterEdited.value = false
    if (rejectionError.value?.field === 'meter') rejectionError.value = null
    return true
}

const commitPendingField = (): boolean => {
    if (steppingActive) {
        steppingActive = false
        emit('commitStep')
    }
    const okTime = commitTime()
    const okBeat = commitBeat()
    const okBpm = commitBpm()
    const okMeter = commitMeter()
    return okTime && okBeat && okBpm && okMeter
}

const focusDialogRoot = (el: EventTarget | null) => {
    const target =
        el instanceof HTMLElement
            ? el.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]')
            : null
    if (target) target.focus({ preventScroll: true })
    else if (el instanceof HTMLElement) el.blur()
}

const revertPendingField = (): boolean => {
    const active = document.activeElement
    const hasPending =
        hasUncommitted.value ||
        timeInvalid.value ||
        beatInvalid.value ||
        bpmInvalid.value ||
        meterInvalid.value ||
        rejectionError.value !== null
    if (!hasPending) {
        if (
            active === timeInput.value ||
            active === beatInput.value ||
            active === bpmInput.value ||
            active === meterInput.value
        ) {
            focusDialogRoot(active)
            return true
        }
        return false
    }
    resetEditFlags()
    if (active instanceof HTMLElement) focusDialogRoot(active)
    return true
}

const onFieldKeydown = (field: 'time' | 'beat' | 'bpm' | 'meter', event: KeyboardEvent) => {
    if (event.key === 'Enter') {
        event.preventDefault()
        const ok =
            field === 'time'
                ? commitTime()
                : field === 'beat'
                  ? commitBeat()
                  : field === 'bpm'
                    ? commitBpm()
                    : commitMeter()
        if (ok) focusDialogRoot(event.target)
        return
    }
    if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        revertPendingField()
        return
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (field === 'beat' && isFirstSection.value) return
        event.preventDefault()
        const dir = event.key === 'ArrowUp' ? 1 : -1
        const cur = anchor.value
        if (!cur) return

        if (field === 'time') {
            const baseMs = isFirstSection.value
                ? (parseDecimalInput(timeText.value) ?? props.draft.offset * 1000)
                : (parseTimeInput(timeText.value) ?? sectionTimeS.value) * 1000
            const nextMs = stepNumber(baseMs, dir, { step: 1 })
            timeEdited.value = false
            timeInvalid.value = false
            if (rejectionError.value?.field === 'time') rejectionError.value = null
            steppingActive = true
            emit('previewStepTimeS', Number((nextMs / 1000).toPrecision(15)))
            void nextTick(syncFromDraft)
            return
        }
        if (field === 'beat') {
            const baseDisp = parseDecimalInput(beatText.value) ?? toDisplayedBeat(cur.beat)
            const nextDisp = stepNumber(baseDisp, dir, {
                min: 1,
                max: toDisplayedBeat(maxBeat),
                step: 1,
            })
            const nextBeat = fromDisplayedBeat(nextDisp)
            if (nextBeat > 0) {
                beatEdited.value = false
                beatInvalid.value = false
                if (rejectionError.value?.field === 'beat') rejectionError.value = null
                steppingActive = true
                emit('previewStepBeat', nextBeat)
                void nextTick(syncFromDraft)
            }
            return
        }
        if (field === 'bpm') {
            const base = parseDecimalInput(bpmText.value) ?? cur.bpm
            const next = stepNumber(base, dir, {
                min: MIN_TIMING_BPM,
                max: MAX_TIMING_BPM,
                step: 1,
            })
            bpmEdited.value = false
            bpmInvalid.value = false
            if (rejectionError.value?.field === 'bpm') rejectionError.value = null
            steppingActive = true
            emit('previewStepBpm', next)
            void nextTick(syncFromDraft)
            return
        }
        const base = parseDecimalInput(meterText.value) ?? cur.meter
        const next = stepNumber(base, dir, {
            min: 0,
            exclusiveMin: true,
            max: maxMeter,
            step: 1,
        })
        if (isValidTimingMeter(next)) {
            meterEdited.value = false
            meterInvalid.value = false
            if (rejectionError.value?.field === 'meter') rejectionError.value = null
            steppingActive = true
            emit('previewStepMeter', next)
            void nextTick(syncFromDraft)
        }
    }
}

const onFieldKeyup = (event: KeyboardEvent) => {
    if (steppingActive && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        steppingActive = false
        emit('commitStep')
    }
}

const onFieldBlur = (field: 'time' | 'beat' | 'bpm' | 'meter') => {
    if (steppingActive) {
        steppingActive = false
        emit('commitStep')
    }
    if (field === 'time') commitTime()
    else if (field === 'beat') commitBeat()
    else if (field === 'bpm') commitBpm()
    else commitMeter()
}

// Inline ± button inside Offset field for iOS decimal keypads (which lack a minus key).
const toggleOffsetSign = () => {
    if (props.disabled || !isFirstSection.value) return
    if (timeEdited.value) {
        const parsed = parseDecimalInput(timeText.value)
        if (parsed !== null) {
            const flipped = parsed === 0 ? 0 : -parsed
            const err = props.applyTimeS(Number((flipped / 1000).toPrecision(15)))
            if (err) {
                timeInvalid.value = true
                rejectionError.value = { field: 'time', message: err }
                return
            }
            timeText.value = formatOffsetDisplay(flipped / 1000)
            timeEdited.value = false
            timeInvalid.value = false
            if (rejectionError.value?.field === 'time') rejectionError.value = null
            return
        }
        timeText.value = timeText.value.startsWith('-')
            ? timeText.value.slice(1)
            : `-${timeText.value}`
        return
    }
    const currentS = props.draft.offset
    const err = props.applyTimeS(currentS === 0 ? 0 : -currentS)
    if (err) {
        timeInvalid.value = true
        rejectionError.value = { field: 'time', message: err }
    }
}

const focusField = (field: 'time' | 'beat' | 'bpm' | 'meter') => {
    const target =
        field === 'time'
            ? timeInput.value
            : field === 'beat'
              ? beatInput.value
              : field === 'bpm'
                ? bpmInput.value
                : meterInput.value
    target?.focus()
    target?.select()
}

defineExpose({
    commitPendingField,
    revertPendingField,
    hasUncommittedText: () => hasUncommitted.value,
    focusField,
})
</script>

<template>
    <!-- Single-instance 4 fields across all 4 forms (2×2 in `two`/`land`, 4-col in `one`/`short`) -->
    <div
        class="grid h-full items-center bg-modal"
        :class="
            isCompact
                ? 'grid-cols-[6.5rem_minmax(0,1fr)_minmax(0,1fr)_2.75rem] gap-x-1.5 px-2.5'
                : 'grid-cols-2 gap-x-2 gap-y-1 px-3 py-1'
        "
        :data-timing-inspector="isCompact ? 'dock' : 'side'"
    >
        <!-- Field 1: Offset (ms) on Section 1 / Time on Section 2+ -->
        <div class="flex min-w-0 flex-col gap-0.5">
            <label :for="`${ids}-time`" class="grid text-[11px] leading-tight font-bold text-fg/80">
                <span
                    class="col-start-1 row-start-1 truncate"
                    :class="{ invisible: !isFirstSection }"
                    :aria-hidden="!isFirstSection || undefined"
                    >{{ i18n.commands.timing.offsetMs }}</span
                >
                <span
                    class="col-start-1 row-start-1 truncate"
                    :class="{ invisible: isFirstSection }"
                    :aria-hidden="isFirstSection || undefined"
                    >{{ i18n.commands.timing.time }}</span
                >
            </label>
            <div class="relative flex min-w-0 items-center">
                <input
                    :id="`${ids}-time`"
                    ref="timeInput"
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    spellcheck="false"
                    class="field h-8 w-full min-w-0 rounded-full pl-2.5 text-base tabular-nums sm:text-sm"
                    :class="isFirstSection ? 'pr-7' : 'pr-2.5'"
                    :value="timeText"
                    :aria-invalid="timeInvalid || undefined"
                    :aria-describedby="timeInvalid ? errorId : undefined"
                    :disabled="disabled"
                    data-timing-time-input
                    :data-timing-offset-input="isFirstSection ? '' : undefined"
                    @focus="onFocusSelect"
                    @input="onTimeInput"
                    @blur="onFieldBlur('time')"
                    @keydown="onFieldKeydown('time', $event)"
                    @keyup="onFieldKeyup"
                />
                <button
                    type="button"
                    class="ghost focus-out absolute right-0.5 flex size-6.5 items-center justify-center rounded-full text-xs font-bold"
                    :class="isFirstSection ? '' : 'pointer-events-none invisible'"
                    :tabindex="isFirstSection ? 0 : -1"
                    :aria-hidden="!isFirstSection || undefined"
                    :aria-label="i18n.commands.timing.toggleSign"
                    :title="i18n.commands.timing.toggleSign"
                    :disabled="disabled || !isFirstSection"
                    data-timing-offset-sign
                    @mousedown.prevent
                    @pointerdown.prevent
                    @click="toggleOffsetSign"
                >
                    ±
                </button>
            </div>
        </div>

        <!-- Field 2: Beat (readonly "1" on Section 1, editable 1-based on Section 2+) -->
        <div class="flex min-w-0 flex-col gap-0.5">
            <label
                :for="`${ids}-beat`"
                class="truncate text-[11px] leading-tight font-bold text-fg/80"
            >
                {{ i18n.modals.form.beat.label }}
            </label>
            <input
                :id="`${ids}-beat`"
                ref="beatInput"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                spellcheck="false"
                class="field h-8 w-full min-w-0 rounded-full px-2.5 text-base tabular-nums sm:text-sm"
                :class="isFirstSection ? 'opacity-60' : ''"
                :value="beatText"
                :readonly="isFirstSection"
                :aria-readonly="isFirstSection || undefined"
                :aria-invalid="beatInvalid || undefined"
                :aria-describedby="beatInvalid ? errorId : undefined"
                :disabled="disabled"
                data-timing-beat-input
                @focus="onFocusSelect"
                @input="onBeatInput"
                @blur="onFieldBlur('beat')"
                @keydown="onFieldKeydown('beat', $event)"
                @keyup="onFieldKeyup"
            />
        </div>

        <!-- Field 3: BPM -->
        <div class="flex min-w-0 flex-col gap-0.5">
            <label
                :for="`${ids}-bpm`"
                class="truncate text-[11px] leading-tight font-bold text-fg/80"
            >
                {{ i18n.modals.form.bpm.label }}
            </label>
            <input
                :id="`${ids}-bpm`"
                ref="bpmInput"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                spellcheck="false"
                class="field h-8 w-full min-w-0 rounded-full px-2.5 text-base tabular-nums sm:text-sm"
                :value="bpmText"
                :aria-invalid="bpmInvalid || undefined"
                :aria-describedby="bpmInvalid ? errorId : undefined"
                :disabled="disabled"
                data-timing-bpm-input
                @focus="onFocusSelect"
                @input="onBpmInput"
                @blur="onFieldBlur('bpm')"
                @keydown="onFieldKeydown('bpm', $event)"
                @keyup="onFieldKeyup"
            />
        </div>

        <!-- Field 4: Meter -->
        <div class="flex min-w-0 flex-col gap-0.5">
            <label
                :for="`${ids}-meter`"
                class="truncate text-[11px] leading-tight font-bold text-fg/80"
            >
                {{ i18n.commands.timing.meter }}
            </label>
            <input
                :id="`${ids}-meter`"
                ref="meterInput"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                spellcheck="false"
                class="field h-8 w-full min-w-0 rounded-full px-2 text-base tabular-nums sm:text-sm"
                :value="meterText"
                :aria-invalid="meterInvalid || undefined"
                :aria-describedby="meterInvalid ? errorId : undefined"
                :disabled="disabled"
                data-timing-meter-input
                @focus="onFocusSelect"
                @input="onMeterInput"
                @blur="onFieldBlur('meter')"
                @keydown="onFieldKeydown('meter', $event)"
                @keyup="onFieldKeyup"
            />
        </div>
    </div>
</template>
