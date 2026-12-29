<script setup lang="ts">
import { computed, useId } from 'vue'
import { i18n } from '../../i18n'
import { interpolateRaw } from '../../utils/interpolate'

const props = defineProps<{ locked: boolean; disabled?: boolean; compact?: boolean }>()
const emit = defineEmits<{ 'update:locked': [locked: boolean] }>()
const name = useId()
const t = computed(() => i18n.value.commands.timing)
const label = (times: boolean) => (times ? t.value.lockLaterTimes : t.value.lockLaterBeats)
const compactLabel = computed(() =>
    interpolateRaw(i18n.value.modals.form.choiceLine, t.value.lockLater, label(props.locked)),
)
</script>

<template>
    <button
        v-if="compact"
        type="button"
        class="btn btn-secondary relative flex h-8 shrink-0 items-center justify-center gap-1 rounded-full px-1.5 text-xs whitespace-nowrap before:absolute before:-inset-x-0.5 before:-inset-y-1"
        :disabled="disabled"
        :aria-label="compactLabel"
        :title="compactLabel"
        :data-timing-lock-mode="locked ? 'times' : 'beats'"
        @mousedown.prevent
        @click="emit('update:locked', !locked)"
    >
        <svg class="size-3 shrink-0 fill-current" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="3" y="7" width="10" height="8" rx="1.5" />
            <path
                d="M5.5 8V5a2.5 2.5 0 0 1 5 0v3"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                fill="none"
            />
        </svg>
        <span class="grid place-items-center" aria-hidden="true">
            <span
                v-for="times in [false, true]"
                :key="String(times)"
                class="col-start-1 row-start-1"
                :class="{ invisible: locked !== times }"
            >
                {{ label(times) }}
            </span>
        </span>
    </button>

    <div v-else class="flex w-full min-w-0 items-center justify-between gap-1">
        <span class="min-w-0 text-xs leading-tight font-bold text-fg/80">
            {{ t.lockLater }}
        </span>
        <div
            class="flex shrink-0 items-center rounded-full bg-recess p-0.5 shadow-track"
            :class="{ 'pointer-events-none opacity-40': disabled }"
            role="radiogroup"
            :aria-label="t.lockLater"
        >
            <label
                v-for="times in [false, true]"
                :key="String(times)"
                class="segment-choice relative shrink-0"
            >
                <input
                    class="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0"
                    type="radio"
                    :name="name"
                    :value="times ? 'times' : 'beats'"
                    :checked="locked === times"
                    :disabled="disabled"
                    @change="emit('update:locked', times)"
                />
                <span class="segment-face h-7 px-1.5 text-xs">{{ label(times) }}</span>
            </label>
        </div>
    </div>
</template>
