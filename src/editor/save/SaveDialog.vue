<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, useTemplateRef } from 'vue'
import type { SaveSizeEstimate } from '../../local/save/estimate'
import { i18n } from '../../i18n'
import BaseModal from '../../modals/BaseModal.vue'
import { inlineName } from '../../utils/inlineName'
import { interpolateRaw } from '../../utils/interpolate'
import { formatSize } from '../../utils/size'
import { nameProblem, showsAtOnce } from '../commands/exportLevel/fileName'
import type { SaveDialogInput, SaveDialogResult } from './dialogs'
import { totalOf } from './total'

// File Name sets the project filename. The session name comes from Level Info.
const props = defineProps<{ input: SaveDialogInput }>()

const emit = defineEmits<{ close: [result: SaveDialogResult] }>()

const ids = useId()
const field = useTemplateRef<HTMLInputElement>('field')

// --- File Name. A typed ".nxsp" is not doubled; an empty field means its placeholder.
const value = ref(props.input.name)
const stem = computed(() => (value.value || props.input.placeholder).replace(/\.nxsp$/i, ''))
const problem = computed(() => nameProblem(value.value.replace(/\.nxsp$/i, '')))

// A forbidden character or a reserved name shows at once; the edge and length reasons after a
// short pause, on blur or on submit, so typing "Coconut (Master)" never flashes one at a space.
const revealed = ref(false)
let pause: ReturnType<typeof setTimeout> | undefined
const onInput = () => {
    revealed.value = false
    clearTimeout(pause)
    pause = setTimeout(() => (revealed.value = true), 500)
}
const reveal = () => {
    clearTimeout(pause)
    revealed.value = true
}
const shownProblem = computed(() =>
    problem.value && (revealed.value || showsAtOnce(problem.value)) ? problem.value : undefined,
)
const problemText = computed(() => {
    const shown = shownProblem.value
    if (!shown) return ''
    const messages = i18n.value.name
    if (shown.reason === 'invalidChar') return interpolateRaw(messages.invalidChar, shown.char)
    if (shown.reason === 'reserved') return interpolateRaw(messages.reserved, shown.name)
    return messages[shown.reason]
})

const history = ref(props.input.history.kind === 'available' && props.input.history.ticked)
const bgm = ref(props.input.bgm.kind === 'held' && props.input.bgm.ticked)
const historyRow = computed(() => props.input.history)
const bgmRow = computed(() => props.input.bgm)
const historyDisabled = computed(
    () => historyRow.value.kind !== 'available' || historyRow.value.locked,
)
const bgmDisabled = computed(() => bgmRow.value.kind !== 'held')

// --- The size preview: never blocking; a cached estimate shows at once and is refreshed.
const estimate = ref<SaveSizeEstimate | undefined>(props.input.estimate.cached)
const failed = ref(false)
let closed = false
// Ends a load still waiting for its count (an open's import) once the dialog closes.
const loading = new AbortController()
onMounted(async () => {
    const loaded = await props.input.estimate.load(loading.signal).catch(() => undefined)
    if (closed) return
    if (loaded) estimate.value = loaded
    else if (!estimate.value) failed.value = true
})

// The steps come with the estimate: until it has them the row shows no number, never "0 steps".
const historyDetail = computed(() => {
    if (historyRow.value.kind === 'insecure' || !estimate.value) return ''
    return interpolateRaw(
        i18n.value.save.historySize,
        estimate.value.steps,
        formatSize(estimate.value.history),
    )
})
// The BGM's size is on the label's line, as History's is; the file name is the second line.
const bgmSizeText = computed(() => {
    const bytes = estimate.value?.bgm
    return bgmRow.value.kind === 'held' && bytes !== undefined ? formatSize(bytes) : ''
})

// The total follows the ticks at once, with no new estimate.
const total = computed(() => {
    const sizes = estimate.value
    if (!sizes) return
    return totalOf(sizes, { history: history.value, bgm: bgm.value })
})
const totalText = computed(() =>
    total.value === undefined
        ? i18n.value.save.sizePending
        : interpolateRaw(i18n.value.save.sizeTotal, formatSize(total.value)),
)

const historyReason = computed(() => {
    const row = historyRow.value
    if (row.kind === 'insecure') return i18n.value.save.noHistoryHere
    return row.keptIn ? interpolateRaw(i18n.value.save.keptOptions, inlineName(row.keptIn)) : ''
})

const bgmName = computed(() => (bgmRow.value.kind === 'held' ? inlineName(bgmRow.value.name) : ''))
const rowDescription = (row: string, size: string, detail: string) =>
    [size && `${ids}-${row}-size`, detail && `${ids}-${row}`].filter(Boolean).join(' ') || undefined

const described = computed(() => {
    const idsForName = props.input.lines.map((_, i) => `${ids}-line-${i}`)
    if (shownProblem.value) idsForName.push(`${ids}-problem`)
    return idsForName.join(' ') || undefined
})

const title = computed(() =>
    props.input.kind === 'saveAs' ? i18n.value.save.titleAs : i18n.value.commands.save.title,
)

const submit = () => {
    if (problem.value) {
        reveal()
        field.value?.focus()
        return
    }
    emit('close', {
        action: 'save',
        fileName: `${stem.value}.nxsp`.normalize('NFC'),
        history: history.value,
        bgm: bgm.value,
    })
}

const cancel = () => {
    emit('close', undefined)
}

onBeforeUnmount(() => {
    closed = true
    loading.abort()
    clearTimeout(pause)
})

const buttonClass = 'btn h-9 min-w-24 max-w-full truncate rounded-full px-3'
const rowClass = 'row-select relative flex min-h-10 items-start gap-3 rounded-xl px-3 py-2'
const boxClass =
    'pointer-events-none relative mt-0.5 size-4 shrink-0 rounded-sm border-2 border-fg after:absolute after:inset-0.5 after:scale-0 after:rounded-[1px] after:bg-fg after:transition-transform peer-checked:after:scale-100 peer-disabled:opacity-50'
</script>

<template>
    <BaseModal :title="title" @close="cancel">
        <form
            :id="ids"
            novalidate
            class="flex flex-col gap-4"
            data-save-dialog
            @submit.prevent="submit"
        >
            <p v-for="(line, i) in input.lines" :id="`${ids}-line-${i}`" :key="i" data-save-line>
                {{ line() }}
            </p>

            <div class="flex flex-col gap-1">
                <!-- Label and field share a row while the field keeps about 12rem. -->
                <label class="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span class="shrink-0">{{ i18n.save.fileName }}</span>
                    <span class="flex min-w-[min(12rem,100%)] flex-1 items-center gap-1.5">
                        <input
                            ref="field"
                            v-model="value"
                            class="field w-full min-w-0 appearance-none rounded-full px-4 py-1"
                            type="text"
                            spellcheck="false"
                            autocomplete="off"
                            :placeholder="input.placeholder"
                            :aria-invalid="!!shownProblem"
                            :aria-describedby="described"
                            data-save-name
                            @input="onInput"
                            @blur="reveal"
                            @keydown.enter="reveal"
                        />
                        <span class="shrink-0" aria-hidden="true">.nxsp</span>
                    </span>
                </label>
                <p
                    v-if="shownProblem"
                    :id="`${ids}-problem`"
                    role="alert"
                    class="text-sm text-danger"
                    data-save-problem
                >
                    {{ problemText }}
                </p>
            </div>

            <fieldset class="-mx-3 flex min-w-0 flex-col">
                <legend class="sr-only">{{ i18n.save.include }}</legend>
                <label :class="rowClass" data-save-row="history">
                    <input
                        v-model="history"
                        type="checkbox"
                        class="peer absolute inset-0 size-full opacity-0"
                        :disabled="historyDisabled"
                        :aria-labelledby="`${ids}-history-label`"
                        :aria-describedby="rowDescription('history', historyDetail, historyReason)"
                    />
                    <span :class="boxClass" aria-hidden="true" />
                    <span class="pointer-events-none flex min-w-0 flex-1 flex-col">
                        <span class="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
                            <span :id="`${ids}-history-label`">{{ i18n.save.history }}</span>
                            <span
                                v-if="historyDetail"
                                :id="`${ids}-history-size`"
                                class="text-fg/80"
                                data-save-size
                                >{{ historyDetail }}</span
                            >
                        </span>
                        <span
                            v-if="historyReason"
                            :id="`${ids}-history`"
                            class="text-sm wrap-anywhere text-fg/80"
                            >{{ historyReason }}</span
                        >
                    </span>
                </label>
                <label v-if="bgmRow.kind !== 'none'" :class="rowClass" data-save-row="bgm">
                    <input
                        v-model="bgm"
                        type="checkbox"
                        class="peer absolute inset-0 size-full opacity-0"
                        :disabled="bgmDisabled"
                        :aria-labelledby="`${ids}-bgm-label`"
                        :aria-describedby="rowDescription('bgm', bgmSizeText, bgmName)"
                    />
                    <span :class="boxClass" aria-hidden="true" />
                    <span class="pointer-events-none flex min-w-0 flex-1 flex-col">
                        <span class="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
                            <span :id="`${ids}-bgm-label`">{{
                                bgmRow.kind === 'notLoaded' ? i18n.save.bgmNotLoaded : i18n.save.bgm
                            }}</span>
                            <span
                                v-if="bgmSizeText"
                                :id="`${ids}-bgm-size`"
                                class="text-fg/80"
                                data-save-size
                                >{{ bgmSizeText }}</span
                            >
                        </span>
                        <span
                            v-if="bgmName"
                            :id="`${ids}-bgm`"
                            class="text-sm break-all text-fg/80"
                            data-save-name-line
                            >{{ bgmName }}</span
                        >
                    </span>
                </label>
            </fieldset>

            <div
                v-if="input.kind !== 'saveToFile' || !failed"
                class="flex flex-wrap items-center justify-end gap-x-3 gap-y-1"
            >
                <button
                    v-if="input.kind !== 'saveToFile'"
                    type="button"
                    class="focus-out mr-auto min-h-9 rounded-xs text-left text-sm underline underline-offset-4"
                    data-save-export
                    @click="emit('close', { action: 'export' })"
                >
                    {{ i18n.commands.exportLevel.title }}
                </button>
                <p v-if="!failed" class="font-medium" aria-live="polite" data-save-total>
                    {{ totalText }}
                </p>
            </div>

            <p v-if="input.peeking" class="text-sm text-fg/80" data-save-peeking>
                {{ i18n.peek.savesCurrent }}
            </p>
        </form>
        <template #footer>
            <div class="flex w-full flex-wrap items-center justify-end gap-2">
                <button type="button" class="btn-secondary" :class="buttonClass" @click="cancel">
                    {{ i18n.modals.confirm.cancel }}
                </button>
                <button
                    :form="ids"
                    type="submit"
                    class="btn-primary"
                    :class="buttonClass"
                    :disabled="!!problem"
                >
                    {{ i18n.commands.save.title }}
                </button>
            </div>
        </template>
    </BaseModal>
</template>
