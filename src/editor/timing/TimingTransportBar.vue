<script setup lang="ts">
import { computed, ref, useId, useTemplateRef } from 'vue'
import PopupPanel from '../../components/PopupPanel.vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { i18n } from '../../i18n'
import { focusAfterRemoval } from '../../utils/focusFallback'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { toDisplayedBeat } from '../beatDisplay'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import ManagerMenu, { type ManagerMenuItem } from '../workspace/manager/ManagerMenu.vue'
import {
    SNAP_DIVISIONS,
    type SnapConfig,
    type SnapDivision,
    type TimingLayoutForm,
    type TimingPlaybackSpeed,
} from './types'

const props = defineProps<{
    form: TimingLayoutForm
    isPlaying: boolean
    clicksEnabled: boolean
    loopEnabled: boolean
    canLoop: boolean
    speed: TimingPlaybackSpeed
    snap: SnapConfig
    lockLater: boolean
    bgmVolume: number
    clickVolume: number
    playheadS: number
    playheadBeat: number
    playheadBar: number
    durationS: number
}>()

const emit = defineEmits<{
    togglePlay: []
    toggleClicks: []
    toggleLoop: []
    cycleSpeed: []
    setSpeed: [speed: TimingPlaybackSpeed]
    toggleSnap: []
    setSnapDivision: [division: SnapDivision]
    toggleLockLater: []
    updateVolumes: [bgmPct: number, clickPct: number]
    tap: [pointerType?: string]
    addSection: []
    zoomIn: []
    zoomOut: []
    'update:popupOpen': [open: boolean]
}>()

const ids = useId()
const isCompact = computed(() => props.form === 'one' || props.form === 'short')
const isLand = computed(() => props.form === 'land')
const speeds: readonly TimingPlaybackSpeed[] = [0.5, 0.75, 1]

const formatSpeed = (value: TimingPlaybackSpeed) => `${value}×`

const formattedBeatBar = computed(() => {
    const displayedBeat = Math.round(toDisplayedBeat(props.playheadBeat) * 100) / 100
    const barNum = Math.max(1, props.playheadBar)
    return interpolateRaw(
        i18n.value.commands.timing.beatBarReadout,
        displayedBeat.toFixed(2),
        String(barNum),
    )
})

// --- Volume Mixer Popup (`Clicks ⌄`) ---
const transportEl = useTemplateRef<HTMLDivElement>('transportEl')
const volumeOpen = ref(false)
const volumeTrigger = useTemplateRef<HTMLButtonElement>('volumeTrigger')
let volumeOpener: HTMLElement | null = null

// --- Snap Options Menu (`Snap ⌄`) ---
const snapOpen = ref(false)
const snapTrigger = useTemplateRef<HTMLButtonElement>('snapTrigger')
let snapOpener: HTMLElement | null = null

const syncPopupState = () => {
    emit('update:popupOpen', volumeOpen.value || snapOpen.value)
}

const fallbackFocusInsideDialog = (trigger: HTMLElement | null | undefined) =>
    trigger?.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]') ?? trigger

const closeVolumePopup = (restoreFocus: boolean, forceRoot = false) => {
    const opener = volumeOpener
    volumeOpener = null
    volumeOpen.value = false
    syncPopupState()
    const rootEl = fallbackFocusInsideDialog(volumeTrigger.value ?? transportEl.value)
    const target = forceRoot ? rootEl : (opener ?? rootEl)
    if (restoreFocus) {
        target?.focus({ preventScroll: true })
    } else {
        void focusAfterRemoval(() => target)
    }
}

const toggleVolumePopup = (event: MouseEvent) => {
    if (volumeOpen.value) {
        closeVolumePopup(true, event.detail !== 0)
        return
    }
    snapOpen.value = false
    snapOpener = null
    volumeOpener =
        document.activeElement === volumeTrigger.value
            ? volumeTrigger.value
            : (fallbackFocusInsideDialog(volumeTrigger.value ?? transportEl.value) ?? null)
    volumeOpen.value = true
    syncPopupState()
}

const closeSnapMenu = (restoreFocus: boolean, forceRoot = false) => {
    const opener = snapOpener
    snapOpener = null
    snapOpen.value = false
    syncPopupState()
    const rootEl = fallbackFocusInsideDialog(snapTrigger.value ?? transportEl.value)
    const target = forceRoot ? rootEl : (opener ?? rootEl)
    if (restoreFocus) {
        target?.focus({ preventScroll: true })
    } else {
        void focusAfterRemoval(() => target)
    }
}

const toggleSnapMenu = (event: MouseEvent) => {
    if (snapOpen.value) {
        closeSnapMenu(true, event.detail !== 0)
        return
    }
    volumeOpen.value = false
    volumeOpener = null
    snapOpener =
        document.activeElement === snapTrigger.value
            ? snapTrigger.value
            : (fallbackFocusInsideDialog(snapTrigger.value ?? transportEl.value) ?? null)
    snapOpen.value = true
    syncPopupState()
}

const closePopups = (restoreFocus = true): boolean => {
    if (volumeOpen.value) {
        if (restoreFocus) {
            closeVolumePopup(true)
        } else {
            volumeOpener = null
            volumeOpen.value = false
            syncPopupState()
        }
        return true
    }
    if (snapOpen.value) {
        if (restoreFocus) {
            closeSnapMenu(true)
        } else {
            snapOpener = null
            snapOpen.value = false
            syncPopupState()
        }
        return true
    }
    return false
}

const snapMenuItems = computed((): ManagerMenuItem[] => [
    {
        key: 'toggle-snap',
        label: i18n.value.commands.timing.snap,
        checked: props.snap.enabled,
    },
    ...SNAP_DIVISIONS.map((div) => ({
        key: `div-${div}`,
        group: i18n.value.commands.timing.snapDivision,
        label: interpolateRaw(i18n.value.commands.timing.divisionLabel, String(div)),
        checked: props.snap.division === div,
    })),
    {
        key: 'lock-later',
        label: i18n.value.commands.timing.lockLater,
        checked: props.lockLater,
        separated: true,
    },
])

const onSnapMenuSelect = (key: string, keyboard: boolean) => {
    if (key === 'toggle-snap') {
        emit('toggleSnap')
    } else if (key === 'lock-later') {
        emit('toggleLockLater')
    } else if (key.startsWith('div-')) {
        const div = Number(key.slice(4)) as SnapDivision
        if (SNAP_DIVISIONS.includes(div)) emit('setSnapDivision', div)
    }
    closeSnapMenu(true, !keyboard)
}

const onBgmInput = (event: Event) => {
    const val = Number((event.target as HTMLInputElement).value)
    if (Number.isFinite(val)) emit('updateVolumes', val, props.clickVolume)
}

const onClickVolInput = (event: Event) => {
    const val = Number((event.target as HTMLInputElement).value)
    if (Number.isFinite(val)) emit('updateVolumes', props.bgmVolume, val)
}

const onTapPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    emit('tap', event.pointerType)
}

const onTapClick = (event: MouseEvent) => {
    if (event.detail === 0) emit('tap')
}

defineExpose({
    closePopups,
})
</script>

<template>
    <div
        ref="transportEl"
        class="timing-transport surface-chrome flex h-full shrink-0 items-center justify-between gap-1 bg-preview px-2 text-sm text-white/80"
        :class="isCompact ? 'border-y border-white/10' : 'border-b border-white/10'"
        data-timing-transport
    >
        <!-- Left transport controls -->
        <div class="flex min-w-0 items-center gap-1">
            <!-- Play / Pause (stacked dual label keeps exact fixed width across states) -->
            <button
                type="button"
                class="btn btn-secondary relative flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full text-sm before:absolute before:-inset-x-0.5 before:-inset-y-1.5"
                :class="form === 'two' ? 'timing-play-wide px-2.5' : 'size-8 px-0'"
                :aria-label="isPlaying ? i18n.commands.timing.pause : i18n.commands.timing.play"
                :title="isPlaying ? i18n.commands.timing.pause : i18n.commands.timing.play"
                data-timing-play
                @mousedown.prevent
                @click="emit('togglePlay')"
            >
                <svg
                    v-if="!isPlaying"
                    class="size-3.5 shrink-0 fill-current"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                >
                    <path d="M4 2.5v11l9-5.5-9-5.5Z" />
                </svg>
                <svg
                    v-else
                    class="size-3.5 shrink-0 fill-current"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                >
                    <rect x="3" y="2.5" width="3.5" height="11" rx="1" />
                    <rect x="9.5" y="2.5" width="3.5" height="11" rx="1" />
                </svg>
                <span v-if="form === 'two'" class="timing-wide-label grid items-center text-left">
                    <span
                        class="col-start-1 row-start-1"
                        :class="{ invisible: isPlaying }"
                        :aria-hidden="isPlaying || undefined"
                        >{{ i18n.commands.timing.play }}</span
                    >
                    <span
                        class="col-start-1 row-start-1"
                        :class="{ invisible: !isPlaying }"
                        :aria-hidden="!isPlaying || undefined"
                        >{{ i18n.commands.timing.pause }}</span
                    >
                </span>
            </button>

            <!-- Clicks toggle + Volume mixer chevron (`Clicks ⌄`) -->
            <div class="flex shrink-0 items-center">
                <button
                    type="button"
                    class="btn btn-secondary btn-toggle relative flex h-8 shrink-0 items-center justify-center gap-1 rounded-l-full rounded-r-none before:absolute before:-inset-y-1.5 before:right-0 before:-left-0.5"
                    :class="form === 'two' ? 'timing-pill-wide px-2.5 text-sm' : 'w-8 px-0'"
                    :aria-pressed="clicksEnabled"
                    :aria-label="i18n.commands.timing.clicks"
                    :title="i18n.commands.timing.clicks"
                    data-timing-clicks
                    @mousedown.prevent
                    @click="emit('toggleClicks')"
                >
                    <svg
                        class="size-3.5 shrink-0 fill-current"
                        viewBox="0 0 16 16"
                        aria-hidden="true"
                    >
                        <path
                            d="M7.2 2h1.6l3.4 11.2a.8.8 0 0 1-.76 1.05H4.56a.8.8 0 0 1-.76-1.05L7.2 2Zm.8 3.2-1.8 6.8h3.6L8 5.2Z"
                        />
                    </svg>
                    <span v-if="form === 'two'" class="timing-wide-label">{{
                        i18n.commands.timing.clicks
                    }}</span>
                </button>
                <button
                    ref="volumeTrigger"
                    type="button"
                    class="btn btn-secondary focus-out relative flex h-8 w-6 shrink-0 items-center justify-center rounded-l-none rounded-r-full border-l border-fg/15 px-0 before:absolute before:-inset-y-1.5 before:-right-1.5 before:left-0"
                    aria-haspopup="dialog"
                    :aria-expanded="volumeOpen"
                    :aria-label="i18n.commands.timing.volumeMixer"
                    :title="i18n.commands.timing.volumeMixer"
                    data-timing-volume-trigger
                    @mousedown.prevent
                    @click="toggleVolumePopup"
                >
                    <ChevronIcon direction="down" class="size-2.5" />
                </button>
            </div>

            <!-- Loop toggle -->
            <button
                v-focus-rescue="() => fallbackFocusInsideDialog(transportEl)"
                type="button"
                class="btn btn-secondary btn-toggle relative flex h-8 shrink-0 items-center justify-center gap-1 rounded-full before:absolute before:-inset-x-0.5 before:-inset-y-1.5"
                :class="form === 'two' ? 'timing-pill-wide px-2.5 text-sm' : 'size-8 px-0'"
                :aria-pressed="loopEnabled"
                :aria-label="i18n.commands.timing.loop"
                :title="i18n.commands.timing.loop"
                :disabled="!canLoop"
                data-timing-loop
                @mousedown.prevent
                @click="emit('toggleLoop')"
            >
                <svg class="size-3.5 shrink-0 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                    <path
                        d="M3.5 5A1.5 1.5 0 0 1 5 3.5h6V2l3 2.25L11 6.5V5H5v2.5H3.5V5Zm9 6A1.5 1.5 0 0 1 11 12.5H5V14l-3-2.25L5 9.5V11h6V8.5h1.5V11Z"
                    />
                </svg>
                <span v-if="form === 'two'" class="timing-wide-label">{{
                    i18n.commands.timing.loop
                }}</span>
            </button>

            <!-- Speed: raised segmented control in `two`, fixed-width cycle pill in compact/`land` -->
            <div
                v-if="form === 'two'"
                class="flex shrink-0 items-center rounded-full bg-recess p-0.5 shadow-track"
                role="radiogroup"
                :aria-label="i18n.commands.timing.speed"
            >
                <label
                    v-for="value in speeds"
                    :key="value"
                    class="segment-choice relative shrink-0"
                >
                    <input
                        class="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0"
                        type="radio"
                        :name="`${ids}-speed`"
                        :value
                        :checked="speed === value"
                        :data-timing-speed="value"
                        @change="emit('setSpeed', value)"
                    />
                    <span class="segment-face segment-face-chrome h-7 px-2 text-xs tabular-nums">
                        {{ formatSpeed(value) }}
                    </span>
                </label>
            </div>
            <button
                v-else
                type="button"
                class="btn btn-secondary relative grid h-8 shrink-0 place-items-center rounded-full px-2 text-xs tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1.5"
                :aria-label="i18n.commands.timing.speed"
                :title="i18n.commands.timing.speed"
                data-timing-speed-cycle
                @mousedown.prevent
                @click="emit('cycleSpeed')"
            >
                <span class="invisible col-start-1 row-start-1" aria-hidden="true">0.75×</span>
                <span class="col-start-1 row-start-1">{{ formatSpeed(speed) }}</span>
            </button>

            <!-- Snap toggle + Beat division / Lock menu chevron (`Snap ⌄`) -->
            <div class="flex shrink-0 items-center">
                <button
                    type="button"
                    class="btn btn-secondary btn-toggle relative flex h-8 shrink-0 items-center justify-center gap-1 rounded-l-full rounded-r-none before:absolute before:-inset-y-1.5 before:right-0 before:-left-0.5"
                    :class="form === 'two' ? 'timing-pill-wide px-2.5 text-sm' : 'w-8 px-0'"
                    :aria-pressed="snap.enabled"
                    :aria-label="i18n.commands.timing.snap"
                    :title="i18n.commands.timing.snap"
                    data-timing-snap
                    @mousedown.prevent
                    @click="emit('toggleSnap')"
                >
                    <svg
                        class="size-3.5 shrink-0 fill-current"
                        viewBox="0 0 16 16"
                        aria-hidden="true"
                    >
                        <path
                            d="M4 2h2.5v5.5a1.5 1.5 0 0 0 3 0V2H12v5.5a4 4 0 0 1-8 0V2Zm0 10.5h2.5V14H4v-1.5Zm5.5 0H12V14H9.5v-1.5Z"
                        />
                    </svg>
                    <span v-if="form === 'two'" class="timing-wide-label">{{
                        i18n.commands.timing.snap
                    }}</span>
                </button>
                <button
                    ref="snapTrigger"
                    type="button"
                    class="btn btn-secondary focus-out relative flex h-8 w-6 shrink-0 items-center justify-center rounded-l-none rounded-r-full border-l border-fg/15 px-0 before:absolute before:-inset-y-1.5 before:-right-1.5 before:left-0"
                    aria-haspopup="menu"
                    :aria-expanded="snapOpen"
                    :aria-label="i18n.commands.timing.snapOptions"
                    :title="i18n.commands.timing.snapOptions"
                    data-timing-snap-trigger
                    @mousedown.prevent
                    @click="toggleSnapMenu"
                >
                    <ChevronIcon direction="down" class="size-2.5" />
                </button>
            </div>

            <!-- Landscape quick actions (`Tap`, `Add`) -->
            <template v-if="isLand">
                <button
                    type="button"
                    class="ghost ghost-chrome relative flex h-8 shrink-0 items-center rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1.5"
                    data-timing-tap-bar
                    @mousedown.prevent
                    @pointerdown="onTapPointerDown"
                    @click="onTapClick"
                >
                    {{ i18n.commands.timing.tap }}
                </button>
                <button
                    type="button"
                    class="ghost ghost-chrome relative flex h-8 shrink-0 items-center rounded-full px-2 text-xs before:absolute before:-inset-x-0.5 before:-inset-y-1.5"
                    data-timing-add-bar
                    @mousedown.prevent
                    @click="emit('addSection')"
                >
                    {{ i18n.commands.timing.addSection }}
                </button>
            </template>
        </div>

        <!-- Right side: fixed-width readout + zoom controls -->
        <div class="flex shrink-0 items-center gap-1">
            <!-- Two-line fixed-width readout in wide `two` -->
            <div
                v-if="form === 'two'"
                class="flex w-34 shrink-0 flex-col items-end overflow-hidden text-right leading-tight whitespace-nowrap text-white/85 tabular-nums"
                data-timing-readout
            >
                <span class="w-full truncate text-[11px]">
                    {{ formatTime(playheadS) }} / {{ formatTime(durationS) }}
                </span>
                <span class="w-full truncate text-[11px] text-white/80">
                    {{ formattedBeatBar }}
                </span>
            </div>

            <!-- Compact single-line fixed-width time readout -->
            <span
                v-else
                class="timing-readout-compact w-15 shrink-0 overflow-hidden text-right text-xs whitespace-nowrap text-white/85 tabular-nums"
                data-timing-readout
            >
                {{ formatTime(playheadS) }}
            </span>

            <div v-if="form === 'two'" class="timing-zoom-group flex shrink-0 items-center gap-0.5">
                <button
                    type="button"
                    class="ghost ghost-chrome flex size-8 items-center justify-center rounded-full"
                    :aria-label="i18n.commands.timing.zoomOut"
                    :title="i18n.commands.timing.zoomOut"
                    data-timing-zoom-out
                    @mousedown.prevent
                    @click="emit('zoomOut')"
                >
                    <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                        <rect x="3" y="7" width="10" height="2" rx="1" />
                    </svg>
                </button>
                <button
                    type="button"
                    class="ghost ghost-chrome flex size-8 items-center justify-center rounded-full"
                    :aria-label="i18n.commands.timing.zoomIn"
                    :title="i18n.commands.timing.zoomIn"
                    data-timing-zoom-in
                    @mousedown.prevent
                    @click="emit('zoomIn')"
                >
                    <svg class="size-3.5 fill-current" viewBox="0 0 16 16" aria-hidden="true">
                        <path
                            d="M7 3a1 1 0 1 1 2 0v4h4a1 1 0 1 1 0 2H9v4a1 1 0 1 1-2 0V9H3a1 1 0 1 1 0-2h4V3Z"
                        />
                    </svg>
                </button>
            </div>
        </div>
    </div>

    <!-- Volume mixer popup (`Clicks ⌄`) teleported into `<dialog>` top layer -->
    <PopupPanel
        v-if="volumeOpen && volumeTrigger"
        :anchor="volumeTrigger"
        :label="i18n.commands.timing.volumeMixer"
        align="start"
        panel-class="sm:w-64"
        @close="(restore, outsidePointer) => closeVolumePopup(restore, !!outsidePointer)"
    >
        <div class="flex flex-col gap-2.5 p-2.5 text-sm" data-timing-volume-popup>
            <div class="flex flex-col gap-0.5">
                <div class="flex items-center justify-between gap-2 text-xs">
                    <label :for="`${ids}-bgm-vol`" class="font-bold text-fg/80">{{
                        i18n.commands.bgm.title
                    }}</label>
                    <span class="w-8 text-right text-fg tabular-nums" data-timing-bgm-vol-readout>{{
                        Math.round(bgmVolume)
                    }}</span>
                </div>
                <input
                    :id="`${ids}-bgm-vol`"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    class="range focus-edge w-full"
                    :value="bgmVolume"
                    :aria-label="i18n.commands.bgm.title"
                    data-timing-bgm-volume
                    @input="onBgmInput"
                />
            </div>

            <div class="flex flex-col gap-0.5">
                <div class="flex items-center justify-between gap-2 text-xs">
                    <label :for="`${ids}-click-vol`" class="font-bold text-fg/80">{{
                        i18n.commands.timing.clicks
                    }}</label>
                    <span
                        class="w-8 text-right text-fg tabular-nums"
                        data-timing-click-vol-readout
                        >{{ Math.round(clickVolume) }}</span
                    >
                </div>
                <input
                    :id="`${ids}-click-vol`"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    class="range focus-edge w-full"
                    :value="clickVolume"
                    :aria-label="i18n.commands.timing.clicks"
                    data-timing-click-volume
                    @input="onClickVolInput"
                />
            </div>
        </div>
    </PopupPanel>

    <!-- Snap options menu (`Snap ⌄`) teleported into `<dialog>` top layer -->
    <ManagerMenu
        v-if="snapOpen && snapTrigger"
        :anchor="snapTrigger"
        :label="i18n.commands.timing.snapOptions"
        :items="snapMenuItems"
        @select="(key, kb) => onSnapMenuSelect(key, kb)"
        @close="(restore, outsidePointer) => closeSnapMenu(restore, !!outsidePointer)"
    />
</template>

<style scoped>
.timing-transport {
    container-type: inline-size;
}

@container (max-width: 47.99rem) {
    .timing-wide-label,
    .timing-zoom-group {
        display: none;
    }

    .timing-play-wide,
    .timing-pill-wide {
        width: 2rem;
        padding-left: 0;
        padding-right: 0;
    }
}

@container (max-width: 20.49rem) {
    .timing-readout-compact {
        display: none;
    }
}
</style>
