<script setup lang="ts">
import { computed } from 'vue'
import { i18n } from '../../i18n'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { formatSectionBeat } from './core/math'
import type { TimingPlayhead } from './types'

const props = defineProps<{
    playhead: TimingPlayhead
    durationS: number
    wide: boolean
}>()

const formattedBeatBar = computed(() => {
    const barNum = Math.max(1, props.playhead.bar)
    return interpolateRaw(
        i18n.value.commands.timing.beatBarReadout,
        formatSectionBeat(props.playhead.beat),
        String(barNum),
    )
})
</script>

<template>
    <div
        v-if="wide"
        class="flex w-42 shrink-0 flex-col items-end overflow-hidden text-right leading-tight whitespace-nowrap text-white/85 tabular-nums"
        data-timing-readout
    >
        <span class="w-full truncate text-[11px]">
            {{ formatTime(playhead.timeS) }} / {{ formatTime(durationS) }}
        </span>
        <span class="w-full truncate text-[11px] text-white/80">
            {{ formattedBeatBar }}
        </span>
    </div>

    <span
        v-else
        class="w-15 shrink-0 overflow-hidden text-right text-xs whitespace-nowrap text-white/85 tabular-nums"
        data-timing-readout
    >
        {{ formatTime(playhead.timeS) }}
    </span>
</template>
