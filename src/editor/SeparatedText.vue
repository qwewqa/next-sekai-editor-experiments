<script setup lang="ts">
import { computed } from 'vue'

// Pass a string for running text or an array of short values to wrap separately.
const props = defineProps<{ text: string | readonly string[] }>()
// Chromium can break before a span that starts with a space. Keep the last
// character with the separator. This preserves the original spaces on copy.
const parts = computed(() =>
    typeof props.text === 'string' ? props.text.split(/(\S ·)(?= )/u) : props.text,
)
</script>

<template>
    <!-- Short values wrap as a group. As in notice headings, a separator that
         would start a line falls outside the left edge. -->
    <span v-if="typeof text !== 'string'" class="block overflow-hidden">
        <span class="-ml-2.5 flex flex-wrap">
            <span v-for="(part, index) in parts" :key="index" class="relative min-w-0 pl-2.5"
                ><span v-if="index" class="absolute left-0 w-2.5 text-center">{{ ' · ' }}</span
                >{{ part }}</span
            >
        </span>
    </span>
    <template v-else>
        <template v-for="(part, index) in parts" :key="index">
            <span v-if="index % 2" class="whitespace-nowrap">{{ part }}</span>
            <template v-else>{{ part }}</template>
        </template>
    </template>
</template>
