import { watch } from 'vue'
import type { NativeOperationInput } from '../../../history/operations'
import { session } from '../../../history/session'
import { isPeeking, liveState } from '../../../history/stack'
import type { State } from '../../../state'
import type { Entity } from '../../../state/entities'
import { addBpm, removeBpm } from '../../../state/mutations/bpm'
import { replaceNote } from '../../../state/mutations/slides/note'
import type { EditableEntity } from '../../../state/operations/editable'
import { countNativeEntities, editInput } from '../../../state/operations/historyReceipts'
import { isWithinGridBudget } from '../../../state/operations/scaleValues'
import { addTimingEntity, removeTimingEntity } from '../../../state/operations/transformSelection'
import { createTransaction } from '../../../state/transaction'
import { bgmOffsetInput } from '../../headerLabelText'
import {
    collectBpmEntities,
    draftToBpmIntegrals,
    importChartToTimingDraft,
    validateTimingDraft,
} from '../../timing/core/math'
import {
    beatAtPosition,
    readTimingPositions,
    summarizePositions,
    timingRangeError,
    type TimingPositions,
} from '../../timing/core/positions'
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

export type AppliedTiming = { nextState: State; input: NativeOperationInput }

export const buildTimingState = (
    live: State,
    draft: TimingDraft,
    positions: TimingPositions = readTimingPositions(live),
): AppliedTiming | { error: 'beforeStart' | 'pastEnd' | 'tooLarge' } => {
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
    const rangeError = timingRangeError(summarizePositions(positions), draft)
    if (rangeError) return { error: rangeError }

    const bgm = { ...live.bgm, offset: draft.offset }
    const sameMap = keep.size === effective.size && keep.size === draft.anchors.length
    const nextBpms = sameMap ? live.bpms : draftToBpmIntegrals(draft)
    const beats = new Map<EditableEntity, number>()
    for (const position of positions) {
        const beat = beatAtPosition(position, nextBpms, draft.offset)
        if (beat === position.originalBeat) continue
        for (const object of position.objects) beats.set(object, beat)
    }
    if (!isWithinGridBudget(live, beats)) return { error: 'tooLarge' }
    if (sameMap && !beats.size)
        return {
            nextState: { ...live, bgm },
            input: bgmOffsetInput(live.bgm.offset, draft.offset),
        }

    const tx = createTransaction(live)
    for (const entity of existingBpms) if (!keep.has(entity.beat)) removeBpm(tx, entity)
    for (const { beat, bpm, meter } of draft.anchors)
        if (!keep.has(beat)) addBpm(tx, { beat, bpm, meter })

    const replacements = new Map<Entity, Entity>()
    for (const [object, beat] of beats) {
        if (object.type !== 'note') continue
        const [next] = replaceNote(tx, object, { ...object, beat })
        if (!next) throw new Error('Missing replacement note')
        if (object.isAttached) tx.store.setOrigin(next, object)
        replacements.set(object, next)
    }

    // Rebuild affected tracks in playback order. A normal move replaces a
    // time scale at its destination, but Quantize must keep both.
    const movedTypes = new Set([...beats.keys()].map((object) => object.type))
    const events = positions
        .flatMap(({ objects }) => objects.filter((object) => object.type !== 'note'))
        .filter((event) => movedTypes.has(event.type))
    for (const event of events) removeTimingEntity(tx, event)
    const beatOf = (object: EditableEntity) => beats.get(object) ?? object.beat
    events.sort((a, b) => beatOf(a) - beatOf(b))
    for (const event of events) {
        const [next] = addTimingEntity(tx, { ...event, beat: beatOf(event) })
        if (!next) throw new Error('Missing replacement event')
        replacements.set(event, next)
    }
    const nextSelection = live.selectedEntities
        .filter((entity) => entity.type !== 'bpm' || keep.has(entity.beat))
        .map((entity) => replacements.get(entity) ?? entity)
    const nextState = { ...tx.commit(nextSelection), bgm }
    if (sameMap && draft.offset === live.bgm.offset)
        return { nextState, input: editInput('move', countNativeEntities(beats.keys()), 'objects') }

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
