import {
    isImporting,
    onImportProgress,
    RESUME_POLL_MS,
    RESUME_WAIT_MS,
    resumeOnce,
    whenImported,
} from '../../local/open/importLoop'
import { storedRead } from '../../local/storedRead'
import type { BuildEnv } from './build'
import type { Preparing, PreparingKind, SaveUi } from './dialogs'

// The wait for a chain's open imports: a Save, Save As… and Export wait
// for them in "Preparing…" before they read the chain, and our own completed Save is recorded only
// after them.

/**
 * A Save's "Preparing…": its dialog once opened, and the Save's own cancel, which the dialog's
 * Cancel sets and which outlives the dialog. Every wait the Save makes after it opens ends on it.
 */
export type PreparingSlot = {
    dialog?: Preparing
    name: string
    /** How its dialog opens: the Save UI's, given by the flow (this module loads in Node). */
    ui: { preparing: SaveUi['preparing'] }
    /** An export's picker: its dialog's title and button name that export. */
    kind?: Exclude<PreparingKind, 'save'>
    timer?: ReturnType<typeof setTimeout>
    cancel: AbortController
}

export const openPreparing = (slot: PreparingSlot) => {
    if (slot.dialog) return slot.dialog
    const dialog = slot.ui.preparing(slot.name, slot.kind)
    slot.dialog = dialog
    if (dialog.signal.aborted) slot.cancel.abort()
    else
        dialog.signal.addEventListener('abort', () => {
            slot.cancel.abort()
        })
    return dialog
}

/** A build longer than this shows "Preparing…". */
export const PREPARING_MS = 1000

export { RESUME_WAIT_MS }

/** Resolves true after `ms`, or false at once when `signal` aborts. */
export const pause = (ms: number, signal?: AbortSignal) =>
    new Promise<boolean>((resolve) => {
        if (signal?.aborted) {
            resolve(false)
            return
        }
        const stop = () => {
            clearTimeout(timer)
            resolve(false)
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', stop)
            resolve(true)
        }, ms)
        signal?.addEventListener('abort', stop, { once: true })
    })

/**
 * Show progress for imports running in this tab. Try to resume idle imports.
 * Poll for up to RESUME_WAIT_MS if another tab holds the lock or the list cannot be read.
 * 'done' ends the wait. The build and `recordOwnSave` still check for pending imports.
 * Return 'unlinked' only if the open session lost its file binding during its own import.
 */
export const waitForChainImports = async (
    env: Pick<BuildEnv, 'worker' | 'session'> & { chainId: string },
    slot: PreparingSlot,
    resume?: () => Promise<void>,
): Promise<'done' | 'cancelled' | 'unlinked'> => {
    const request = resumeOnce(resume)
    for (let waited = 0; ;) {
        const listed = await storedRead(env.worker, 'openPendingImports', { chainId: env.chainId })
        const pending = listed.storedRead === 'failed' ? undefined : listed.storedValue
        if (pending && !pending.length) return 'done'
        const here = pending?.find((each) => isImporting(each.sessionId))
        if (!here) {
            if (waited >= RESUME_WAIT_MS) return 'done'
            openPreparing(slot)
            if (pending?.[0]) request(pending[0].sessionId)
            if (!(await pause(RESUME_POLL_MS, slot.cancel.signal))) return 'cancelled'
            waited += RESUME_POLL_MS
            continue
        }
        const dialog = openPreparing(slot)
        // The import's progress, from the batches it has run.
        const stop = onImportProgress(here.sessionId, (progress) => {
            dialog.importing(progress)
        })
        try {
            const outcome = await whenImported(here.sessionId, slot.cancel.signal)
            if (outcome.kind === 'unlinked' && here.sessionId === env.session.id) return 'unlinked'
        } catch {
            return 'cancelled'
        } finally {
            stop()
            dialog.importing(undefined)
        }
    }
}
