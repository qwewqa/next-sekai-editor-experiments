<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { isPeeking, liveState } from '../../../history'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import FileField from '../../../modals/form/FileField.vue'
import FormModal from '../../../modals/form/FormModal.vue'
import LoadingModal from '../../../modals/LoadingModal.vue'
import { formatTime } from '../../../utils/format'
import { inlineName } from '../../../utils/inlineName'
import { releaseWaveform } from '../../../waveform'
import { bgmStatus } from '../../media/heldBgm'
import { downloadBgm } from './downloadBgm'
import type { PickedBgm } from '../../media/applyPick'
import { loadPickedBgm } from './loadPicked'

const props = defineProps<{
    file?: File
}>()

const emit = defineEmits<{
    close: [result?: { picked?: PickedBgm }]
}>()

let request: AbortController | undefined
const picked = shallowRef<PickedBgm>()
const model = computed(() => picked.value ?? liveState.value.bgm)
const hasChanges = () => !!picked.value

// Show "BGM not loaded" only after checking storage. The audio may still be decoding.
const unheld = ref(false)
if (liveState.value.bgm.meta && !liveState.value.bgm.buffer) {
    const { hash, size } = liveState.value.bgm.meta
    void bgmStatus(hash, size).then((status) => {
        unheld.value = status === 'absent'
    })
}
const fileLabel = computed(() => {
    const name = inlineName(model.value.meta?.filename ?? model.value.filename ?? '')
    if (!unheld.value || model.value.buffer) return name || i18n.value.commands.bgm.modal.file
    return name ? `${name} · ${i18n.value.save.bgmNotLoaded}` : i18n.value.save.bgmNotLoaded
})
const shownFile = computed(() =>
    model.value.buffer
        ? `${formatTime(model.value.buffer.duration)} · ${i18n.value.commands.previewAssets.choose}`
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
    releaseWaveform(picked.value?.waveform)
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
                releaseWaveform(picked.value?.waveform)
                picked.value = loaded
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

const onSubmit = () => {
    request?.abort()
    const file = picked.value
    picked.value = undefined
    emit('close', { picked: file })
}
</script>

<template>
    <FormModal :title="i18n.commands.bgm.title" :has-changes @close="onClose" @submit="onSubmit">
        <FileField :label="fileLabel" :value="shownFile" @select="onSelect" />
        <template v-if="showDownload" #actions>
            <button
                class="btn btn-secondary min-h-9 max-w-full min-w-24 rounded-full px-4 py-1 leading-tight text-balance"
                type="button"
                @click="downloadBgm(liveState.bgm)"
            >
                {{ i18n.commands.bgm.modal.download }}
            </button>
        </template>
    </FormModal>
</template>
