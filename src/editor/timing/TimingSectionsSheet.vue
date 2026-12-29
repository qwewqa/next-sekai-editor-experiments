<script setup lang="ts">
import { computed, nextTick, useId, useTemplateRef, watch } from 'vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { i18n } from '../../i18n'
import { formatTime } from '../../utils/format'
import { roundBoundary } from '../../state/integrals/bpms'
import { formatCount } from '../../utils/size'
import SeparatedText from '../SeparatedText.vue'
import CloseIcon from '../workspace/CloseIcon.vue'
import { formatSectionBpm, formatTimingMeter, getAnchorTimesS } from './core'
import TimingLockButton from './TimingLockButton.vue'
import type { TimingAnchor, TimingDraft, TimingSuggestion } from './types'

const props = defineProps<{
    mode: 'inline' | 'popup'
    draft: TimingDraft
    selectedRowId: string
    shiftId?: string
    previewing: boolean
    suggestions: readonly TimingSuggestion[]
    lockButton: { locked: boolean; disabled: boolean }
}>()

const emit = defineEmits<{
    selectSection: [anchorId: string]
    addSection: []
    deleteSection: [index: number]
    selectSuggestion: [id: string]
    useSuggestion: [suggestion: TimingSuggestion]
    dismissSuggestion: [id: string]
    setLockLater: [locked: boolean]
}>()

const id = useId()
const listEl = useTemplateRef<HTMLDivElement>('listEl')
const anchorTimes = computed(() => getAnchorTimesS(props.draft))
const meterLabel = (meter: number) =>
    formatTimingMeter(meter, i18n.value.commands.timing.meterShort)
const sectionLabel = (anchor: TimingAnchor, index: number) => {
    const prev = props.draft.anchors[index - 1]
    if (prev?.bpm === anchor.bpm) {
        if (prev.meter !== anchor.meter) return meterLabel(anchor.meter)
        const bars = roundBoundary((anchor.beat - prev.beat) / prev.meter)
        if (!Number.isInteger(bars)) return i18n.value.commands.timing.barStart
    }
    return formatSectionBpm(anchor.bpm)
}

const dialogRoot = () =>
    listEl.value?.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]')

// Keep the selected row scrolled into view when selection changes via canvas or keyboard,
// and move DOM focus with it when a keyboard user had focus on a section row button.
watch(
    () => props.selectedRowId,
    async () => {
        const active = document.activeElement
        const hadRowFocus =
            active instanceof HTMLButtonElement &&
            !!listEl.value?.contains(active) &&
            !!active.closest('[data-timing-section-row]')
        await nextTick()
        if (document.activeElement?.closest('[data-timing-suggestion-row]')) return
        const activeRow = listEl.value?.querySelector<HTMLElement>('[data-selected="true"]')
        activeRow?.scrollIntoView({ block: 'nearest' })
        if (hadRowFocus) {
            activeRow?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
        }
    },
    { immediate: true },
)
</script>

<template>
    <div
        class="flex min-h-0 flex-1 flex-col"
        :class="mode === 'popup' ? 'gap-1.5 p-1 text-sm' : ''"
        data-timing-sections
    >
        <div
            class="flex shrink-0 items-center justify-between gap-2 px-3"
            :class="mode === 'inline' ? 'h-10 border-b border-fg/15' : 'py-1'"
        >
            <span class="truncate text-xs font-bold text-fg/80 tabular-nums">
                {{
                    previewing
                        ? i18n.commands.timing.existingSections
                        : i18n.commands.timing.sections
                }}
                ({{ formatCount(draft.anchors.length) }})
            </span>
            <button
                type="button"
                class="btn btn-secondary focus-out relative h-7 shrink-0 rounded-full px-2.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                :disabled="previewing"
                data-timing-add-section
                @mousedown.prevent
                @click="emit('addSection')"
            >
                {{ i18n.commands.timing.addSection }}
            </button>
        </div>

        <!-- Reserve scrollbar space so the list keeps its width as sections are added. -->
        <div
            ref="listEl"
            v-focus-rescue="dialogRoot"
            class="flex min-h-0 flex-1 flex-col gap-1 px-2 py-1.5 text-xs"
            :class="mode === 'inline' ? 'overflow-y-scroll' : 'max-h-60 overflow-y-auto'"
        >
            <div
                v-for="(anchor, index) in draft.anchors"
                :key="anchor.id"
                class="flex items-center gap-1 rounded-full p-0.5"
                :class="anchor.id === selectedRowId ? 'row-current' : ''"
                :data-timing-section-row="index"
                :data-selected="anchor.id === selectedRowId ? 'true' : undefined"
            >
                <button
                    :id="`${id}-section-${index}`"
                    type="button"
                    class="ghost focus-edge flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-full px-2 text-left leading-tight tabular-nums"
                    :aria-current="anchor.id === selectedRowId || undefined"
                    :title="`${formatSectionBpm(anchor.bpm)} BPM · ${meterLabel(anchor.meter)}`"
                    @click="emit('selectSection', anchor.id)"
                >
                    <span class="w-4 shrink-0 text-right text-fg/80">{{ index + 1 }}</span>
                    <span
                        class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2"
                    >
                        <span class="text-fg/80">{{
                            formatTime(anchorTimes[index] ?? draft.offset)
                        }}</span>
                        <span class="font-semibold text-fg">{{ sectionLabel(anchor, index) }}</span>
                    </span>
                </button>
                <div class="flex size-8 shrink-0 items-center justify-center">
                    <button
                        v-if="index > 0 && !previewing"
                        type="button"
                        class="ghost focus-out flex size-8 items-center justify-center rounded-full"
                        :aria-label="i18n.commands.timing.deleteSection"
                        :title="i18n.commands.timing.deleteSection"
                        :aria-describedby="`${id}-section-${index}`"
                        :data-timing-section-delete="index"
                        @click="emit('deleteSection', index)"
                    >
                        <CloseIcon class="size-3.5" />
                    </button>
                </div>
            </div>

            <div
                v-if="suggestions.length"
                :id="`${id}-suggestions`"
                class="mt-1.5 px-2 text-xs font-bold text-fg/80"
            >
                {{ i18n.commands.timing.suggestions }}
            </div>
            <div
                v-for="(sug, idx) in suggestions"
                :key="sug.id"
                class="flex items-center gap-1 rounded-full border border-dashed border-fg/25 px-1.5 py-0.5 tabular-nums"
                :class="{ 'row-current': sug.id === selectedRowId }"
                :data-selected="sug.id === selectedRowId ? 'true' : undefined"
                :data-timing-suggestion-row="idx"
            >
                <button
                    :id="`${id}-suggestion-${idx}`"
                    type="button"
                    class="ghost focus-edge flex min-h-8 min-w-0 flex-1 items-center justify-between gap-1 rounded-full px-2 text-left leading-tight text-fg"
                    :data-timing-suggestion-jump="idx"
                    :aria-current="sug.id === selectedRowId || undefined"
                    :aria-describedby="`${id}-suggestions`"
                    @click="emit('selectSuggestion', sug.id)"
                >
                    <SeparatedText
                        :text="[
                            formatTime(sug.timeS),
                            formatSectionBpm(sug.bpm),
                            meterLabel(sug.meter),
                        ]"
                    />
                </button>
                <button
                    type="button"
                    class="btn btn-secondary focus-out relative h-6.5 shrink-0 rounded-full px-2 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                    :aria-describedby="
                        sug.id === selectedRowId && shiftId
                            ? `${id}-suggestion-${idx} ${shiftId}`
                            : `${id}-suggestion-${idx}`
                    "
                    :data-timing-suggestion-use="idx"
                    :disabled="previewing && selectedRowId !== sug.id"
                    @click="emit('useSuggestion', sug)"
                >
                    {{ i18n.commands.timing.useSuggestion }}
                </button>
                <button
                    type="button"
                    class="ghost focus-out relative ml-1 flex size-6.5 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-y-1.5 before:-right-1.5 before:-left-1"
                    :aria-label="i18n.commands.timing.dismissSuggestion"
                    :title="i18n.commands.timing.dismissSuggestion"
                    :aria-describedby="`${id}-suggestion-${idx}`"
                    :data-timing-suggestion-dismiss="idx"
                    @click="emit('dismissSuggestion', sug.id)"
                >
                    <CloseIcon class="size-3" />
                </button>
            </div>
        </div>

        <div v-if="mode === 'popup'" class="border-t border-fg/15 px-3 pt-1.5">
            <TimingLockButton
                v-bind="lockButton"
                data-timing-lock-later-popup
                @update:locked="emit('setLockLater', $event)"
            />
        </div>
    </div>
</template>
