import type { Command } from '..'
import { isPeeking, liveState, pushState } from '../../../history'
import { bgm as currentBgm } from '../../../history/live'
import { refuseWhilePeeking } from '../../../history/peek'
import { session } from '../../../history/session'
import { i18n } from '../../../i18n'
import { showModal } from '../../../modals'
import type { Bgm } from '../../../state/bgm'
import { releaseWaveform } from '../../../waveform'
import { createAsyncEditGuard } from '../../asyncEditGuard'
import { bgmOperation } from '../../headerLabels'
import { applyPick, type PickedBgm } from '../../media/applyPick'
import { cacheBgm } from '../../media/heldBgm'
import { notify } from '../../notification'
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
    const openingBgm = currentBgm.value
    try {
        const result: { bgm: Bgm; openTiming: boolean } | undefined = await showModal(BgmModal, {
            bgm: openingBgm,
            file,
        })
        // A stale prompt cannot replace later edits.
        if (!result) return
        let newBgm = result.bgm
        if (!guard.isCurrent()) {
            if (newBgm.waveform !== openingBgm.waveform) releaseWaveform(newBgm.waveform)
            return
        }
        // The file the state names, picked while it has no audio: attached as Choose Audio…
        // attaches it, with no step; only an offset changed with it is one.
        const named = currentBgm.value
        const { meta, buffer, source } = newBgm
        if (meta && buffer && source && !named.buffer && named.meta?.hash === meta.hash) {
            const picked: PickedBgm = {
                filename: newBgm.filename ?? meta.filename,
                buffer,
                ...(newBgm.waveform ? { waveform: newBgm.waveform } : {}),
                source,
                meta,
            }
            applyPick(picked, session.value.sessionId, bgmOperation)
            newBgm = { ...currentBgm.value, offset: newBgm.offset }
        }
        const old = currentBgm.value
        if (
            newBgm.buffer !== old.buffer ||
            newBgm.waveform !== old.waveform ||
            newBgm.offset !== old.offset ||
            newBgm.filename !== old.filename
        ) {
            const operation = bgmOperation(old, newBgm)
            if (!pushState(operation, { ...liveState.value, bgm: newBgm })) {
                if (newBgm.waveform !== old.waveform) releaseWaveform(newBgm.waveform)
                return
            }
            // Undo and Redo across this change land with its audio.
            cacheBgm(newBgm)
            notify(() => operation.fallback.text)
        }
        if (result.openTiming && currentBgm.value.buffer) void runCommand(timing, 'button')
    } finally {
        guard.dispose()
    }
}
