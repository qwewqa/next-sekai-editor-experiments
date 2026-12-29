import { watch } from 'vue'
import type { NativeOperationInput } from '../../../history/operations'
import { session } from '../../../history/session'
import { isPeeking, liveState } from '../../../history/stack'
import type { State } from '../../../state'
import { addBpm, removeBpm } from '../../../state/mutations/bpm'
import { createTransaction } from '../../../state/transaction'
import { bgmOffsetInput } from '../../headerLabelText'
import {
    collectBpmEntities,
    importChartToTimingDraft,
    validateTimingDraft,
} from '../../timing/core/math'
import type { TimingDraft } from '../../timing/types'

export type TimingEditGuard = {
    isCurrent(): boolean
    dispose(): void
}

/**
 * Guards an async Timing Editor session against intervening chart edits, BPM or offset edits,
 * session switches and History peeks, while allowing BGM audio decoding or Choose Audio
 * inside the dialog without self-invalidating.
 */
export const createTimingEditGuard = (): TimingEditGuard => {
    let current = !isPeeking.value
    const invalidate = () => {
        current = false
    }
    const stop = watch(
        [
            () => liveState.value.store,
            () => liveState.value.bpms,
            () => liveState.value.bgm.offset,
            () => session.value.sessionId,
            isPeeking,
        ],
        invalidate,
        { flush: 'sync' },
    )
    return {
        isCurrent: () => current && !isPeeking.value,
        dispose: stop,
    }
}

export const buildTimingState = (
    live: State,
    draft: TimingDraft,
): { nextState: State; input: NativeOperationInput } => {
    const existingBpms = collectBpmEntities(live)
    const original = importChartToTimingDraft(live, existingBpms)
    const error = validateTimingDraft(draft, original)
    if (error) throw new RangeError(`Invalid timing draft: ${error}`)

    // Only the last change at each beat appears in the dialog. Keep the whole
    // stack in its original order at every beat the author left alone.
    const effective = new Map(existingBpms.map((entity) => [entity.beat, entity]))
    const keep = new Set<number>()
    for (const { beat, bpm, meter } of draft.anchors) {
        const current = effective.get(beat)
        if (current?.bpm === bpm && current.meter === meter) keep.add(beat)
    }
    const bgm = { ...live.bgm, offset: draft.offset }
    if (keep.size === effective.size && keep.size === draft.anchors.length)
        return {
            nextState: { ...live, bgm },
            input: bgmOffsetInput(live.bgm.offset, draft.offset),
        }

    const tx = createTransaction(live)
    for (const entity of existingBpms) if (!keep.has(entity.beat)) removeBpm(tx, entity)
    for (const { beat, bpm, meter } of draft.anchors)
        if (!keep.has(beat)) addBpm(tx, { beat, bpm, meter })

    const nextSelection = live.selectedEntities.filter(
        (entity) => entity.type !== 'bpm' || keep.has(entity.beat),
    )
    const nextState = { ...tx.commit(nextSelection), bgm }

    const input: NativeOperationInput = {
        id: 'nse.bpm.timing',
        data: {
            sections: nextState.bpms.length,
            replaced: Math.max(1, existingBpms.length),
            ...(draft.offset === live.bgm.offset
                ? {}
                : { offset: { before: live.bgm.offset, after: draft.offset } }),
        },
    }

    return { nextState, input }
}
