<script setup lang="ts">
import { computed } from 'vue'
import { i18n } from '../../i18n'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import type { TimingLayoutForm, TimingPlaybackSpeed } from './types'

const props = defineProps<{
    form: TimingLayoutForm
    isPlaying: boolean
    clicksEnabled: boolean
    loopEnabled: boolean
    canLoop: boolean
    speed: TimingPlaybackSpeed
    snapEnabled: boolean
    playheadS: number
    playheadBeat: number
    durationS: number
    canSplit: boolean
    disabled?: boolean
}>()

const emit = defineEmits<{
    togglePlay: []
    toggleClicks: []
    toggleLoop: []
    cycleSpeed: []
    setSpeed: [speed: TimingPlaybackSpeed]
    toggleSnap: []
    split: []
    tap: []
    zoomIn: []
    zoomOut: []
}>()

const isCompact = computed(() => props.form === 'one' || props.form === 'short')
const isLand = computed(() => props.form === 'land')
const speeds: readonly TimingPlaybackSpeed[] = [0.5, 0.75, 1]

const formatSpeed = (value: TimingPlaybackSpeed) => `${value}×`

const formattedBeat = computed(() => {
    const displayed = Math.round((props.playheadBeat + 1) * 100) / 100
    return interpolateRaw(i18n.value.commands.timing.beatShort, displayed.toFixed(2))
})

const onTapPointerDown = (event: PointerEvent) => {
    if (props.disabled) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    emit('tap')
}

const onTapClick = (event: MouseEvent) => {
    if (props.disabled) return
    // Pointer interactions already fired on pointerdown; click handles keyboard/VoiceOver.
    if (event.detail === 0) emit('tap')
}
</script>

<template>
    <div
        class="surface-chrome flex shrink-0 items-center justify-between gap-1.5 bg-preview px-2.5 py-1.5 text-sm text-white/80"
        :class="isCompact ? 'border-y border-white/10' : 'border-b border-white/10'"
        data-timing-transport
    >
        <!-- Left transport controls -->
        <div class="flex min-w-0 items-center gap-1">
            <button
                type="button"
                class="btn btn-secondary flex h-8 shrink-0 items-center gap-1.5 rounded-full text-sm"
                :class="isCompact || isLand ? 'size-8 justify-center px-0' : 'px-2.5'"
                :disabled="disabled"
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
                <span v-if="form === 'two'">{{
                    isPlaying ? i18n.commands.timing.pause : i18n.commands.timing.play
                }}</span>
            </button>

            <button
                type="button"
                class="btn btn-secondary btn-toggle flex h-8 shrink-0 items-center justify-center rounded-full"
                :class="isCompact ? 'px-2 text-xs' : 'px-2.5 text-sm'"
                :aria-pressed="clicksEnabled"
                :aria-label="i18n.commands.timing.clicks"
                :title="i18n.commands.timing.clicks"
                :disabled="disabled"
                data-timing-clicks
                @mousedown.prevent
                @click="emit('toggleClicks')"
            >
                {{ i18n.commands.timing.clicks }}
            </button>

            <button
                type="button"
                class="btn btn-secondary btn-toggle flex h-8 shrink-0 items-center justify-center rounded-full"
                :class="isCompact ? 'px-2 text-xs' : 'px-2.5 text-sm'"
                :aria-pressed="loopEnabled"
                :aria-label="i18n.commands.timing.loop"
                :title="i18n.commands.timing.loop"
                :disabled="disabled || !canLoop"
                data-timing-loop
                @mousedown.prevent
                @click="emit('toggleLoop')"
            >
                {{ i18n.commands.timing.loop }}
            </button>

            <!-- Speed: cycle pill in compact/land, 3 quick pills in wide two-column -->
            <template v-if="form === 'two'">
                <div
                    class="flex shrink-0 items-center gap-0.5 rounded-full bg-white/10 p-0.5"
                    role="group"
                    :aria-label="i18n.commands.timing.speed"
                >
                    <button
                        v-for="value in speeds"
                        :key="value"
                        type="button"
                        class="btn btn-secondary btn-toggle h-7 rounded-full px-2 text-xs tabular-nums"
                        :aria-pressed="speed === value"
                        :disabled="disabled"
                        :data-timing-speed="value"
                        @mousedown.prevent
                        @click="emit('setSpeed', value)"
                    >
                        {{ formatSpeed(value) }}
                    </button>
                </div>
            </template>
            <button
                v-else
                type="button"
                class="btn btn-secondary h-8 shrink-0 rounded-full px-2 text-xs tabular-nums"
                :aria-label="i18n.commands.timing.speed"
                :title="i18n.commands.timing.speed"
                :disabled="disabled"
                data-timing-speed-cycle
                @mousedown.prevent
                @click="emit('cycleSpeed')"
            >
                {{ formatSpeed(speed) }}
            </button>

            <button
                type="button"
                class="btn btn-secondary btn-toggle flex h-8 shrink-0 items-center justify-center rounded-full"
                :class="isCompact ? 'px-2 text-xs' : 'px-2.5 text-sm'"
                :aria-pressed="snapEnabled"
                :aria-label="i18n.commands.timing.snap"
                :title="i18n.commands.timing.snap"
                :disabled="disabled"
                data-timing-snap
                @mousedown.prevent
                @click="emit('toggleSnap')"
            >
                {{ i18n.commands.timing.snap }}
            </button>
        </div>

        <!-- Right side: quick chart actions + time readout + zoom -->
        <div class="flex min-w-0 shrink-0 items-center gap-1.5">
            <button
                v-if="form === 'two'"
                type="button"
                class="ghost ghost-chrome flex h-8 shrink-0 items-center rounded-full px-2.5 text-sm"
                :disabled="disabled || !canSplit"
                data-timing-split-bar
                @mousedown.prevent
                @click="emit('split')"
            >
                {{ i18n.commands.timing.split }}
            </button>
            <button
                v-if="!isCompact"
                type="button"
                class="ghost ghost-chrome flex h-8 shrink-0 items-center rounded-full px-2 text-sm"
                :disabled="disabled"
                data-timing-tap-bar
                @mousedown.prevent
                @pointerdown="onTapPointerDown"
                @click="onTapClick"
            >
                {{ i18n.commands.timing.tap }}
            </button>

            <span
                class="shrink-0 text-xs text-white/80 tabular-nums"
                :class="isCompact ? 'hidden min-[26rem]:inline' : 'inline'"
                data-timing-readout
            >
                {{ formatTime(playheadS) }}
                <template v-if="form === 'two'">
                    / {{ formatTime(durationS) }} · {{ formattedBeat }}
                </template>
            </span>

            <div v-if="!isCompact" class="flex shrink-0 items-center gap-0.5">
                <button
                    type="button"
                    class="ghost ghost-chrome flex size-8 items-center justify-center rounded-full"
                    :aria-label="i18n.commands.timing.zoomOut"
                    :title="i18n.commands.timing.zoomOut"
                    :disabled="disabled"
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
                    :disabled="disabled"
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
</template>
