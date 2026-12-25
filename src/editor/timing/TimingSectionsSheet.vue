<script setup lang="ts">
import { computed } from 'vue'
import { i18n } from '../../i18n'
import type { ReaderV2ChangeCandidate } from '../../tempoDetect/types'
import { formatBpm, formatTime } from '../../utils/format'
import { formatCount } from '../../utils/size'
import CloseIcon from '../workspace/CloseIcon.vue'
import { getAnchorTimesS } from './core'
import type { TimingDraft } from './types'

const props = defineProps<{
    mode: 'inline' | 'overlay'
    draft: TimingDraft
    selectedAnchorId: string
    candidates: readonly ReaderV2ChangeCandidate[]
    canDeleteAt: (index: number) => boolean
    disabled?: boolean
}>()

const emit = defineEmits<{
    selectFlag: [anchorId: string, timeS: number]
    deleteFlag: [index: number]
    acceptCandidate: [candidate: ReaderV2ChangeCandidate]
    close: []
}>()

const anchorTimes = computed(() => getAnchorTimesS(props.draft))
</script>

<template>
    <div
        :class="
            mode === 'overlay'
                ? 'absolute inset-x-2 bottom-2 z-30 flex max-h-[60%] flex-col overflow-hidden rounded-xl bg-modal shadow-xl ring-1 ring-fg/10'
                : 'flex min-h-0 flex-1 flex-col border-t border-fg/15'
        "
        data-timing-sections
    >
        <div
            class="flex shrink-0 items-center justify-between gap-2 px-3 py-2"
            :class="mode === 'overlay' ? 'bg-header font-bold' : 'text-xs font-bold text-fg/80'"
        >
            <span
                >{{ i18n.commands.timing.sections }} ({{ formatCount(draft.anchors.length) }})</span
            >
            <button
                v-if="mode === 'overlay'"
                type="button"
                class="ghost ghost-band flex size-8 items-center justify-center rounded-full"
                :aria-label="i18n.modals.close"
                @click="emit('close')"
            >
                <CloseIcon class="size-3.5" />
            </button>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 pb-2 text-xs">
            <div
                v-for="(anchor, index) in draft.anchors"
                :key="anchor.id"
                class="flex items-center gap-1 rounded-full p-0.5"
                :class="anchor.id === selectedAnchorId ? 'row-current' : ''"
                :data-timing-section-row="index"
            >
                <button
                    type="button"
                    class="ghost focus-edge flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-full px-2.5 text-left tabular-nums"
                    :disabled="disabled"
                    @click="emit('selectFlag', anchor.id, Math.max(0, anchorTimes[index] ?? 0))"
                >
                    <span class="shrink-0 text-fg/80">{{
                        formatTime(Math.max(0, anchorTimes[index] ?? 0))
                    }}</span>
                    <span class="truncate font-semibold text-fg">
                        {{ formatBpm(anchor.bpm) }} · {{ formatBpm(anchor.meter) }}/4
                    </span>
                </button>
                <button
                    v-if="index > 0"
                    type="button"
                    class="ghost focus-out flex size-8 shrink-0 items-center justify-center rounded-full"
                    :aria-label="i18n.commands.timing.deleteFlag"
                    :title="i18n.commands.timing.deleteFlag"
                    :disabled="disabled || !canDeleteAt(index)"
                    :data-timing-section-delete="index"
                    @click="emit('deleteFlag', index)"
                >
                    <CloseIcon class="size-3.5" />
                </button>
                <span v-else class="size-8 shrink-0" aria-hidden="true" />
            </div>

            <template v-if="candidates.length > 0">
                <div class="mt-2 px-1.5 text-xs font-bold text-fg/80">
                    {{ i18n.commands.timing.possibleChanges }}
                </div>
                <div
                    v-for="(cand, idx) in candidates"
                    :key="`${cand.t_s}-${idx}`"
                    class="flex items-center justify-between gap-1.5 rounded-full px-1 py-0.5 tabular-nums"
                    :data-timing-candidate-row="idx"
                >
                    <span class="min-w-0 truncate pl-1.5 text-fg/80">
                        {{ formatTime(cand.t_s) }} · {{ formatBpm(cand.old_bpm) }} →
                        {{ formatBpm(cand.new_bpm) }}
                    </span>
                    <button
                        type="button"
                        class="btn btn-secondary h-7 shrink-0 rounded-full px-2.5 text-xs"
                        :disabled="disabled"
                        :data-timing-candidate-add="idx"
                        @click="emit('acceptCandidate', cand)"
                    >
                        {{ i18n.commands.timing.addChange }}
                    </button>
                </div>
            </template>
        </div>
    </div>
</template>
