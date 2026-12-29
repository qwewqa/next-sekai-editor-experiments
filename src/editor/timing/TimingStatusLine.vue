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
    leftStatus: TimingStatusState | null
    rightStatus: TimingStatusState | null
    errorId: string
    warningId: string
    errorDetail?: string
    liveAnnouncement: string
    sideWidthPx?: number
}>()

const emit = defineEmits<{
    action: [kind: TimingStatusState['kind']]
    cancelPreview: []
    reviewSuggestions: [event: MouseEvent]
    togglePopup: [kind: 'detail', event: MouseEvent]
    closePopup: [restore: boolean, outsidePointer?: boolean]
}>()

const statusLabelId = `${useId()}-status`
const previewDescription = computed(() =>
    props.rightStatus?.kind === 'timingShift'
        ? `${statusLabelId} ${props.warningId}`
        : statusLabelId,
)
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

const primary = computed(() => {
    const { leftStatus: left, rightStatus: right } = props
    if (props.form === 'two') return left
    if (right?.kind === 'fieldError') return right
    // Keep actions reachable on phones when notes or events move.
    if (
        left?.kind === 'suggestions' ||
        left?.actionLabel ||
        left?.kind === 'tapping' ||
        left?.kind === 'feedback'
    )
        return left
    return right ?? left
})

const shareLine = computed(
    () =>
        props.form !== 'two' &&
        primary.value?.kind === 'suggestions' &&
        props.rightStatus?.kind === 'timingShift',
)

// WebKit counts the grouped values as a single line when clamping a flex row.
const previewing = computed(
    () => primary.value?.kind === 'fitPreview' || primary.value?.kind === 'suggestionPreview',
)
const stackShift = computed(
    () =>
        props.form !== 'two' &&
        primary.value !== props.rightStatus &&
        !shareLine.value &&
        props.rightStatus?.kind === 'timingShift',
)
const grouped = computed(() => previewing.value || primary.value?.message.includes(' · '))

const activeFieldError = computed(() =>
    props.rightStatus?.kind === 'fieldError' ? props.rightStatus.message : '',
)

const waitBarValue = computed(() =>
    props.leftStatus?.kind === 'analyzing' ? props.leftStatus.progressPercent : undefined,
)

const gridStyle = computed(() => {
    if (shareLine.value) return { gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)' }
    if (props.form === 'two' && props.sideWidthPx) {
        return { gridTemplateColumns: `minmax(0, 1fr) 1px ${props.sideWidthPx}px` }
    }
    return undefined
})
</script>

<template>
    <div
        ref="statusEl"
        class="relative shrink-0 overflow-hidden border-t border-fg/15 bg-modal text-xs text-fg/80"
        data-timing-status-line
    >
        <div
            v-if="primary?.kind === 'analyzing'"
            class="pointer-events-none absolute inset-x-0 top-0 h-0.75 overflow-hidden"
            data-timing-detect-progress
        >
            <WaitBar :value="waitBarValue" :labelledby="statusLabelId" />
        </div>

        <div class="grid size-full items-center" :style="gridStyle">
            <div class="flex size-full min-w-0 items-center justify-between gap-2 px-1.5 py-0.5">
                <div class="flex min-w-0 flex-1 items-center gap-1">
                    <SeverityIcon
                        v-if="primary?.severity"
                        :severity="primary.severity"
                        class="size-3.5 shrink-0"
                    />
                    <button
                        v-if="primary?.kind === 'analysisError' && errorDetail"
                        ref="detailTrigger"
                        type="button"
                        class="ghost focus-edge flex min-h-7 min-w-0 items-center gap-1 rounded-full px-1.5 text-left text-fg"
                        aria-haspopup="dialog"
                        :aria-expanded="detailOpen"
                        :aria-description="i18n.commands.timing.errorDetailsHint"
                        :title="i18n.preview.errorDetails"
                        data-timing-detect-error
                        @click="emit('togglePopup', 'detail', $event)"
                    >
                        <span class="line-clamp-2 leading-tight text-balance">{{
                            primary.message
                        }}</span>
                        <ChevronIcon direction="right" class="size-2.5 shrink-0" />
                    </button>
                    <button
                        v-else-if="primary?.kind === 'suggestions'"
                        v-focus-rescue="dialogRoot"
                        type="button"
                        class="ghost focus-edge flex min-h-7 min-w-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-left text-fg"
                        :aria-haspopup="form === 'two' ? undefined : 'dialog'"
                        :aria-expanded="form === 'two' ? undefined : sectionsOpen"
                        @mousedown.prevent
                        @click="emit('reviewSuggestions', $event)"
                    >
                        <span class="leading-tight text-balance">{{ primary.message }}</span>
                        <ChevronIcon direction="right" class="size-2.5 shrink-0" />
                    </button>
                    <span
                        v-else
                        :id="
                            primary?.kind === 'fieldError'
                                ? errorId
                                : primary?.kind === 'timingShift'
                                  ? warningId
                                  : statusLabelId
                        "
                        class="min-w-0 flex-1 leading-tight text-balance tabular-nums"
                        :class="[
                            !grouped && primary?.kind !== 'feedback' && 'line-clamp-2',
                            primary?.kind === 'fieldError'
                                ? 'text-danger'
                                : grouped || primary?.kind === 'analysisError'
                                  ? 'text-fg'
                                  : 'text-fg/80',
                        ]"
                        :data-timing-error="primary?.kind === 'fieldError' ? '' : undefined"
                        :data-timing-warning="primary?.kind === 'timingShift' ? '' : undefined"
                        :data-timing-detect-error="
                            primary?.kind === 'analysisError' ? '' : undefined
                        "
                        :data-timing-tap-status="primary?.kind === 'tapping' ? '' : undefined"
                        :data-timing-suggestion-preview="
                            primary?.kind === 'suggestionPreview' ? '' : undefined
                        "
                        :data-timing-feedback="primary?.kind === 'feedback' ? '' : undefined"
                        :data-timing-fit-summary="primary?.kind === 'fitPreview' ? '' : undefined"
                    >
                        <SeparatedText
                            v-if="primary"
                            :text="grouped ? primary.message.split(' · ') : primary.message"
                        />
                    </span>
                </div>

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
                    v-if="primary?.actionLabel"
                    v-focus-rescue="dialogRoot"
                    type="button"
                    :class="previewing ? 'btn-primary' : 'btn-secondary'"
                    class="btn focus-out relative h-6.5 shrink-0 rounded-full px-1.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                    :aria-describedby="previewing ? previewDescription : undefined"
                    :data-timing-detect-cancel="primary.kind === 'analyzing' ? '' : undefined"
                    :data-timing-try-again="primary.kind === 'analysisError' ? '' : undefined"
                    :data-timing-use-fit="primary.kind === 'fitPreview' ? '' : undefined"
                    @mousedown.prevent
                    @click="emit('action', primary.kind)"
                >
                    {{ primary.actionLabel }}
                </button>
            </div>

            <div v-if="form === 'two'" class="h-full w-px bg-fg/15" aria-hidden="true" />

            <div
                v-if="form === 'two' || shareLine || stackShift"
                class="flex h-full min-w-0 items-center"
                :class="
                    shareLine
                        ? 'gap-1.5 pr-1.5'
                        : stackShift
                          ? 'gap-1 border-t border-fg/15 px-1.5 py-1'
                          : 'gap-1.5 px-3'
                "
            >
                <SeverityIcon
                    v-if="rightStatus?.severity"
                    :severity="rightStatus.severity"
                    class="size-3.5 shrink-0"
                />
                <span
                    :id="rightStatus?.kind === 'fieldError' ? errorId : warningId"
                    class="min-w-0 leading-tight text-balance tabular-nums"
                    :class="rightStatus?.kind === 'fieldError' ? 'text-danger' : 'text-fg/80'"
                    :data-timing-error="rightStatus?.kind === 'fieldError' ? '' : undefined"
                    :data-timing-warning="rightStatus?.kind === 'timingShift' ? '' : undefined"
                >
                    <SeparatedText
                        v-if="rightStatus?.kind === 'timingShift'"
                        :text="rightStatus.message.split(' · ')"
                    />
                    <template v-else>{{ rightStatus?.message }}</template>
                </span>
            </div>
        </div>

        <!-- Permanently mounted live regions so screen readers announce updates reliably -->
        <span class="sr-only" role="status" aria-live="polite">{{ liveAnnouncement }}</span>
        <span class="sr-only" role="alert">{{ activeFieldError }}</span>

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
