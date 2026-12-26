import { watch } from 'vue'
import { maxBeat, maxMeter } from '../../../chart/limits'
import type { NativeOperationInput } from '../../../history/operations'
import { session } from '../../../history/session'
import { isPeeking, liveState } from '../../../history/stack'
import type { State } from '../../../state'
import type { BpmEntity } from '../../../state/entities/bpm'
import { addBpm, removeBpm } from '../../../state/mutations/bpm'
import { createTransaction } from '../../../state/transaction'
import type { MappedTempoChart } from '../../../tempoDetect/types'
import { MAX_TIMING_BPM, isValidTimingBpm, isValidTimingMeter } from '../../timing/core/math'

export { MAX_TIMING_BPM, isValidTimingBpm, isValidTimingMeter }

export const collectBpmEntities = (state: Pick<State, 'store'>): BpmEntity[] => {
    const entities = new Set<BpmEntity>()
    for (const bucket of state.store.grid.bpm.values()) {
        for (const entity of bucket) entities.add(entity)
    }
    return [...entities]
}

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
    mapped: MappedTempoChart,
): { nextState: State; input: NativeOperationInput } => {
    if (!Number.isFinite(mapped.offset)) throw new RangeError('Invalid BGM offset')
    if (!mapped.bpms.some(({ beat }) => beat === 0))
        throw new Error('Timing map requires an initial BPM at beat 0')
    const seenBeats = new Set<number>()
    for (const entry of mapped.bpms) {
        if (!Number.isFinite(entry.beat) || entry.beat < 0 || entry.beat > maxBeat)
            throw new RangeError(`Invalid BPM beat (must be within [0, ${maxBeat}])`)
        if (seenBeats.has(entry.beat)) throw new RangeError(`Duplicate BPM beat: ${entry.beat}`)
        seenBeats.add(entry.beat)
        if (!isValidTimingBpm(entry.bpm)) throw new RangeError('Invalid BPM value')
        if (!isValidTimingMeter(entry.meter))
            throw new RangeError(`Invalid meter value (max ${maxMeter})`)
    }

    const existingBpms = collectBpmEntities(live)
    const tx = createTransaction(live)
    for (const entity of existingBpms) removeBpm(tx, entity)
    for (const entry of mapped.bpms) {
        addBpm(tx, {
            beat: entry.beat,
            bpm: entry.bpm,
            meter: entry.meter,
        })
    }

    const nextSelection = live.selectedEntities.filter((entity) => entity.type !== 'bpm')
    const committed = tx.commit(nextSelection)
    const nextState: State = {
        ...committed,
        bgm: {
            ...committed.bgm,
            offset: mapped.offset,
        },
    }

    const input: NativeOperationInput = {
        id: 'nse.bpm.timing',
        data: {
            sections: mapped.bpms.length,
            replaced: Math.max(1, existingBpms.length),
            ...(mapped.offset === live.bgm.offset
                ? {}
                : { offset: { before: live.bgm.offset, after: mapped.offset } }),
        },
    }

    return { nextState, input }
}
