import type { Command } from '..'
import { isPeeking, liveState, pushState } from '../../../history'
import { createHistoryOperation } from '../../../history/createHistoryOperation'
import { refuseWhilePeeking } from '../../../history/peek'
import { queuedMovesSettled } from '../../../history/stack'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import { loadForAction } from '../../loadFailure'
import { notify } from '../../notification'
import { stopPlayer } from '../../player'
import { buildTimingState, createTimingEditGuard } from './applyTiming'
import TimingIcon from './TimingIcon.vue'

let opening = false

export const timing: Command = {
    title: () => i18n.value.commands.timing.title,
    icon: {
        is: TimingIcon,
    },
    keepsFace: true,

    execute() {
        void openTimingEditor()
    },
}

export const openTimingEditor = async () => {
    if (opening) return
    opening = true
    try {
        for (let moves = queuedMovesSettled(); moves; moves = queuedMovesSettled()) await moves
        if (isPeeking.value) {
            refuseWhilePeeking()
            return
        }
        const mod = await loadForAction(() => import('../../timing/TimingEditorModal.vue'))
        if (!mod) return
        const TimingEditorModal = mod.default
        stopPlayer(false)
        const guard = createTimingEditGuard()
        try {
            const mapped = await showModal(TimingEditorModal, {}, { size: 'large', wide: true })
            if (!mapped) return
            if (!guard.isCurrent()) {
                notify(() => i18n.value.commands.timing.chartChanged)
                return
            }
            const { nextState, input } = buildTimingState(liveState.value, mapped)
            const operation = createHistoryOperation(input)
            const pushed = pushState(operation, nextState)
            if (pushed) notify(() => operation.fallback.text)
        } finally {
            guard.dispose()
        }
    } finally {
        opening = false
    }
}
