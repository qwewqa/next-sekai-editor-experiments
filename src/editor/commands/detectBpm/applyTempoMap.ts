import { watch } from 'vue'
import { maxMeter } from '../../../chart/limits'
import type { NativeOperationInput } from '../../../history/operations'
import { session } from '../../../history/session'
import { isPeeking, liveState } from '../../../history/stack'
import type { State } from '../../../state'
import type { BpmEntity } from '../../../state/entities/bpm'
import { addBpm, removeBpm } from '../../../state/mutations/bpm'
import { createTransaction } from '../../../state/transaction'
import type { MappedTempoChart } from '../../../tempoDetect/types'

/** Upper bound accepted for a manually edited section BPM. */
export const MAX_DETECTED_BPM = 10000

export const isValidDetectedBpm = (value: number) =>
    Number.isFinite(value) && value >= 1 && value <= MAX_DETECTED_BPM

export const isValidDetectedMeter = (value: number) =>
    Number.isFinite(value) && value > 0 && value <= maxMeter

export const collectBpmEntities = (state: Pick<State, 'store'>): BpmEntity[] => {
    const entities = new Set<BpmEntity>()
    for (const bucket of state.store.grid.bpm.values()) {
        for (const entity of bucket) entities.add(entity)
    }
    return [...entities]
}

export type DetectBpmEditGuard = {
    isCurrent(): boolean
    dispose(): void
}

/**
 * Guards an async Detect BPM modal against intervening chart edits, BPM or offset edits,
 * session switches and History peeks, while allowing BGM audio decoding or Choose Audio
 * inside the modal without self-invalidating.
 */
export const createDetectBpmEditGuard = (): DetectBpmEditGuard => {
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

export const buildDetectedTempoState = (
    live: State,
    mapped: MappedTempoChart,
): { nextState: State; input: NativeOperationInput } => {
    if (!mapped.bpms.some(({ beat }) => beat === 0))
        throw new Error('Detected tempo map requires an initial BPM at beat 0')
    for (const entry of mapped.bpms) {
        if (!isValidDetectedBpm(entry.bpm)) throw new RangeError('Invalid BPM value')
        if (!isValidDetectedMeter(entry.meter)) throw new RangeError('Invalid meter value')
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
        id: 'nse.bpm.detect',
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
