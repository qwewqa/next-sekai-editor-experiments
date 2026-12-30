<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { i18n } from '../../i18n'
import { TEMPO_CLASSES } from '../../tempoDetect/reader/primitives'
import { theme } from '../../theme'
import { formatTime } from '../../utils/format'
import { clamp } from '../../utils/math'
import {
    getTimingCanvasPalette,
    syncCanvasBackingSize,
    timeToX,
    xToTime,
    TIMELINE_LOOP_BAR_HEIGHT,
    TIMELINE_RULER_HEIGHT,
} from './canvas'
import { bucketBpms, rasterizeTempo, drawTraces, sampleModel } from './canvas/modelOutputs'
import { modelProbabilities } from './core/modelCache'
import type { CachedTimingModel, TimingDraft, TimingPlayhead, TimingViewport } from './types'

const props = defineProps<{
    model: CachedTimingModel
    viewport: TimingViewport
    durationS: number
    dpr: number
    playhead: TimingPlayhead
    timelineX?: number
    beforeInteract?: () => TimingDraft | null
}>()
const emit = defineEmits<{ seek: [timeS: number] }>()

const labels = computed(() => i18n.value.commands.timing)
const palette = computed(() => getTimingCanvasPalette(theme.value))
const data = computed(() => modelProbabilities(props.model))
const traces = useTemplateRef<HTMLCanvasElement>('traces')
const heatmap = useTemplateRef<HTMLCanvasElement>('heatmap')
const traceHeight = ref(0)
const resize = new ResizeObserver(() => {
    traceHeight.value = traces.value?.clientHeight ?? 0
})
onMounted(() => {
    if (traces.value) {
        traceHeight.value = traces.value.clientHeight
        resize.observe(traces.value)
    }
})
onBeforeUnmount(() => {
    cancelAnimationFrame(drawFrame)
    resize.disconnect()
    for (const canvas of [traces.value, heatmap.value]) {
        if (canvas) canvas.width = canvas.height = 0
    }
})

let drawFrame = 0
let image: ImageData | undefined
const draw = () => {
    drawFrame = 0
    const lines = traces.value
    const map = heatmap.value
    const view = props.viewport
    const height = traceHeight.value
    if (!lines || !map || !height || !view.widthPx) return
    const { backingWidth, backingHeight } = syncCanvasBackingSize(
        lines,
        view.widthPx,
        height,
        props.dpr,
    )
    const mapWidth = Math.max(1, Math.round(view.widthPx))
    if (map.width !== mapWidth) map.width = mapWidth
    const ctx = lines.getContext('2d')
    const tempo = map.getContext('2d')
    if (!ctx || !tempo) return
    ctx.setTransform(backingWidth / view.widthPx, 0, 0, backingHeight / height, 0, 0)
    drawTraces(ctx, data.value, { ...view, heightPx: height }, props.durationS, theme.value)
    if (image?.width !== mapWidth) image = tempo.createImageData(mapWidth, TEMPO_CLASSES)
    rasterizeTempo(image, data.value.tempo, view, props.durationS, theme.value)
    tempo.putImageData(image, 0, 0)
}

watch(
    [data, () => props.viewport, () => props.durationS, () => props.dpr, theme, traceHeight],
    () => {
        if (!drawFrame) drawFrame = requestAnimationFrame(draw)
    },
)

const pointer = shallowRef<{ x: number; bucket?: number }>()
let press: PointerEvent | undefined
const inspect = (event: PointerEvent) => {
    const map = heatmap.value
    if (!map || !event.isPrimary) return
    if (
        press &&
        Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) >=
            (press.pointerType === 'mouse' ? 4 : 6)
    ) {
        press = undefined
    }
    const rect = map.getBoundingClientRect()
    const y = (event.clientY - rect.top) / rect.height
    pointer.value = {
        x: event.clientX - rect.left,
        bucket: y >= 0 && y < 1 ? TEMPO_CLASSES - 1 - Math.floor(y * TEMPO_CLASSES) : undefined,
    }
}
const startProbe = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) {
        press = undefined
        return
    }
    if (props.beforeInteract && !props.beforeInteract()) return
    press = event
    inspect(event)
}
const endProbe = (event: PointerEvent) => {
    if (!event.isPrimary) return
    inspect(event)
    const point = pointer.value
    if (event.pointerType !== 'mouse') pointer.value = undefined
    if (press?.pointerId !== event.pointerId || !point) return
    press = undefined
    emit('seek', clamp(xToTime(point.x, props.viewport), 0, props.durationS))
}
const clearProbe = (event: PointerEvent) => {
    if (!event.isPrimary) return
    press = undefined
    pointer.value = undefined
}

const cursorX = computed(() => timeToX(props.playhead.timeS, props.viewport))
const probeX = computed(() => pointer.value?.x ?? props.timelineX)
const sample = computed(() => {
    const time =
        probeX.value === undefined ? props.playhead.timeS : xToTime(probeX.value, props.viewport)
    if (time >= props.durationS) return
    return sampleModel(data.value, time, pointer.value?.bucket)
})
const percent = (p?: number) => (p === undefined ? '—' : (p * 100).toFixed(1) + '%')
</script>

<template>
    <div
        class="outputs relative flex shrink-0 flex-col border-t border-white/15 text-xs text-white tabular-nums"
        :style="{ background: palette.detectedLaneBg }"
        role="group"
        :aria-label="labels.showModelOutputs"
        data-timing-model
    >
        <div
            class="relative flex min-h-0 flex-1 cursor-crosshair touch-pan-y flex-col"
            @pointerdown.prevent="startProbe"
            @pointermove="inspect"
            @pointerleave="clearProbe"
            @pointercancel="clearProbe"
            @pointerup="endProbe"
        >
            <canvas ref="traces" class="block h-[46%] w-full" aria-hidden="true" />
            <span
                aria-hidden="true"
                class="trace-label pointer-events-none absolute top-0 left-0"
                :style="{ color: palette.modelBeat }"
                >{{ labels.modelBeat }}</span
            >
            <span
                aria-hidden="true"
                class="trace-label pointer-events-none absolute top-[23%] left-0"
                :style="{ color: palette.modelDownbeat }"
                >{{ labels.modelDownbeat }}</span
            >
            <div class="relative min-h-0 flex-1">
                <canvas
                    ref="heatmap"
                    class="block size-full [image-rendering:pixelated]"
                    :height="TEMPO_CLASSES"
                    aria-hidden="true"
                />
                <div
                    v-if="data.tempo.length"
                    aria-hidden="true"
                    class="axis pointer-events-none absolute inset-y-0 left-0 flex flex-col justify-between bg-black/60 px-1 text-right text-[10px] leading-none"
                >
                    <span>256</span>
                    <span
                        v-for="n in [18, 12, 6]"
                        :key="n"
                        class="tick absolute right-1 translate-y-1/2"
                        :style="{ bottom: (n / TEMPO_CLASSES) * 100 + '%' }"
                        >{{ Math.round(128 * 2 ** (n / TEMPO_CLASSES)) }}</span
                    >
                    <span>128</span>
                </div>
                <div
                    v-if="pointer?.bucket !== undefined && sample?.tempo !== undefined"
                    aria-hidden="true"
                    class="pointer-events-none absolute inset-x-0 border-y border-white/60"
                    :style="{
                        bottom: (pointer.bucket / TEMPO_CLASSES) * 100 + '%',
                        height: 100 / TEMPO_CLASSES + '%',
                    }"
                />
            </div>
            <div
                v-if="cursorX >= 0 && cursorX < viewport.widthPx"
                aria-hidden="true"
                class="pointer-events-none absolute inset-y-0 left-0 w-0.5 will-change-transform"
                :style="{
                    transform: 'translateX(' + (Math.round(cursorX) - 1) + 'px)',
                    background: palette.playhead,
                    boxShadow: '0 0 0 1px ' + palette.halo,
                }"
            />
            <div
                v-if="probeX !== undefined && probeX >= 0 && probeX < viewport.widthPx"
                aria-hidden="true"
                class="pointer-events-none absolute bottom-0 left-0 border-l border-dashed border-white/90"
                :style="{
                    top:
                        Math.min(
                            0,
                            TIMELINE_LOOP_BAR_HEIGHT + TIMELINE_RULER_HEIGHT - viewport.heightPx,
                        ) + 'px',
                    transform: 'translateX(' + probeX + 'px)',
                }"
            />
        </div>
        <div
            class="readout grid border-t border-white/15 px-2 py-1 whitespace-nowrap"
            data-timing-model-readout
        >
            <span>{{ sample ? formatTime(sample.timeS) : '—' }}</span>
            <span :style="{ color: palette.modelBeat }"
                >{{ labels.modelBeat }} {{ percent(sample?.beat) }}</span
            >
            <span :style="{ color: palette.modelDownbeat }"
                >{{ labels.modelDownbeat }} {{ percent(sample?.downbeat) }}</span
            >
            <span class="tempo flex gap-2">
                <span>{{ labels.modelTempo }} {{ percent(sample?.tempo) }}</span>
                <span v-if="sample?.bucket !== undefined"
                    >≈ {{ bucketBpms(sample.bucket) }} BPM</span
                >
            </span>
        </div>
    </div>
</template>

<style scoped>
.outputs {
    height: min(45%, 17rem);
}
.trace-label {
    background: rgb(0 0 0 / 60%);
    padding: 0 0.25rem;
    font-size: 10px;
}
.readout {
    grid-template-columns: 11ch 16ch 19ch 1fr;
    line-height: 1.3;
}
.tempo > :first-child {
    min-width: 14ch;
}
@container (max-width: 42rem) {
    .readout {
        grid-template-columns: 11ch 15ch 1fr;
        font-size: min(0.75rem, 3.25cqw);
    }
    .tempo {
        grid-column: 1 / -1;
    }
}
@container (max-height: 25rem) {
    .tick,
    .trace-label {
        display: none;
    }
}
@container (max-height: 15rem) {
    .readout {
        padding-block: 0.125rem;
    }
    .axis {
        display: none;
    }
}
</style>
