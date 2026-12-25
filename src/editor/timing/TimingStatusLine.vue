<script setup lang="ts">
import { computed, ref, useId, useTemplateRef, watch } from 'vue'
import PopupPanel from '../../components/PopupPanel.vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { i18n } from '../../i18n'
import { focusAfterRemoval } from '../../utils/focusFallback'
import SeverityIcon from '../SeverityIcon.vue'
import WaitBar from '../workspace/WaitBar.vue'
import type { TimingLayoutForm, TimingStatusState } from './types'

const props = defineProps<{
    form: TimingLayoutForm
    leftStatus: TimingStatusState | null
    rightStatus: TimingStatusState | null
    feedbackActive?: boolean
    errorId: string
    errorDetail?: string
    liveAnnouncement: string
    sideWidthPx?: number
}>()

const emit = defineEmits<{
    action: [kind: TimingStatusState['kind']]
    'update:popupOpen': [open: boolean]
}>()

const statusLabelId = `${useId()}-status`
const isTwoCol = computed(() => props.form === 'two' || props.form === 'land')
const statusEl = useTemplateRef<HTMLDivElement>('statusEl')
const detailOpen = ref(false)
const detailTrigger = useTemplateRef<HTMLButtonElement>('detailTrigger')
let detailOpener: HTMLElement | null = null

const dialogRoot = () =>
    statusEl.value?.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]')

watch(
    () => props.errorDetail,
    (detail) => {
        if (!detail && detailOpen.value) {
            closeDetail(false)
        }
    },
)

const activeSingleStatus = computed<TimingStatusState | null>(() => {
    const right = props.rightStatus
    const left = props.leftStatus
    if (right?.kind === 'fieldError') return right
    if (
        left &&
        (left.kind === 'analyzing' ||
            left.kind === 'analysisError' ||
            left.kind === 'playbackError' ||
            left.kind === 'tapping' ||
            left.kind === 'fitPreview')
    ) {
        return left
    }
    if (props.feedbackActive && left) return left
    if (right?.kind === 'noteShift') return right
    return left ?? right
})

const activeFieldError = computed(() =>
    props.rightStatus?.kind === 'fieldError' ? props.rightStatus.message : '',
)

const errorWithHint = computed(() => {
    const msg = props.leftStatus?.message ?? ''
    const hint = i18n.value.commands.timing.errorDetailsHint
    if (!msg) return hint
    return msg.endsWith('。') ? `${msg}${hint}` : `${msg} ${hint}`
})

const showWaitBar = computed(
    () =>
        props.leftStatus?.kind === 'analyzing' ||
        (!isTwoCol.value && activeSingleStatus.value?.kind === 'analyzing'),
)

const waitBarValue = computed(() =>
    props.leftStatus?.kind === 'analyzing' ? props.leftStatus.progressPercent : undefined,
)

const openDetail = (event: MouseEvent) => {
    if (!props.errorDetail) return
    if (detailOpen.value) {
        closeDetail(true, event.detail !== 0)
        return
    }
    detailOpener =
        document.activeElement === detailTrigger.value
            ? detailTrigger.value
            : (dialogRoot() ?? null)
    detailOpen.value = true
    emit('update:popupOpen', true)
}

const closeDetail = (restoreFocus = false, forceRoot = false): boolean => {
    if (!detailOpen.value) return false
    const opener = detailOpener
    detailOpener = null
    detailOpen.value = false
    emit('update:popupOpen', false)
    const rootEl = dialogRoot()
    const target = forceRoot ? rootEl : (opener ?? rootEl)
    if (restoreFocus) target?.focus({ preventScroll: true })
    else void focusAfterRemoval(() => target)
    return true
}

const heightClass = computed(() => {
    switch (props.form) {
        case 'two':
            return 'h-9'
        case 'one':
            return 'h-10'
        case 'land':
        case 'short':
            return 'h-8'
    }
})

const gridStyle = computed(() => {
    if (props.form === 'two' && props.sideWidthPx) {
        return { gridTemplateColumns: `minmax(0, 1fr) 1px ${props.sideWidthPx}px` }
    }
    if (props.form === 'land') {
        return { gridTemplateColumns: 'minmax(0, 1fr) clamp(13.5rem, 29%, 15rem)' }
    }
    return undefined
})

defineExpose({
    closePopups: (restoreFocus = true) => {
        if (!detailOpen.value) return false
        if (restoreFocus) return closeDetail(true)
        detailOpener = null
        detailOpen.value = false
        emit('update:popupOpen', false)
        return true
    },
})
</script>

<template>
    <div
        ref="statusEl"
        class="relative shrink-0 overflow-hidden border-t border-fg/15 bg-modal text-xs text-fg/80"
        :class="heightClass"
        data-timing-status-line
    >
        <div
            v-if="showWaitBar"
            class="pointer-events-none absolute inset-x-0 top-0 h-0.75 overflow-hidden"
            data-timing-detect-progress
        >
            <WaitBar :value="waitBarValue" :labelledby="statusLabelId" />
        </div>

        <!-- Two-column status row (`two` & `land`): canvas status left, field error / note shift right -->
        <div v-if="isTwoCol" class="grid size-full items-center" :style="gridStyle">
            <div class="flex h-full min-w-0 items-center justify-between gap-2 px-3">
                <div class="flex min-w-0 flex-1 items-center gap-1.5">
                    <SeverityIcon
                        v-if="leftStatus?.severity"
                        :severity="leftStatus.severity"
                        class="size-3.5 shrink-0"
                    />
                    <button
                        v-if="leftStatus?.kind === 'analysisError' && errorDetail"
                        ref="detailTrigger"
                        type="button"
                        class="ghost focus-edge min-w-0 truncate rounded-full px-1.5 py-0.5 text-left text-xs text-fg"
                        aria-haspopup="dialog"
                        :aria-expanded="detailOpen"
                        data-timing-detect-error
                        @click="openDetail"
                    >
                        {{ errorWithHint }}
                    </button>
                    <span
                        v-else
                        :id="leftStatus?.kind === 'analyzing' ? statusLabelId : undefined"
                        class="min-w-0 truncate tabular-nums"
                        :class="
                            leftStatus?.kind === 'fitPreview' ||
                            leftStatus?.kind === 'tapping' ||
                            leftStatus?.kind === 'analysisError'
                                ? 'text-fg'
                                : 'text-fg/80'
                        "
                        :data-timing-detect-error="
                            leftStatus?.kind === 'analysisError' ? '' : undefined
                        "
                        :data-timing-tap-status="leftStatus?.kind === 'tapping' ? '' : undefined"
                        :data-timing-fit-summary="
                            leftStatus?.kind === 'fitPreview' ? '' : undefined
                        "
                    >
                        {{ leftStatus?.message ?? '' }}
                    </span>
                </div>

                <button
                    v-if="leftStatus?.actionLabel"
                    v-focus-rescue="dialogRoot"
                    type="button"
                    class="btn btn-secondary focus-out relative h-6.5 shrink-0 rounded-full px-2.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                    :data-timing-detect-cancel="leftStatus.kind === 'analyzing' ? '' : undefined"
                    :data-timing-try-again="leftStatus.kind === 'analysisError' ? '' : undefined"
                    :data-timing-use-fit="leftStatus.kind === 'fitPreview' ? '' : undefined"
                    :data-timing-replace-all="leftStatus.kind === 'suggestions' ? '' : undefined"
                    @mousedown.prevent
                    @click="emit('action', leftStatus.kind)"
                >
                    {{ leftStatus.actionLabel }}
                </button>
            </div>

            <div v-if="form === 'two'" class="h-full w-px bg-fg/15" aria-hidden="true" />

            <div
                class="flex h-full min-w-0 items-center gap-1.5 px-3"
                :class="form === 'land' ? 'border-l border-fg/15' : ''"
            >
                <SeverityIcon
                    v-if="rightStatus?.severity"
                    :severity="rightStatus.severity"
                    class="size-3.5 shrink-0"
                />
                <span
                    :id="rightStatus?.kind === 'fieldError' ? errorId : undefined"
                    class="min-w-0 truncate tabular-nums"
                    :class="rightStatus?.kind === 'fieldError' ? 'text-danger' : 'text-fg/80'"
                    :data-timing-error="rightStatus?.kind === 'fieldError' ? '' : undefined"
                    :data-timing-warning="rightStatus?.kind === 'noteShift' ? '' : undefined"
                >
                    {{ rightStatus?.message ?? '' }}
                </span>
            </div>
        </div>

        <!-- Single-column status row (`one` & `short`) -->
        <div v-else class="flex size-full items-center justify-between gap-2 px-2.5">
            <div class="flex min-w-0 flex-1 items-center gap-1.5">
                <SeverityIcon
                    v-if="activeSingleStatus?.severity"
                    :severity="activeSingleStatus.severity"
                    class="size-3.5 shrink-0"
                />
                <button
                    v-if="activeSingleStatus?.kind === 'analysisError' && errorDetail"
                    ref="detailTrigger"
                    type="button"
                    class="ghost focus-edge min-w-0 truncate rounded-full px-1.5 py-0.5 text-left text-xs text-fg"
                    aria-haspopup="dialog"
                    :aria-expanded="detailOpen"
                    data-timing-detect-error
                    @click="openDetail"
                >
                    {{ activeSingleStatus.message }}
                </button>
                <span
                    v-else
                    :id="
                        activeSingleStatus?.kind === 'fieldError'
                            ? errorId
                            : activeSingleStatus?.kind === 'analyzing'
                              ? statusLabelId
                              : undefined
                    "
                    class="min-w-0 flex-1 tabular-nums"
                    :class="[
                        form === 'one' ? 'line-clamp-2 leading-tight' : 'truncate',
                        activeSingleStatus?.kind === 'fieldError'
                            ? 'text-danger'
                            : activeSingleStatus?.kind === 'fitPreview' ||
                                activeSingleStatus?.kind === 'tapping'
                              ? 'text-fg'
                              : 'text-fg/80',
                    ]"
                    :data-timing-error="activeSingleStatus?.kind === 'fieldError' ? '' : undefined"
                    :data-timing-warning="activeSingleStatus?.kind === 'noteShift' ? '' : undefined"
                    :data-timing-detect-error="
                        activeSingleStatus?.kind === 'analysisError' ? '' : undefined
                    "
                    :data-timing-tap-status="
                        activeSingleStatus?.kind === 'tapping' ? '' : undefined
                    "
                    :data-timing-fit-summary="
                        activeSingleStatus?.kind === 'fitPreview' ? '' : undefined
                    "
                >
                    {{ activeSingleStatus?.message ?? '' }}
                </span>
            </div>

            <button
                v-if="activeSingleStatus?.actionLabel"
                v-focus-rescue="dialogRoot"
                type="button"
                class="btn btn-secondary focus-out relative h-6.5 shrink-0 rounded-full px-2.5 text-xs before:absolute before:-inset-x-1 before:-inset-y-1.5"
                :data-timing-detect-cancel="
                    activeSingleStatus.kind === 'analyzing' ? '' : undefined
                "
                :data-timing-try-again="
                    activeSingleStatus.kind === 'analysisError' ? '' : undefined
                "
                :data-timing-use-fit="activeSingleStatus.kind === 'fitPreview' ? '' : undefined"
                :data-timing-replace-all="
                    activeSingleStatus.kind === 'suggestions' ? '' : undefined
                "
                @mousedown.prevent
                @click="emit('action', activeSingleStatus.kind)"
            >
                {{ activeSingleStatus.actionLabel }}
            </button>
        </div>

        <!-- Permanently mounted live regions so screen readers announce updates reliably -->
        <span class="sr-only" role="status" aria-live="polite">{{ liveAnnouncement }}</span>
        <span class="sr-only" role="alert">{{ activeFieldError }}</span>

        <PopupPanel
            v-if="detailOpen && detailTrigger && errorDetail"
            :anchor="detailTrigger"
            :label="i18n.preview.errorDetails"
            panel-class="sm:max-w-sm"
            @close="(restore, outsidePointer) => closeDetail(restore, !!outsidePointer)"
        >
            <div class="flex flex-col gap-1.5 p-2 text-xs">
                <span class="font-bold text-fg">{{ i18n.preview.errorDetails }}</span>
                <p class="wrap-break-word whitespace-break-spaces text-fg/80">{{ errorDetail }}</p>
            </div>
        </PopupPanel>
    </div>
</template>
