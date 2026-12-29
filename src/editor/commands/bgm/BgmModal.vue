<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowReactive, watch } from 'vue'
import { isPeeking, liveState } from '../../../history'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import FileField from '../../../modals/form/FileField.vue'
import FormModal from '../../../modals/form/FormModal.vue'
import NumberField from '../../../modals/form/NumberField.vue'
import LoadingModal from '../../../modals/LoadingModal.vue'
import type { Bgm } from '../../../state/bgm'
import { formatTime } from '../../../utils/format'
import { inlineName } from '../../../utils/inlineName'
import { releaseWaveform, type Waveform } from '../../../waveform'
import { bgmStatus } from '../../media/heldBgm'
import { downloadBgm } from './downloadBgm'
import type { PickedBgm } from '../../media/applyPick'
import { loadPickedBgm } from './loadPicked'

const props = defineProps<{
    bgm: Bgm
    file?: File
}>()

const emit = defineEmits<{
    close: [result?: { bgm: Bgm; openTiming: boolean }]
}>()

// Drops float noise: 0.0041 s shows as 4.1 ms, not 4.1000000000000005.
const shownOffset = Number((props.bgm.offset * 1000).toPrecision(15))

const model = shallowReactive({
    ...props.bgm,
    offset: shownOffset,
})

let request: AbortController | undefined
let ownedWaveform: Waveform | undefined
// Whether a file was picked here: the dialog then shows that file, not the live BGM.
const picked = ref(false)
const hasChanges = () => picked.value || model.offset !== shownOffset

// The live BGM may get its audio or its waveform while this is open (it is read back from storage
// after a reload). The dialog takes them, so confirming does not drop them.
watch(
    () => liveState.value.bgm,
    (live) => {
        if (picked.value || !live.buffer || live.meta !== props.bgm.meta) return
        if (model.buffer && model.buffer !== live.buffer) return
        model.buffer = live.buffer
        model.source = live.source
        model.waveform = live.waveform
    },
)

// Show "BGM not loaded" only after checking storage. The audio may still be decoding.
const unheld = ref(false)
if (props.bgm.meta && !props.bgm.buffer) {
    const { hash, size } = props.bgm.meta
    void bgmStatus(hash, size).then((status) => {
        unheld.value = status === 'absent'
    })
}
const fileLabel = computed(() => {
    const name = inlineName(model.meta?.filename ?? model.filename ?? '')
    if (!unheld.value || model.buffer) return name || i18n.value.commands.bgm.modal.file
    return name ? `${name} · ${i18n.value.save.bgmNotLoaded}` : i18n.value.save.bgmNotLoaded
})
const shownFile = computed(() =>
    model.buffer
        ? `${formatTime(model.buffer.duration)} · ${i18n.value.commands.previewAssets.choose}`
        : i18n.value.notice.chooseAudio,
)

// The live BGM's bytes, when this tab has them (not what was picked here).
const showDownload = computed(() => !!liveState.value.bgm.source && !picked.value)

const onClose = () => {
    request?.abort()
    emit('close')
}

onBeforeUnmount(() => {
    request?.abort()
    releaseWaveform(ownedWaveform)
})
// It edits the live BGM, so a chart change or a peek closes it.
watch([() => liveState.value.store, isPeeking], onClose, { flush: 'sync' })

const onSelect = (file: File) => {
    request?.abort()
    const current = new AbortController()
    request = current

    void showModal(LoadingModal, {
        title: () => i18n.value.commands.bgm.title,
        async *task(signal: AbortSignal) {
            const cancel = () => {
                current.abort()
            }
            signal.addEventListener('abort', cancel, { once: true })
            let loaded: PickedBgm | undefined
            let published = false
            try {
                loaded = yield* loadPickedBgm(
                    file,
                    () => current.signal.aborted || signal.aborted,
                    current.signal,
                )
                releaseWaveform(ownedWaveform)
                ownedWaveform = loaded.waveform
                model.filename = loaded.filename
                model.buffer = loaded.buffer
                model.waveform = loaded.waveform
                model.source = loaded.source
                model.meta = loaded.meta
                picked.value = true
                published = true
            } finally {
                signal.removeEventListener('abort', cancel)
                if (!published) releaseWaveform(loaded?.waveform)
                if (request === current) request = undefined
            }
        },
    })
}

if (props.file) {
    onSelect(props.file)
}

const onSubmit = (openTiming: boolean) => {
    request?.abort()
    // Ownership passes to chart history only after the user confirms this BGM.
    ownedWaveform = undefined
    emit('close', {
        bgm: {
            // eslint-disable-next-line @typescript-eslint/no-misused-spread
            ...model,
            // An untouched offset stays exact; 4.1 / 1000 would be 0.0040999999999999995.
            offset:
                model.offset === shownOffset
                    ? props.bgm.offset
                    : Number((model.offset / 1000).toPrecision(15)),
        },
        openTiming,
    })
}

const onConfirmAndEditTiming = (event: MouseEvent) => {
    const form = (event.currentTarget as HTMLButtonElement).form
    if (form?.reportValidity()) onSubmit(true)
}
</script>

<template>
    <FormModal
        :title="i18n.commands.bgm.title"
        :has-changes
        @close="onClose"
        @submit="onSubmit(false)"
    >
        <FileField :label="fileLabel" :value="shownFile" @select="onSelect" />
        <NumberField
            v-model="model.offset"
            :label="i18n.commands.bgm.modal.offset"
            :description="i18n.commands.bgm.modal.offsetDescription"
            step="any"
        />
        <template v-if="showDownload || model.buffer" #actions>
            <button
                v-if="showDownload"
                class="btn btn-secondary min-h-9 max-w-full min-w-24 rounded-full px-4 py-1 leading-tight text-balance"
                type="button"
                @click="downloadBgm(liveState.bgm)"
            >
                {{ i18n.commands.bgm.modal.download }}
            </button>
            <button
                v-if="model.buffer"
                class="btn btn-secondary min-h-9 max-w-full min-w-24 rounded-full px-4 py-1 leading-tight text-balance"
                type="button"
                @click="onConfirmAndEditTiming"
            >
                {{ i18n.commands.bgm.modal.confirmAndEditTiming }}
            </button>
        </template>
    </FormModal>
</template>
