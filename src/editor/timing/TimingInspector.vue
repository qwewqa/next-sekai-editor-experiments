<script setup lang="ts">
import { computed, ref, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { maxBeat, maxMeter } from '../../chart/limits'
import { i18n } from '../../i18n'
import { stepNumber } from '../../modals/form/numberStep'
import { roundBoundary } from '../../state/integrals/bpms'
import { formatTime } from '../../utils/format'
import { formatNumber } from '../../utils/formatNumber'
import { interpolateRaw } from '../../utils/interpolate'
import { addDecimal } from '../../utils/math'
import { fromDisplayedBeat, toDisplayedBeat } from '../beatDisplay'
import {
    formatOffsetMs,
    formatSectionBeat,
    formatSectionBpm,
    getAnchorTimesS,
    isValidTimingBpm,
    isValidTimingMeter,
    MAX_TIMING_BPM,
    MIN_TIMING_BPM,
    parseDecimalInput,
    parseTimeInput,
} from './core'
import type { InspectorField, TimingAnchor, TimingDraft, TimingLayoutForm } from './types'

const props = defineProps<{
    form: TimingLayoutForm
    draft: TimingDraft
    selectedIndex: number
    errorId: string
    timeHint: string
    previewStep: (field: InspectorField, value: number) => boolean
    settleStep: (mode: 'commit' | 'cancel') => boolean
    applyField: (field: InspectorField, value: number) => string | null
}>()

const ids = useId()
const isCompact = computed(() => props.form === 'one' || props.form === 'short')
const isLand = computed(() => props.form === 'land')
const anchor = computed<TimingAnchor | undefined>(() => props.draft.anchors[props.selectedIndex])
const isFirstSection = computed(() => props.selectedIndex === 0)
const sectionTimeS = computed(() => {
    const times = getAnchorTimesS(props.draft)
    return times[props.selectedIndex] ?? props.draft.offset
})

const inspectorEl = useTemplateRef<HTMLDivElement>('inspectorEl')

type FieldSpec = {
    readonly label: () => string
    readonly read: (anchor: TimingAnchor | undefined) => number | null
    readonly format: (value: number) => string
    readonly parse: (text: string) => number | null
    readonly invalidMessage: () => string
    readonly step: (text: string, dir: 1 | -1, anchor: TimingAnchor) => number | null
}

const fieldOrder: readonly InspectorField[] = ['time', 'beat', 'bpm', 'meter']

const msToSeconds = (ms: number) => Number((ms / 1000).toPrecision(15))

const isFieldReadOnly = (field: InspectorField) => field === 'beat' && isFirstSection.value

const fieldSpecs: Record<InspectorField, FieldSpec> = {
    time: {
        label: () =>
            isFirstSection.value
                ? i18n.value.commands.timing.offsetMs
                : i18n.value.commands.timing.time,
        read: () => (isFirstSection.value ? props.draft.offset : sectionTimeS.value),
        format: (value) => (isFirstSection.value ? formatOffsetMs(value) : formatTime(value)),
        parse: (text) => {
            if (isFirstSection.value) {
                const parsedMs = parseDecimalInput(text)
                return parsedMs === null ? null : msToSeconds(parsedMs)
            }
            return parseTimeInput(text)
        },
        invalidMessage: () =>
            isFirstSection.value
                ? i18n.value.commands.timing.invalidOffset
                : i18n.value.commands.timing.invalidTime,
        step: (text, dir) => {
            // The displayed time is rounded. Stepping back must restore the exact marker.
            const typed = fieldSpecs.time.parse(text)
            return addDecimal(typed ?? sectionTimeS.value, dir / 1000)
        },
    },
    beat: {
        label: () => i18n.value.modals.form.beat.label,
        read: (cur) => (cur ? cur.beat : null),
        format: (value) => (isFirstSection.value ? '1' : formatSectionBeat(value)),
        parse: (text) => {
            const parsedDisplayed = parseDecimalInput(text)
            if (parsedDisplayed === null) return null
            const chartBeat = fromDisplayedBeat(parsedDisplayed)
            return Number.isFinite(chartBeat) && chartBeat > 0 && chartBeat <= maxBeat
                ? chartBeat
                : null
        },
        invalidMessage: () => i18n.value.commands.timing.invalidBeat,
        step: (text, dir, cur) => {
            const baseDisp = parseDecimalInput(text) ?? toDisplayedBeat(cur.beat)
            const nextDisp = stepNumber(roundBoundary(baseDisp), dir, {
                min: 1,
                max: toDisplayedBeat(maxBeat),
                step: 1,
            })
            const nextBeat = fromDisplayedBeat(nextDisp)
            return nextBeat > 0 ? nextBeat : null
        },
    },
    bpm: {
        label: () => i18n.value.modals.form.bpm.label,
        read: (cur) => (cur ? cur.bpm : null),
        format: formatSectionBpm,
        parse: (text) => {
            const parsed = parseDecimalInput(text)
            return parsed !== null && isValidTimingBpm(parsed) ? parsed : null
        },
        invalidMessage: () => interpolateRaw(i18n.value.commands.timing.invalidBpm, MAX_TIMING_BPM),
        step: (text, dir, cur) =>
            stepNumber(roundBoundary(parseDecimalInput(text) ?? cur.bpm), dir, {
                min: MIN_TIMING_BPM,
                max: MAX_TIMING_BPM,
                step: 1,
            }),
    },
    meter: {
        label: () => i18n.value.commands.timing.meter,
        read: (cur) => (cur ? cur.meter : null),
        format: formatNumber,
        parse: (text) => {
            const parsed = parseDecimalInput(text)
            return parsed !== null && isValidTimingMeter(parsed) ? parsed : null
        },
        invalidMessage: () => interpolateRaw(i18n.value.commands.timing.invalidMeter, maxMeter),
        step: (text, dir, cur) => {
            const next = stepNumber(roundBoundary(parseDecimalInput(text) ?? cur.meter), dir, {
                min: 0,
                exclusiveMin: true,
                max: maxMeter,
                step: 1,
            })
            return isValidTimingMeter(next) ? next : null
        },
    },
}

// Blur commits before the next field receives input. Keep a rejected value for
// correction until the user edits another field or cancels it.
type FieldEdit = { field: InspectorField; text: string; error?: string }
const edit = shallowRef<FieldEdit>()
const editingTime = ref(false)
const pendingEdit = computed(() => {
    const current = edit.value
    if (!current) return
    const { field, text } = current
    return { field, value: fieldSpecs[field].parse(text) }
})
const validationMessage = computed(() => edit.value?.error ?? null)
const invalid = (field: InspectorField) => edit.value?.field === field && !!edit.value.error

const draftText = (field: InspectorField) => {
    const spec = fieldSpecs[field]
    const value = spec.read(anchor.value)
    return value === null ? '' : spec.format(value)
}

const fieldText = (field: InspectorField) =>
    edit.value?.field === field ? edit.value.text : draftText(field)

// Once Undo restores the field value, the next Undo acts on the draft.
// Allow the browser to redo the typing only on that same draft.
let textRedoAt: TimingDraft | undefined

watch(
    () => props.selectedIndex,
    () => {
        props.settleStep('commit')
        textRedoAt = undefined
        edit.value = undefined
    },
)

const onFieldFocus = (field: InspectorField, event: FocusEvent) => {
    editingTime.value = field === 'time'
    const input = event.target as HTMLInputElement | null
    if (input && !input.readOnly) input.select()
}

const hasTextHistory = (redo: boolean) => {
    const current = edit.value
    if (current) return document.activeElement?.id === `${ids}-${current.field}`
    return redo && textRedoAt === props.draft
}

const onFieldInput = (field: InspectorField, event: InputEvent) => {
    if (isFieldReadOnly(field)) return
    const text = (event.target as HTMLInputElement).value
    const restored = event.inputType === 'historyUndo' && text === draftText(field)
    textRedoAt = restored ? props.draft : undefined
    edit.value = restored ? undefined : { field, text }
}

// WebKit can undo typing in two fields in the same keystroke.
const onBeforeInput = (event: InputEvent) => {
    if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return
    if (
        event.target !== document.activeElement ||
        !hasTextHistory(event.inputType === 'historyRedo')
    )
        event.preventDefault()
}

const commitField = (field: InspectorField): boolean => {
    const current = edit.value
    if (current?.field !== field) return true
    const spec = fieldSpecs[field]
    const value = spec.parse(current.text)
    const error = value === null ? spec.invalidMessage() : props.applyField(field, value)
    if (error) {
        edit.value = { ...current, error }
        return false
    }
    edit.value = undefined
    return true
}

const commitPendingField = (): boolean => {
    props.settleStep('commit')
    const field = edit.value?.field
    if (!field || commitField(field)) return true
    document.getElementById(`${ids}-${field}`)?.focus({ preventScroll: true })
    return false
}

const focusDialogRoot = (el: EventTarget | null) => {
    const target =
        el instanceof HTMLElement
            ? el.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]')
            : null
    if (target) target.focus({ preventScroll: true })
    else if (el instanceof HTMLElement) el.blur()
}

const isInspectorInput = (el: Element | null): el is HTMLInputElement =>
    el instanceof HTMLInputElement && !!inspectorEl.value?.contains(el)

const revertPendingField = (): boolean => {
    const active = document.activeElement
    const wasStepping = props.settleStep('cancel')
    if (!wasStepping && !edit.value) {
        if (!isInspectorInput(active)) return false
        focusDialogRoot(active)
        return true
    }
    edit.value = undefined
    if (active instanceof HTMLElement) focusDialogRoot(active)
    return true
}

const onFieldKeydown = (field: InspectorField, event: KeyboardEvent) => {
    if (event.key === 'Enter') {
        event.preventDefault()
        props.settleStep('commit')
        if (commitField(field)) focusDialogRoot(event.target)
        return
    }
    if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        revertPendingField()
        return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    if (isFieldReadOnly(field)) return
    event.preventDefault()
    const cur = anchor.value
    if (!cur) return
    const spec = fieldSpecs[field]
    const typed = edit.value?.field === field ? edit.value.text : ''
    const next = spec.step(typed, event.key === 'ArrowUp' ? 1 : -1, cur)
    if (next === null) return
    if (props.previewStep(field, next) || invalid(field)) edit.value = undefined
}

const onFieldKeyup = (event: KeyboardEvent) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        props.settleStep('commit')
    }
}

const onFieldBlur = (field: InspectorField) => {
    textRedoAt = undefined
    editingTime.value = false
    props.settleStep('commit')
    commitField(field)
}

// Some decimal keyboards omit the minus key.
const toggleOffsetSign = () => {
    if (!isFirstSection.value) return
    const current = edit.value
    if (current?.field === 'time') {
        const text = current.text.trim()
        edit.value = {
            field: 'time',
            text: text.startsWith('-') ? text.slice(1) : text.replace(/^\+?/, '-'),
        }
        commitField('time')
    } else {
        props.applyField('time', -props.draft.offset)
    }
}

defineExpose({
    hasTextHistory,
    commitPendingField,
    revertPendingField,
    pendingEdit,
    validationMessage,
    editingTime,
})
</script>

<template>
    <!-- 4 fields across all 4 forms (2x2 in `two`/`land`, 4-col in `one`/`short`) -->
    <div
        ref="inspectorEl"
        class="grid h-full items-center bg-modal"
        :data-short="isLand || form === 'short' || undefined"
        :class="
            isCompact
                ? 'grid-cols-[6.375rem_repeat(2,minmax(0,1fr))_3.625rem] gap-x-0.5 px-1 [&_input]:tracking-tighter'
                : isLand
                  ? 'grid-cols-[minmax(6.375rem,1fr)_minmax(0,1fr)] gap-x-1 gap-y-0.5 px-1 py-px [&_input]:tracking-tighter'
                  : 'grid-cols-[minmax(6.5rem,1fr)_minmax(0,1fr)] gap-x-2 gap-y-1 px-3 py-1'
        "
        :data-timing-inspector="isCompact ? 'dock' : 'side'"
    >
        <div v-for="field in fieldOrder" :key="field" class="flex min-w-0 flex-col">
            <label :for="`${ids}-${field}`" class="truncate text-[11px] font-bold text-fg/80">
                {{ fieldSpecs[field].label() }}
            </label>
            <div class="relative flex min-w-0 items-center">
                <input
                    :id="`${ids}-${field}`"
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    spellcheck="false"
                    class="field h-8 w-full min-w-0 rounded-full text-base tabular-nums sm:text-sm"
                    :class="[
                        isCompact || (isLand && field === 'beat')
                            ? 'px-0.75'
                            : isLand || field === 'time'
                              ? 'px-1.5'
                              : 'px-2.5',
                        isFieldReadOnly(field) && 'bg-recess text-fg/80 shadow-none',
                        field === 'time' &&
                            isFirstSection &&
                            (isCompact || isLand ? 'enabled:pr-6' : 'enabled:pr-7'),
                    ]"
                    :value="fieldText(field)"
                    :readonly="isFieldReadOnly(field)"
                    :aria-readonly="isFieldReadOnly(field) || undefined"
                    :aria-invalid="invalid(field) || undefined"
                    :aria-describedby="invalid(field) ? errorId : undefined"
                    :aria-description="field === 'time' ? timeHint : undefined"
                    :[`data-timing-${field}-input`]="''"
                    :data-timing-offset-input="field === 'time' && isFirstSection ? '' : undefined"
                    @focus="onFieldFocus(field, $event)"
                    @beforeinput="onBeforeInput"
                    @input="onFieldInput(field, $event)"
                    @blur="onFieldBlur(field)"
                    @keydown="onFieldKeydown(field, $event)"
                    @keyup="onFieldKeyup"
                />
                <button
                    v-if="field === 'time' && isFirstSection"
                    type="button"
                    class="ghost focus-out absolute right-0 flex size-6 items-center justify-center rounded-full text-xs font-bold before:absolute before:-inset-2 disabled:invisible"
                    :aria-label="i18n.commands.timing.toggleSign"
                    :title="i18n.commands.timing.toggleSign"
                    data-timing-offset-sign
                    @mousedown.prevent
                    @pointerdown.prevent
                    @click="toggleOffsetSign"
                >
                    ±
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped>
@container (max-width: 22.99rem) {
    [data-timing-inspector='dock'] {
        grid-template-columns: minmax(6.375rem, 1fr) minmax(0, 1fr);
        gap: 0.25rem;
        padding-block: 0.25rem;
    }
}
[data-timing-inspector] > div {
    gap: 0.125rem;
}
label {
    line-height: 1.25;
}
[data-short] > div {
    gap: 1px;
}
[data-short] label {
    line-height: 1;
}
</style>
