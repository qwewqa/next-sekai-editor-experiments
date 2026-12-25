<script setup lang="ts">
import { computed, nextTick, reactive, useId, useTemplateRef, watch } from 'vue'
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
    cancelStep: []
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

type InspectorField = 'time' | 'beat' | 'bpm' | 'meter'
type FieldError =
    { readonly kind: 'invalid' } | { readonly kind: 'rejected'; readonly message: string }
type FieldState = {
    text: string
    edited: boolean
    error: FieldError | null
}

const fieldOrder: readonly InspectorField[] = ['time', 'beat', 'bpm', 'meter']

// Track explicit user edits and errors per field so blurring an unedited input never truncates
// full-precision values and an error in one field never clears another field's error.
const fields = reactive<Record<InspectorField, FieldState>>({
    time: { text: '', edited: false, error: null },
    beat: { text: '', edited: false, error: null },
    bpm: { text: '', edited: false, error: null },
    meter: { text: '', edited: false, error: null },
})

let steppingActive = false

const formatFieldError = (field: InspectorField, error: FieldError): string => {
    if (error.kind === 'rejected') return error.message
    switch (field) {
        case 'time':
            return isFirstSection.value
                ? i18n.value.commands.timing.invalidOffset
                : i18n.value.commands.timing.invalidTime
        case 'beat':
            return i18n.value.commands.timing.invalidBeat
        case 'bpm':
            return interpolateRaw(i18n.value.commands.timing.invalidBpm, MAX_TIMING_BPM)
        case 'meter':
            return interpolateRaw(i18n.value.commands.timing.invalidMeter, maxMeter)
    }
}

const validationMessage = computed<string | null>(() => {
    for (const field of fieldOrder) {
        const err = fields[field].error
        if (err) return formatFieldError(field, err)
    }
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
    if (!fields.time.edited) {
        fields.time.text = isFirstSection.value
            ? formatOffsetDisplay(props.draft.offset)
            : formatSectionTimeS(sectionTimeS.value)
        fields.time.error = null
    }
    if (cur && !fields.beat.edited) {
        fields.beat.text = isFirstSection.value ? '1' : formatBeatDisplay(cur.beat)
        fields.beat.error = null
    }
    if (cur && !fields.bpm.edited) {
        fields.bpm.text = formatBpmDisplay(cur.bpm)
        fields.bpm.error = null
    }
    if (cur && !fields.meter.edited) {
        fields.meter.text = formatBpm(cur.meter)
        fields.meter.error = null
    }
}

watch([() => props.draft, () => props.selectedIndex], syncFromDraft, { immediate: true })

const resetEditFlags = () => {
    for (const field of fieldOrder) {
        fields[field].edited = false
        fields[field].error = null
    }
    syncFromDraft()
}

const settleStep = (mode: 'commit' | 'cancel'): boolean => {
    if (!steppingActive) return false
    steppingActive = false
    if (mode === 'commit') emit('commitStep')
    else emit('cancelStep')
    return true
}

watch(
    () => props.selectedIndex,
    () => {
        settleStep('commit')
        resetEditFlags()
    },
)

const hasUncommitted = computed(() => fieldOrder.some((field) => fields[field].edited))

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

const onFieldInput = (field: InspectorField, event: Event) => {
    if (field === 'beat' && isFirstSection.value) return
    fields[field].text = (event.target as HTMLInputElement).value
    fields[field].edited = true
    fields[field].error = null
}

const commitTime = (): boolean => {
    if (!fields.time.edited) return true
    if (isFirstSection.value) {
        const parsedMs = parseDecimalInput(fields.time.text)
        if (parsedMs === null) {
            fields.time.error = { kind: 'invalid' }
            return false
        }
        const err = props.applyTimeS(Number((parsedMs / 1000).toPrecision(15)))
        if (err) {
            fields.time.error = { kind: 'rejected', message: err }
            return false
        }
        fields.time.error = null
        fields.time.edited = false
        return true
    }
    const parsedS = parseTimeInput(fields.time.text)
    if (parsedS === null) {
        fields.time.error = { kind: 'invalid' }
        return false
    }
    const err = props.applyTimeS(parsedS)
    if (err) {
        fields.time.error = { kind: 'rejected', message: err }
        return false
    }
    fields.time.error = null
    fields.time.edited = false
    return true
}

const commitBeat = (): boolean => {
    if (!fields.beat.edited || isFirstSection.value) return true
    const parsedDisplayed = parseDecimalInput(fields.beat.text)
    if (parsedDisplayed === null) {
        fields.beat.error = { kind: 'invalid' }
        return false
    }
    const chartBeat = fromDisplayedBeat(parsedDisplayed)
    if (!Number.isFinite(chartBeat) || chartBeat <= 0 || chartBeat > maxBeat) {
        fields.beat.error = { kind: 'invalid' }
        return false
    }
    const err = props.applyBeat(chartBeat)
    if (err) {
        fields.beat.error = { kind: 'rejected', message: err }
        return false
    }
    fields.beat.error = null
    fields.beat.edited = false
    return true
}

const commitBpm = (): boolean => {
    if (!fields.bpm.edited) return true
    const parsed = parseDecimalInput(fields.bpm.text)
    if (parsed === null || !isValidTimingBpm(parsed)) {
        fields.bpm.error = { kind: 'invalid' }
        return false
    }
    const err = props.applyBpm(parsed)
    if (err) {
        fields.bpm.error = { kind: 'rejected', message: err }
        return false
    }
    fields.bpm.error = null
    fields.bpm.edited = false
    return true
}

const commitMeter = (): boolean => {
    if (!fields.meter.edited) return true
    const parsed = parseDecimalInput(fields.meter.text)
    if (parsed === null || !isValidTimingMeter(parsed)) {
        fields.meter.error = { kind: 'invalid' }
        return false
    }
    const err = props.applyMeter(parsed)
    if (err) {
        fields.meter.error = { kind: 'rejected', message: err }
        return false
    }
    fields.meter.error = null
    fields.meter.edited = false
    return true
}

const commitPendingField = (): boolean => {
    settleStep('commit')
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
    const wasStepping = settleStep('cancel')
    const hasPending =
        wasStepping ||
        hasUncommitted.value ||
        fieldOrder.some((field) => fields[field].error !== null)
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

const onFieldKeydown = (field: InspectorField, event: KeyboardEvent) => {
    if (event.key === 'Enter') {
        event.preventDefault()
        settleStep('commit')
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
                ? (parseDecimalInput(fields.time.text) ?? props.draft.offset * 1000)
                : (parseTimeInput(fields.time.text) ?? sectionTimeS.value) * 1000
            const nextMs = stepNumber(baseMs, dir, { step: 1 })
            fields.time.edited = false
            fields.time.error = null
            steppingActive = true
            emit('previewStepTimeS', Number((nextMs / 1000).toPrecision(15)))
            void nextTick(syncFromDraft)
            return
        }
        if (field === 'beat') {
            const baseDisp = parseDecimalInput(fields.beat.text) ?? toDisplayedBeat(cur.beat)
            const nextDisp = stepNumber(baseDisp, dir, {
                min: 1,
                max: toDisplayedBeat(maxBeat),
                step: 1,
            })
            const nextBeat = fromDisplayedBeat(nextDisp)
            if (nextBeat > 0) {
                fields.beat.edited = false
                fields.beat.error = null
                steppingActive = true
                emit('previewStepBeat', nextBeat)
                void nextTick(syncFromDraft)
            }
            return
        }
        if (field === 'bpm') {
            const base = parseDecimalInput(fields.bpm.text) ?? cur.bpm
            const next = stepNumber(base, dir, {
                min: MIN_TIMING_BPM,
                max: MAX_TIMING_BPM,
                step: 1,
            })
            fields.bpm.edited = false
            fields.bpm.error = null
            steppingActive = true
            emit('previewStepBpm', next)
            void nextTick(syncFromDraft)
            return
        }
        const base = parseDecimalInput(fields.meter.text) ?? cur.meter
        const next = stepNumber(base, dir, {
            min: 0,
            exclusiveMin: true,
            max: maxMeter,
            step: 1,
        })
        if (isValidTimingMeter(next)) {
            fields.meter.edited = false
            fields.meter.error = null
            steppingActive = true
            emit('previewStepMeter', next)
            void nextTick(syncFromDraft)
        }
    }
}

const onFieldKeyup = (event: KeyboardEvent) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        settleStep('commit')
    }
}

const onFieldBlur = (field: InspectorField) => {
    settleStep('commit')
    if (field === 'time') commitTime()
    else if (field === 'beat') commitBeat()
    else if (field === 'bpm') commitBpm()
    else commitMeter()
}

// Inline ± button inside Offset field for iOS decimal keypads (which lack a minus key).
const toggleOffsetSign = () => {
    if (!isFirstSection.value) return
    if (fields.time.edited) {
        const parsed = parseDecimalInput(fields.time.text)
        if (parsed !== null) {
            const flipped = parsed === 0 ? 0 : -parsed
            const err = props.applyTimeS(Number((flipped / 1000).toPrecision(15)))
            if (err) {
                fields.time.error = { kind: 'rejected', message: err }
                return
            }
            fields.time.text = formatOffsetDisplay(flipped / 1000)
            fields.time.edited = false
            fields.time.error = null
            return
        }
        fields.time.text = fields.time.text.startsWith('-')
            ? fields.time.text.slice(1)
            : `-${fields.time.text}`
        return
    }
    const currentS = props.draft.offset
    const err = props.applyTimeS(currentS === 0 ? 0 : -currentS)
    if (err) {
        fields.time.error = { kind: 'rejected', message: err }
    }
}

defineExpose({
    commitPendingField,
    revertPendingField,
    settleStep,
    hasUncommittedText: () => hasUncommitted.value,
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
                    :value="fields.time.text"
                    :aria-invalid="fields.time.error !== null || undefined"
                    :aria-describedby="fields.time.error !== null ? errorId : undefined"
                    data-timing-time-input
                    :data-timing-offset-input="isFirstSection ? '' : undefined"
                    @focus="onFocusSelect"
                    @input="onFieldInput('time', $event)"
                    @blur="onFieldBlur('time')"
                    @keydown="onFieldKeydown('time', $event)"
                    @keyup="onFieldKeyup"
                />
                <button
                    type="button"
                    class="ghost focus-out absolute right-0.5 flex size-6.5 items-center justify-center rounded-full text-xs font-bold before:absolute before:-inset-2"
                    :class="isFirstSection ? '' : 'pointer-events-none invisible'"
                    :tabindex="isFirstSection ? 0 : -1"
                    :aria-hidden="!isFirstSection || undefined"
                    :aria-label="i18n.commands.timing.toggleSign"
                    :title="i18n.commands.timing.toggleSign"
                    :disabled="!isFirstSection"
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
                :class="isFirstSection ? 'bg-recess text-fg/80 shadow-none' : ''"
                :value="fields.beat.text"
                :readonly="isFirstSection"
                :aria-readonly="isFirstSection || undefined"
                :aria-invalid="fields.beat.error !== null || undefined"
                :aria-describedby="fields.beat.error !== null ? errorId : undefined"
                data-timing-beat-input
                @focus="onFocusSelect"
                @input="onFieldInput('beat', $event)"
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
                :value="fields.bpm.text"
                :aria-invalid="fields.bpm.error !== null || undefined"
                :aria-describedby="fields.bpm.error !== null ? errorId : undefined"
                data-timing-bpm-input
                @focus="onFocusSelect"
                @input="onFieldInput('bpm', $event)"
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
                :value="fields.meter.text"
                :aria-invalid="fields.meter.error !== null || undefined"
                :aria-describedby="fields.meter.error !== null ? errorId : undefined"
                data-timing-meter-input
                @focus="onFocusSelect"
                @input="onFieldInput('meter', $event)"
                @blur="onFieldBlur('meter')"
                @keydown="onFieldKeydown('meter', $event)"
                @keyup="onFieldKeyup"
            />
        </div>
    </div>
</template>
