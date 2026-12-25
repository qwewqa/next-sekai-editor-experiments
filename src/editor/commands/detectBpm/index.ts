import type { Command } from '..'
import { isPeeking, liveState, pushState } from '../../../history'
import { createHistoryOperation } from '../../../history/createHistoryOperation'
import { refuseWhilePeeking } from '../../../history/peek'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import { notify } from '../../notification'
import { buildDetectedTempoState, createDetectBpmEditGuard } from './applyTempoMap'
import DetectBpmIcon from './DetectBpmIcon.vue'
import DetectBpmModal from './DetectBpmModal.vue'

export const detectBpm: Command = {
    title: () => i18n.value.commands.detectBpm.title,
    icon: {
        is: DetectBpmIcon,
    },
    keepsFace: true,

    execute() {
        void openDetectBpm()
    },
}

export const openDetectBpm = async () => {
    if (isPeeking.value) {
        refuseWhilePeeking()
        return
    }
    const guard = createDetectBpmEditGuard()
    try {
        const mapped = await showModal(DetectBpmModal, {})
        if (!mapped) return
        if (!guard.isCurrent()) {
            notify(() => i18n.value.commands.detectBpm.chartChanged)
            return
        }
        const { nextState, input } = buildDetectedTempoState(liveState.value, mapped)
        const operation = createHistoryOperation(input)
        const pushed = pushState(operation, nextState)
        if (pushed) notify(() => operation.fallback.text)
    } finally {
        guard.dispose()
    }
}
