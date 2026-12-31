<script setup lang="ts">
import { computed } from 'vue'
import { bgmOffsetDelta, draggedOffset, setOffset } from './value'
import { isPeeking } from '../../../history'
import { i18n } from '../../../i18n'
import NumberField from '../../../modals/form/NumberField.vue'
import { settings } from '../../../settings'

// Shift the decimal point so 4.1 ms stays 0.0041 s.
const shift = (value: number, places: number) => {
    const [mantissa = '', exponent = '0'] = String(value).split('e')
    return Number(`${mantissa}e${Number(exponent) + places}`)
}

const milliseconds = computed({
    get: () => shift(draggedOffset(bgmOffsetDelta.value), 3),
    set: (value: number) => {
        if (value !== milliseconds.value) setOffset(shift(value, -3))
    },
})
</script>

<template>
    <NumberField
        v-model="milliseconds"
        :label="i18n.commands.offset.label"
        :description="settings.showPropertyDescriptions ? i18n.commands.offset.description : null"
        :disabled="isPeeking"
        step="any"
    />
</template>
