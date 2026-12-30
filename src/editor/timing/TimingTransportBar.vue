<script setup lang="ts">
import { computed, useId, useTemplateRef } from 'vue'
import PopupPanel from '../../components/PopupPanel.vue'
import { vFocusRescue } from '../../directives/focusRescue'
import { i18n } from '../../i18n'
import { TIMING_PLAYBACK_SPEEDS as speeds } from '../../timingClicks'
import { interpolateRaw } from '../../utils/interpolate'
import { formatDecimal } from '../../utils/size'
import ChevronIcon from '../workspace/ChevronIcon.vue'
import ManagerMenu, { type ManagerMenuItem } from '../workspace/manager/ManagerMenu.vue'
import TimingReadout from './TimingReadout.vue'
import {
    SNAP_DIVISIONS,
    type SnapConfig,
    type SnapTarget,
    type TimingLayoutForm,
    type TimingPlaybackSpeed,
    type TimingPlayhead,
} from './types'

const props = defineProps<{
    form: TimingLayoutForm
    volumeOpen: boolean
    snapOpen: boolean
    isPlaying: boolean
    clicksEnabled: boolean
    loopEnabled: boolean
    canLoop: boolean
    speed: TimingPlaybackSpeed
    snap: SnapConfig
    hasDetectedBeats: boolean
    bgmVolume: number
    clickVolume: number
    playhead: TimingPlayhead
    durationS: number
}>()

const emit = defineEmits<{
    togglePlay: []
    toggleClicks: []
    toggleLoop: []
    setSpeed: [speed: TimingPlaybackSpeed]
    toggleSnap: []
    setSnapTarget: [target: SnapTarget]
    updateVolumes: [bgmPct: number, clickPct: number]
    zoomIn: []
    zoomOut: []
    togglePopup: [kind: 'snap' | 'volume', event: MouseEvent]
    closePopup: [restore: boolean, outsidePointer?: boolean]
}>()

const ids = useId()
const isCompact = computed(() => props.form === 'one' || props.form === 'short')

const formatSpeed = (value: TimingPlaybackSpeed) => `${formatDecimal(value)}×`
const cycleSpeed = () => {
    emit('setSpeed', speeds.at(speeds.indexOf(props.speed) - 1) ?? 1)
}

const transportEl = useTemplateRef<HTMLDivElement>('transportEl')
const volumeTrigger = useTemplateRef<HTMLButtonElement>('volumeTrigger')
const snapTrigger = useTemplateRef<HTMLButtonElement>('snapTrigger')

const fallbackFocusInsideDialog = (trigger: HTMLElement | null | undefined) =>
    trigger?.closest('dialog')?.querySelector<HTMLElement>('[data-timing-root]') ?? trigger

const snapLabel = (target: SnapTarget) => {
    const t = i18n.value.commands.timing
    if (target === 'detected') return t.detectedBeats
    if (target === 1) return t.wholeBeat
    return interpolateRaw(t.divisionLabel, String(target))
}
const snapTitle = computed(() =>
    interpolateRaw(i18n.value.commands.timing.snap, snapLabel(props.snap.target)),
)
const snapMenuItems = computed((): ManagerMenuItem[] => {
    const targets: SnapTarget[] = props.hasDetectedBeats
        ? ['detected', ...SNAP_DIVISIONS]
        : [...SNAP_DIVISIONS]
    return targets.map((target) => ({
        key: String(target),
        group: target === 'detected' ? undefined : i18n.value.commands.timing.snapGrid,
        label: snapLabel(target),
        checked: props.snap.enabled && props.snap.target === target,
    }))
})

const onSnapMenuSelect = (key: string, keyboard: boolean) => {
    const target =
        key === 'detected' ? key : SNAP_DIVISIONS.find((division) => String(division) === key)
    if (target) emit('setSnapTarget', target)
    emit('closePopup', true, !keyboard)
}

const onBgmInput = (event: Event) => {
    const val = Number((event.target as HTMLInputElement).value)
    if (Number.isFinite(val)) emit('updateVolumes', val, props.clickVolume)
}

const onClickVolInput = (event: Event) => {
    const val = Number((event.target as HTMLInputElement).value)
    if (Number.isFinite(val)) emit('updateVolumes', props.bgmVolume, val)
}
</script>

<template>
    <div
        ref="transportEl"
        class="timing-transport surface-chrome flex h-full shrink-0 items-center justify-between gap-1 bg-preview text-sm text-white/80"
        :class="[
            form === 'two' ? 'px-2' : 'px-1.5',
            isCompact ? 'border-y border-white/10' : 'border-b border-white/10',
        ]"
        data-timing-transport
    >
        <div class="timing-transport-controls flex min-w-0 flex-1 items-center gap-1">
            <!-- Stack both labels so Play and Pause take the same space. -->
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

            <!-- Clicks toggle and volume mixer button -->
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
                    @click="emit('togglePopup', 'volume', $event)"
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
                class="btn btn-secondary relative grid h-8 shrink-0 place-items-center rounded-full px-1.5 text-xs tabular-nums before:absolute before:-inset-x-0.5 before:-inset-y-1.5"
                :aria-label="`${i18n.commands.timing.speed} ${formatSpeed(speed)}`"
                :title="i18n.commands.timing.speed"
                data-timing-speed-cycle
                @mousedown.prevent
                @click="cycleSpeed"
            >
                <span class="invisible col-start-1 row-start-1" aria-hidden="true">{{
                    formatSpeed(speeds[0])
                }}</span>
                <span class="col-start-1 row-start-1">{{ formatSpeed(speed) }}</span>
            </button>

            <!-- Snap toggle and snap options menu button -->
            <div class="timing-snap flex flex-1 items-center">
                <button
                    type="button"
                    class="timing-snap-toggle btn btn-secondary btn-toggle relative flex h-8 w-8 shrink-0 items-center justify-center gap-1 rounded-l-full rounded-r-none px-0 text-xs before:absolute before:-inset-y-1.5 before:right-0 before:-left-0.5"
                    :aria-pressed="snap.enabled"
                    :aria-label="snapTitle"
                    :title="snapTitle"
                    data-timing-snap
                    @mousedown.prevent
                    @click="emit('toggleSnap')"
                >
                    <svg
                        class="h-3.5 shrink-0 fill-current"
                        :class="{
                            'timing-whole-magnet': snap.target === 1,
                            'timing-detected-magnet': snap.target === 'detected',
                        }"
                        :viewBox="snap.target === 'detected' ? '0 0 28 16' : '0 0 16 16'"
                        aria-hidden="true"
                    >
                        <path
                            d="M4 2h2.5v5.5a1.5 1.5 0 0 0 3 0V2H12v5.5a4 4 0 0 1-8 0V2Zm0 10.5h2.5V14H4v-1.5Zm5.5 0H12V14H9.5v-1.5Z"
                        />
                        <path
                            v-if="snap.target === 'detected'"
                            d="M14 2h5v2h-1.5v10h-2V4H14zM21 6h1.6v8H21zM26 6h1.6v8H26z"
                        />
                    </svg>
                    <span
                        v-if="snap.target !== 'detected'"
                        class="hidden tabular-nums @min-[5rem]/snap:inline @min-[8.75rem]/snap:hidden"
                        >{{ snap.target === 1 ? snapLabel(snap.target) : `1/${snap.target}` }}</span
                    >
                    <span
                        class="hidden @min-[8.75rem]/snap:inline"
                        :class="{ '@min-[12.5rem]/snap:text-sm': form === 'two' }"
                        >{{ snapLabel(snap.target) }}</span
                    >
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
                    @click="emit('togglePopup', 'snap', $event)"
                >
                    <ChevronIcon direction="down" class="size-2.5" />
                </button>
            </div>
        </div>

        <div class="timing-position flex shrink-0 items-center gap-1">
            <TimingReadout :playhead :duration-s="durationS" :wide="form === 'two'" />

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

    <!-- Volume mixer popup teleported into `<dialog>` top layer -->
    <PopupPanel
        v-if="volumeOpen && volumeTrigger"
        :anchor="volumeTrigger"
        :label="i18n.commands.timing.volumeMixer"
        align="start"
        panel-class="sm:w-64"
        @close="(restore, outsidePointer) => emit('closePopup', restore, outsidePointer)"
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

    <!-- Snap options menu teleported into `<dialog>` top layer -->
    <ManagerMenu
        v-if="snapOpen && snapTrigger"
        :anchor="snapTrigger"
        :label="i18n.commands.timing.snapOptions"
        :items="snapMenuItems"
        @select="onSnapMenuSelect"
        @close="(restore, outsidePointer) => emit('closePopup', restore, outsidePointer)"
    />
</template>

<style scoped>
.timing-transport {
    container: transport / inline-size;
}

@container (max-width: 49.99rem) {
    .timing-wide-label {
        display: none;
    }

    .timing-play-wide,
    .timing-pill-wide {
        width: 2rem;
        padding-left: 0;
        padding-right: 0;
    }
}

@container (width > 14.5rem) {
    .timing-snap {
        container: snap / inline-size;
    }
}

@container snap (5rem <= width < 6.25rem) {
    .timing-snap-toggle {
        width: 3.5rem;
    }

    .timing-whole-magnet {
        display: none;
    }
}

@container snap (6.25rem <= width < 8.75rem) {
    .timing-snap-toggle {
        width: 4.75rem;
    }
}

@container snap (8.75rem <= width < 12.5rem) {
    .timing-snap-toggle {
        width: 7.25rem;
    }

    .timing-detected-magnet {
        display: none;
    }
}

@container snap (min-width: 12.5rem) {
    .timing-snap-toggle {
        width: auto;
        padding-inline: 0.5rem;
    }
}

@container (max-width: 34.99rem) {
    .timing-zoom-group {
        display: none;
    }
}

@container (max-width: 19.5rem) {
    .timing-position {
        display: none;
    }
}

@container (max-width: 16.5rem) {
    .timing-transport-controls {
        gap: 0.125rem;
    }
}

@container transport (max-width: 14.5rem) {
    .timing-transport-controls button:not([data-timing-speed-cycle]) {
        max-width: 12cqi;
    }
}
</style>
