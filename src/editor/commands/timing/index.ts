import type { Command } from '..'
import { isPeeking, liveState, pushState } from '../../../history'
import { createHistoryOperation } from '../../../history/createHistoryOperation'
import { refuseWhilePeeking } from '../../../history/peek'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import { notify } from '../../notification'
import { buildTimingState, createTimingEditGuard } from './applyTiming'
import TimingIcon from './TimingIcon.vue'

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
    if (isPeeking.value) {
        refuseWhilePeeking()
        return
    }
    const [{ stopPlayer }, { default: TimingEditorModal }] = await Promise.all([
        import('../../player'),
        import('../../timing/TimingEditorModal.vue'),
    ])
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
}
