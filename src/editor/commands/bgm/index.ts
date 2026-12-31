import type { Command } from '..'
import { isPeeking, liveState, pushState } from '../../../history'
import { bgm as currentBgm } from '../../../history/live'
import { refuseWhilePeeking } from '../../../history/peek'
import { session } from '../../../history/session'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import { releaseWaveform } from '../../../waveform'
import { createAsyncEditGuard } from '../../asyncEditGuard'
import { bgmOperation } from '../../headerLabels'
import { applyPick, type PickedBgm } from '../../media/applyPick'
import { cacheBgm } from '../../media/heldBgm'
import { runCommand } from '../runCommand'
import { timing } from '../timing'
import BgmIcon from './BgmIcon.vue'
import BgmModal from './BgmModal.vue'

export const bgm: Command = {
    title: () => i18n.value.commands.bgm.title,
    icon: {
        is: BgmIcon,
    },

    execute() {
        void changeBgm()
    },
}

export const changeBgm = async (file?: File) => {
    // An edit: refused while peeking.
    if (isPeeking.value) {
        refuseWhilePeeking()
        return
    }
    const guard = createAsyncEditGuard()
    try {
        const result: { picked?: PickedBgm } | undefined = await showModal(BgmModal, { file })
        if (!result) return
        const { picked } = result
        if (!guard.isCurrent()) {
            releaseWaveform(picked?.waveform)
            return
        }
        if (picked) {
            const old = currentBgm.value
            if (!old.buffer && old.meta?.hash === picked.meta.hash) {
                // Reattach the missing audio without a History step.
                applyPick(picked, session.value.sessionId, bgmOperation)
            } else if (
                picked.buffer !== old.buffer ||
                picked.waveform !== old.waveform ||
                picked.filename !== old.filename
            ) {
                const bgm = { ...picked, offset: old.offset }
                if (!pushState(bgmOperation(old, bgm), { ...liveState.value, bgm })) {
                    releaseWaveform(picked.waveform)
                    return
                }
                cacheBgm(bgm)
            }
        }
        if (currentBgm.value.buffer) void runCommand(timing, 'button')
    } finally {
        guard.dispose()
    }
}
