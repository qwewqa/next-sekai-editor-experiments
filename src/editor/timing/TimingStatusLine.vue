<script setup lang="ts">
import { computed, useId, useTemplateRef, watch } from 'vue'
import PopupPanel from '../../components/PopupPanel.vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { i18n } from '../../i18n'
import SeparatedText from '../SeparatedText.vue'
import SeverityIcon from '../SeverityIcon.vue'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import WaitBar from '../workspace/WaitBar.vue'
import type { TimingLayoutForm, TimingStatusState } from './types'

const props = defineProps<{
    form: TimingLayoutForm
    detailOpen: boolean
    sectionsOpen: boolean
    status: TimingStatusState | null
    error?: string | null
    errorId: string
    errorDetail?: string
    liveAnnouncement: string
}>()

const emit = defineEmits<{
    action: [kind: TimingStatusState['kind']]
    cancelPreview: []
    reviewSuggestions: [event: MouseEvent]
    togglePopup: [kind: 'detail', event: MouseEvent]
    closePopup: [restore: boolean, outsidePointer?: boolean]
}>()

const statusLabelId = `${useId()}-status`
const statusEl = useTemplateRef<HTMLDivElement>('statusEl')
const detailTrigger = useTemplateRef<HTMLButtonElement>('detailTrigger')

const dialogRoot = () =>
    statusEl.value?.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]')

watch(
    () => props.errorDetail,
    (detail) => {
        if (!detail && props.detailOpen) emit('closePopup', false)
    },
)

const previewing = computed(
    () => props.status?.kind === 'fitPreview' || props.status?.kind === 'suggestionPreview',
)
const grouped = computed(() => previewing.value || props.status?.message.includes(' · '))
</script>

<template>
    <div
        ref="statusEl"
        class="@container relative shrink-0 bg-modal text-xs text-fg/80"
        data-timing-status-line
    >
        <div
            v-if="status?.kind === 'analyzing'"
            class="pointer-events-none absolute inset-x-0 top-0 h-0.75 overflow-hidden"
            data-timing-detect-progress
        >
            <WaitBar :value="status.progressPercent" :labelledby="statusLabelId" />
        </div>

        <div
            v-if="status || error"
            class="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 border-t border-fg/15 px-1.5 py-1"
        >
            <div v-if="status" class="flex min-w-0 flex-1 items-center gap-1">
                <SeverityIcon
                    v-if="status.severity"
                    :severity="status.severity"
                    class="size-3.5 shrink-0"
                />
                <button
                    v-if="status.kind === 'analysisError' && errorDetail"
                    ref="detailTrigger"
                    v-focus-rescue="dialogRoot"
                    type="button"
                    class="ghost focus-edge flex min-h-7 min-w-0 items-center gap-1 rounded-full px-1.5 text-left text-fg"
                    aria-haspopup="dialog"
                    :aria-expanded="detailOpen"
                    :title="i18n.preview.errorDetails"
                    data-timing-detect-error
                    @click="emit('togglePopup', 'detail', $event)"
                >
                    <span class="leading-tight text-balance">{{ status.message }}</span>
                    <ChevronIcon direction="right" class="size-2.5 shrink-0" />
                </button>
                <button
                    v-else-if="status.kind === 'suggestions'"
                    v-focus-rescue="dialogRoot"
                    type="button"
                    class="ghost focus-edge flex min-h-7 min-w-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-left text-fg"
                    :aria-haspopup="form === 'two' ? undefined : 'dialog'"
                    :aria-expanded="form === 'two' ? undefined : sectionsOpen"
                    @mousedown.prevent
                    @click="emit('reviewSuggestions', $event)"
                >
                    <span class="leading-tight text-balance">{{ status.message }}</span>
                    <ChevronIcon direction="right" class="size-2.5 shrink-0" />
                </button>
                <span
                    v-else
                    :id="statusLabelId"
                    class="min-w-0 flex-1 leading-tight text-balance tabular-nums"
                    :class="grouped || status.kind === 'analysisError' ? 'text-fg' : 'text-fg/80'"
                    :data-timing-detect-error="status.kind === 'analysisError' ? '' : undefined"
                    :data-timing-tap-status="status.kind === 'tapping' ? '' : undefined"
                    :data-timing-suggestion-preview="
                        status.kind === 'suggestionPreview' ? '' : undefined
                    "
                    :data-timing-feedback="status.kind === 'feedback' ? '' : undefined"
                    :data-timing-fit-summary="status.kind === 'fitPreview' ? '' : undefined"
                >
                    <SeparatedText :text="grouped ? status.message.split(' · ') : status.message" />
                </span>
            </div>

            <span
                v-if="error"
                :id="errorId"
                class="min-w-0 leading-tight text-balance text-danger tabular-nums"
                :class="
                    status &&
                    'order-last basis-full @[38rem]:order-none @[38rem]:max-w-[42%] @[38rem]:basis-auto'
                "
                data-timing-error
                >{{ error }}</span
            >
            <button
                v-if="previewing"
                v-focus-rescue="dialogRoot"
                type="button"
                class="btn btn-secondary focus-out relative h-6.5 shrink-0 rounded-full px-1.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                :title="i18n.commands.timing.cancelPreview"
                :aria-describedby="statusLabelId"
                data-timing-cancel-preview
                @mousedown.prevent
                @click="emit('cancelPreview')"
            >
                {{ i18n.modals.confirm.cancel }}
            </button>
            <button
                v-if="status?.actionLabel"
                v-focus-rescue="dialogRoot"
                type="button"
                :class="previewing ? 'btn-primary' : 'btn-secondary'"
                class="btn focus-out relative h-6.5 shrink-0 rounded-full px-1.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                :aria-describedby="previewing ? statusLabelId : undefined"
                :data-timing-detect-cancel="status.kind === 'analyzing' ? '' : undefined"
                :data-timing-try-again="status.kind === 'analysisError' ? '' : undefined"
                :data-timing-use-fit="status.kind === 'fitPreview' ? '' : undefined"
                @mousedown.prevent
                @click="emit('action', status.kind)"
            >
                {{ status.actionLabel }}
            </button>
        </div>

        <!-- Permanently mounted live regions so screen readers announce updates reliably -->
        <span class="sr-only" role="status" aria-live="polite">{{ liveAnnouncement }}</span>
        <span class="sr-only" role="alert">{{ error }}</span>

        <PopupPanel
            v-if="detailOpen && detailTrigger && errorDetail"
            :anchor="detailTrigger"
            :label="i18n.preview.errorDetails"
            panel-class="sm:max-w-sm"
            @close="(restore, outsidePointer) => emit('closePopup', restore, outsidePointer)"
        >
            <div class="flex flex-col gap-1.5 p-2 text-xs">
                <span class="font-bold text-fg">{{ i18n.preview.errorDetails }}</span>
                <p class="wrap-break-word whitespace-break-spaces text-fg/80">{{ errorDetail }}</p>
            </div>
        </PopupPanel>
    </div>
</template>
