<script setup lang="ts">
import { computed, nextTick, useTemplateRef, watch } from 'vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { i18n } from '../../i18n'
import { formatBpm } from '../../utils/format'
import { formatCount } from '../../utils/size'
import CloseIcon from '../workspace/CloseIcon.vue'
import { formatSectionTimeS, getAnchorTimesS } from './core'
import type { TimingDraft, TimingSuggestion } from './types'

const props = defineProps<{
    mode: 'inline' | 'popup'
    draft: TimingDraft
    selectedAnchorId: string
    suggestions: readonly TimingSuggestion[]
    lockLater: boolean
}>()

const emit = defineEmits<{
    selectSection: [anchorId: string, timeS: number]
    addSection: []
    deleteSection: [index: number]
    useSuggestion: [suggestion: TimingSuggestion]
    dismissSuggestion: [id: string]
    toggleLockLater: []
}>()

const listEl = useTemplateRef<HTMLDivElement>('listEl')
const anchorTimes = computed(() => getAnchorTimesS(props.draft))
const dialogRoot = () =>
    listEl.value?.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]')

const formatCompactBpm = (bpm: number) => formatBpm(Number(bpm.toFixed(3)))

// Keep the selected row scrolled into view when selection changes via canvas or keyboard,
// and move DOM focus with it when a keyboard user had focus on a section row button.
watch(
    () => props.selectedAnchorId,
    async () => {
        const active = document.activeElement
        const hadRowFocus =
            active instanceof HTMLButtonElement &&
            !!listEl.value?.contains(active) &&
            !!active.closest('[data-timing-section-row]') &&
            !active.hasAttribute('data-timing-section-delete')
        await nextTick()
        const activeRow = listEl.value?.querySelector<HTMLElement>('[data-selected="true"]')
        activeRow?.scrollIntoView({ block: 'nearest' })
        if (hadRowFocus) {
            activeRow?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
        }
    },
)
</script>

<template>
    <div
        class="flex min-h-0 flex-1 flex-col"
        :class="mode === 'popup' ? 'gap-1.5 p-1 text-sm' : ''"
        data-timing-sections
    >
        <!-- Header row: fixed 40px in inline mode -->
        <div
            class="flex shrink-0 items-center justify-between gap-2 px-3"
            :class="mode === 'inline' ? 'h-10 border-b border-fg/15' : 'py-1'"
        >
            <span class="truncate text-xs font-bold text-fg/80 tabular-nums">
                {{ i18n.commands.timing.sections }} ({{ formatCount(draft.anchors.length) }})
            </span>
            <button
                type="button"
                class="btn btn-secondary focus-out relative h-7 shrink-0 rounded-full px-2.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                data-timing-add-section
                @mousedown.prevent
                @click="emit('addSection')"
            >
                {{ i18n.commands.timing.addSection }}
            </button>
        </div>

        <!-- Always-scrolling section list (overflow-y: scroll prevents scrollbar width jumps on Safari 16+) -->
        <div
            ref="listEl"
            v-focus-rescue="dialogRoot"
            class="flex min-h-0 flex-1 flex-col gap-1 px-2 py-1.5 text-xs"
            :class="mode === 'inline' ? 'overflow-y-scroll' : 'max-h-60 overflow-y-auto'"
        >
            <div
                v-for="(anchor, index) in draft.anchors"
                :key="anchor.id"
                class="group flex items-center gap-1 rounded-full p-0.5"
                :class="anchor.id === selectedAnchorId ? 'row-current' : ''"
                :data-timing-section-row="index"
                :data-selected="anchor.id === selectedAnchorId ? 'true' : undefined"
            >
                <button
                    type="button"
                    class="ghost focus-edge flex h-8 min-w-0 flex-1 items-center gap-2 rounded-full px-2 text-left tabular-nums"
                    @click="emit('selectSection', anchor.id, anchorTimes[index] ?? draft.offset)"
                >
                    <span class="w-4 shrink-0 text-right text-fg/80">{{ index + 1 }}</span>
                    <span class="shrink-0 text-fg/80">{{
                        formatSectionTimeS(anchorTimes[index] ?? draft.offset)
                    }}</span>
                    <span class="min-w-0 flex-1 truncate text-right font-semibold text-fg">
                        {{ formatCompactBpm(anchor.bpm) }}
                    </span>
                </button>
                <div class="flex size-8 shrink-0 items-center justify-center">
                    <button
                        v-if="index > 0"
                        type="button"
                        class="ghost focus-out flex size-8 items-center justify-center rounded-full"
                        :class="
                            anchor.id === selectedAnchorId
                                ? 'opacity-100'
                                : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                        "
                        :aria-label="i18n.commands.timing.deleteSection"
                        :title="i18n.commands.timing.deleteSection"
                        :data-timing-section-delete="index"
                        @click="emit('deleteSection', index)"
                    >
                        <CloseIcon class="size-3.5" />
                    </button>
                </div>
            </div>

            <!-- Unified model suggestions -->
            <template v-if="suggestions.length > 0">
                <div class="mt-1.5 px-2 text-xs font-bold text-fg/80">
                    {{ i18n.commands.timing.suggestions }}
                </div>
                <div
                    v-for="(sug, idx) in suggestions"
                    :key="sug.id"
                    class="flex items-center gap-1 rounded-full border border-dashed border-fg/25 px-1.5 py-0.5 tabular-nums"
                    :data-timing-suggestion-row="idx"
                >
                    <span class="min-w-0 flex-1 truncate pl-1 text-fg/80">
                        {{ formatSectionTimeS(sug.timeS) }} · {{ formatCompactBpm(sug.bpm) }}
                    </span>
                    <button
                        type="button"
                        class="btn btn-secondary focus-out relative h-6.5 shrink-0 rounded-full px-2 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                        :data-timing-suggestion-use="idx"
                        @click="emit('useSuggestion', sug)"
                    >
                        {{ i18n.commands.timing.useSuggestion }}
                    </button>
                    <button
                        type="button"
                        class="ghost focus-out relative flex size-6.5 shrink-0 items-center justify-center rounded-full before:absolute before:-inset-1.5"
                        :aria-label="i18n.commands.timing.dismissSuggestion"
                        :title="i18n.commands.timing.dismissSuggestion"
                        :data-timing-suggestion-dismiss="idx"
                        @click="emit('dismissSuggestion', sug.id)"
                    >
                        <CloseIcon class="size-3" />
                    </button>
                </div>
            </template>
        </div>

        <!-- Labeled Lock Later Sections toggle inside compact popup -->
        <div v-if="mode === 'popup'" class="border-t border-fg/15 pt-1.5">
            <button
                type="button"
                class="btn btn-secondary btn-toggle flex h-8 w-full items-center justify-center gap-1.5 rounded-full px-3 text-xs"
                :aria-pressed="lockLater"
                data-timing-lock-later-popup
                @mousedown.prevent
                @click="emit('toggleLockLater')"
            >
                <svg class="size-3.5 shrink-0 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                    <path
                        d="M5 7V5a3 3 0 1 1 6 0v2h.5A1.5 1.5 0 0 1 13 8.5v5A1.5 1.5 0 0 1 11.5 15h-7A1.5 1.5 0 0 1 3 13.5v-5A1.5 1.5 0 0 1 4.5 7H5Zm1.5 0h3V5a1.5 1.5 0 1 0-3 0v2Z"
                    />
                </svg>
                <span class="truncate">{{ i18n.commands.timing.lockLater }}</span>
            </button>
        </div>
    </div>
</template>
