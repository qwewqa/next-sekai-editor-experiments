import type { Command } from '..'
import { timingChartTime } from '../..'
import { isPeeking, liveState, pushState } from '../../../history'
import { createHistoryOperation } from '../../../history/createHistoryOperation'
import { refuseWhilePeeking } from '../../../history/peek'
import { queuedMovesSettled } from '../../../history/stack'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import { loadForAction } from '../../loadFailure'
import { notify } from '../../notification'
import { stopPlayer } from '../../player'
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
        const loaded = await loadForAction(async () => ({
            modal: (await import('../../timing/TimingEditorModal.vue')).default,
            apply: await import('./applyTiming'),
        }))
        if (!loaded) return
        for (let moves = queuedMovesSettled(); moves; moves = queuedMovesSettled()) await moves
        if (isPeeking.value) {
            refuseWhilePeeking()
            return
        }
        const {
            modal: TimingEditorModal,
            apply: { buildTimingState, createTimingEditGuard },
        } = loaded
        stopPlayer(false)
        const guard = createTimingEditGuard()
        try {
            const draft = await showModal(
                TimingEditorModal,
                { chartTime: timingChartTime.value, isChartCurrent: () => guard.isCurrent() },
                { size: 'large', wide: true },
            )
            if (!draft) return
            if (!guard.isCurrent()) {
                notify(() => i18n.value.commands.timing.chartChanged)
                return
            }
            const { nextState, input } = buildTimingState(liveState.value, draft)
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
