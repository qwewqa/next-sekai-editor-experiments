import { ref } from 'vue'
import { isPeeking, pushState, state } from '../../../history'
import { bgm } from '../../../history/bgm'
import { align } from '../../../utils/math'
import { bgmOffsetOperation } from '../../headerLabels'

export const bgmOffsetDelta = ref(0)

export const draggedOffset = (delta: number) =>
    delta ? align(bgm.value.offset + delta, 1000) : bgm.value.offset

export const setOffset = (offset: number) => {
    if (isPeeking.value || !Number.isFinite(offset) || offset === bgm.value.offset) return
    const operation = bgmOffsetOperation(bgm.value.offset, offset)
    const pushed = pushState(operation, {
        ...state.value,
        bgm: { ...bgm.value, offset },
    })
    return pushed ? operation : undefined
}
