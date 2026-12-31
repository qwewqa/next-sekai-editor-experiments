import type { Tool } from '..'
import { i18n } from '../../../i18n'
import { notify } from '../../notification'
import { yToTime } from '../../view'
import OffsetField from './OffsetField.vue'
import { bgmOffsetDelta, draggedOffset, setOffset } from './value'

let activeTime = 0

export const offset: Tool = {
    title: () => i18n.value.tools.offset.title,

    sidebar: OffsetField,

    cursor: () => 'ns-resize',

    dragStart(x, y) {
        activeTime = yToTime(y)

        bgmOffsetDelta.value = 0

        return true
    },

    dragUpdate(x, y) {
        bgmOffsetDelta.value = activeTime - yToTime(y)
    },

    dragEnd(x, y) {
        bgmOffsetDelta.value = 0

        // A drop back where it started keeps the offset exact.
        const delta = activeTime - yToTime(y)
        const operation = setOffset(draggedOffset(delta))
        if (operation) notify(() => operation.fallback.text)
    },

    dragCancel() {
        bgmOffsetDelta.value = 0
    },
}
