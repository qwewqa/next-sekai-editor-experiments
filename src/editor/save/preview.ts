import type { SaveSizeEstimate } from '../../local/save/estimate'
import type { SaveDialogInput } from './dialogs'
import { totalOf } from './total'

// The estimate this tab last loaded for a chain, kept here because the storage worker's own cache
// is out of the page's reach. It is current while the session has taken no entry since and the
// head's BGM is the one it was made for, so a reopen shows it at once.

type Known = { key: string; estimate: SaveSizeEstimate }

const known = new Map<string, Known>()

/** What an estimate was made for: the saved session, its next `seq` and the head's BGM. */
export const estimateKey = (
    session: { id: string; nextSeq: number },
    bgm: string | undefined,
): string => `${session.id}/${session.nextSeq}/${bgm ?? ''}`

export const knownEstimate = (chainId: string, key: string) => {
    const each = known.get(chainId)
    return each?.key === key ? each.estimate : undefined
}

export const rememberEstimate = (chainId: string, key: string, estimate: SaveSizeEstimate) => {
    known.set(chainId, { key, estimate })
}

/** The dialogs' loaded estimates, so the flow sizes a build by what the user saw. */
const loaded = new WeakMap<SaveDialogInput, SaveSizeEstimate>()

export const noteLoaded = (input: SaveDialogInput, estimate: SaveSizeEstimate) => {
    loaded.set(input, estimate)
}

/**
 * The dialog's total for the ticks answered, or undefined while no estimate has loaded or a ticked
 * row's size is unknown.
 */
export const estimatedTotal = (
    input: SaveDialogInput,
    ticks: { history: boolean; bgm: boolean },
) => {
    const estimate = loaded.get(input)
    if (!estimate) return
    return totalOf(estimate, { ...ticks, bgm: input.bgm.kind === 'held' && ticks.bgm })
}

/** Over this estimated size a download build on a touch device opens "Preparing…" at once. */
export const LARGE_BUILD_BYTES = 2 * 1024 * 1024

/** A touch device: the activation of a tap may lapse during a long build. */
export const isTouchDevice = () => {
    try {
        return matchMedia('(any-pointer: coarse)').matches
    } catch {
        return false
    }
}
