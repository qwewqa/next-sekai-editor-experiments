<script setup lang="ts">
import { computed, provide, ref, useId } from 'vue'
import { maxBeat } from '../../chart/limits'
import { i18n } from '../../i18n'
import BaseModal from '../../modals/BaseModal.vue'
import { stackLongValuesKey } from '../../modals/form/fieldLayout'
import SelectField from '../../modals/form/SelectField.vue'
import type { BpmIntegral } from '../../state/integrals/bpms'
import { isWithinGridSteps } from '../../state/integrals/grid'
import { interpolateRaw } from '../../utils/interpolate'
import { withoutEllipsis } from '../commands/withoutEllipsis'
import { view } from '../view'
import { quantize, type QuantizeResult, type TimingPositions } from './core/positions'
import { SNAP_DIVISIONS, type TimingDraft } from './types'

const props = defineProps<{
    positions: TimingPositions
    originalBpms: BpmIntegral[]
    draft: TimingDraft
    section: number
}>()
const emit = defineEmits<{ close: [result?: QuantizeResult] }>()

provide(stackLongValuesKey, true)
const formId = useId()

const t = computed(() => i18n.value.commands.timing)
const title = computed(() => withoutEllipsis(t.value.quantize))
const section = ref<number | 'all'>(props.draft.anchors.length > 1 ? props.section : 'all')
const ranges = computed(() => [
    [t.value.wholeSong, 'all'] as const,
    ...props.draft.anchors.map(
        (_, i) => [interpolateRaw(t.value.sectionHeading, String(i + 1)), i] as const,
    ),
])
const division = ref(isWithinGridSteps(maxBeat, view.division) ? view.division : 4)
const divisions = [...new Set([...SNAP_DIVISIONS, 12, 16, 24, 32, 48, division.value])].sort(
    (a, b) => a - b,
)
const grids = computed(() =>
    divisions.map(
        (d) =>
            [
                d === 1 ? t.value.wholeBeat : interpolateRaw(t.value.divisionLabel, String(d)),
                d,
            ] as const,
    ),
)
const includeOffGrid = ref(false)
const result = computed(() =>
    quantize(props.positions, props.originalBpms, props.draft, {
        section: section.value === 'all' ? undefined : section.value,
        division: division.value,
        includeOffGrid: includeOffGrid.value,
    }),
)
</script>

<template>
    <BaseModal :title @close="emit('close')">
        <form
            :id="formId"
            class="flex flex-col gap-4"
            @submit.prevent="result.count && emit('close', result)"
        >
            <SelectField
                v-if="draft.anchors.length > 1"
                v-model="section"
                :label="t.range"
                :options="ranges"
            />
            <SelectField v-model="division" :label="t.snapGrid" :options="grids" />
            <label
                class="row-select relative -mx-3 flex min-h-10 items-start gap-3 rounded-xl px-3 py-2"
            >
                <input
                    v-model="includeOffGrid"
                    type="checkbox"
                    class="peer absolute inset-0 size-full opacity-0"
                />
                <span
                    class="pointer-events-none relative mt-1 size-4 shrink-0 rounded-sm border-2 border-fg after:absolute after:inset-0.5 after:scale-0 after:rounded-[1px] after:bg-fg after:transition-transform peer-checked:after:scale-100"
                    aria-hidden="true"
                />
                <span class="pointer-events-none min-w-0 flex-1 text-balance wrap-anywhere">{{
                    t.includeOffGrid
                }}</span>
            </label>
        </form>
        <template #footer>
            <div class="flex w-full flex-wrap items-center justify-end gap-2">
                <span
                    class="min-w-0 grow basis-32 text-sm leading-tight text-balance wrap-anywhere text-fg/80 tabular-nums"
                    role="status"
                >
                    {{
                        result.count
                            ? interpolateRaw(t.quantizeCount, result.count)
                            : t.fitUnchanged
                    }}
                </span>
                <button
                    type="submit"
                    :form="formId"
                    class="btn btn-primary h-9 max-w-full min-w-24 shrink-0 truncate rounded-full px-4"
                    :disabled="!result.count"
                >
                    {{ title }}
                </button>
            </div>
        </template>
    </BaseModal>
</template>
