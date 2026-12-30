import type { State } from '..'
import type { NativeCounts } from '../../history/operations'
import type { Entity } from '../entities'
import { addBpm, removeBpm } from '../mutations/bpm'
import { addCameraEventJoint, removeCameraEventJoint } from '../mutations/events/camera'
import { addStageMaskEventJoint, removeStageMaskEventJoint } from '../mutations/events/stage/mask'
import {
    addStagePivotEventJoint,
    removeStagePivotEventJoint,
} from '../mutations/events/stage/pivot'
import {
    addStageStyleEventJoint,
    removeStageStyleEventJoint,
} from '../mutations/events/stage/style'
import {
    addStageTransformEventJoint,
    removeStageTransformEventJoint,
} from '../mutations/events/stage/transform'
import { addTimeScale, removeTimeScale } from '../mutations/timeScale'
import { getInStoreGrid } from '../store/grid'
import { createTransaction, type Transaction } from '../transaction'
import { editSelectedBpm } from './bpm'
import type { EditableEntity, EditableProperties } from './editable'
import { editSelectedCameraEvent } from './events/camera'
import { editSelectedStageMaskEvent } from './events/stage/mask'
import { editSelectedStagePivotEvent } from './events/stage/pivot'
import { editSelectedStageStyleEvent } from './events/stage/style'
import { editSelectedStageTransformEvent } from './events/stage/transform'
import { changedNativeCounts } from './historyReceipts'
import { editSelectedNote } from './note'
import { editSelectedTimeScale } from './timeScale'

type TimingEntity = Exclude<EditableEntity, { type: 'note' }>

export const removeTimingEntity = (transaction: Transaction, entity: TimingEntity) => {
    switch (entity.type) {
        case 'bpm':
            removeBpm(transaction, entity)
            return
        case 'timeScale':
            removeTimeScale(transaction, entity)
            return
        case 'cameraEventJoint':
            removeCameraEventJoint(transaction, entity)
            return
        case 'stageMaskEventJoint':
            removeStageMaskEventJoint(transaction, entity)
            return
        case 'stagePivotEventJoint':
            removeStagePivotEventJoint(transaction, entity)
            return
        case 'stageStyleEventJoint':
            removeStageStyleEventJoint(transaction, entity)
            return
        case 'stageTransformEventJoint':
            removeStageTransformEventJoint(transaction, entity)
            return
    }
}
// Edits in place, so same-beat objects keep their order.
export const edit = (
    transaction: Transaction,
    entity: TimingEntity,
    object: EditableProperties,
) => {
    switch (entity.type) {
        case 'bpm':
            return editSelectedBpm(transaction, entity, object)
        case 'timeScale':
            return editSelectedTimeScale(transaction, entity, object)
        case 'cameraEventJoint':
            return editSelectedCameraEvent(transaction, entity, object)
        case 'stageMaskEventJoint':
            return editSelectedStageMaskEvent(transaction, entity, object)
        case 'stagePivotEventJoint':
            return editSelectedStagePivotEvent(transaction, entity, object)
        case 'stageStyleEventJoint':
            return editSelectedStageStyleEvent(transaction, entity, object)
        case 'stageTransformEventJoint':
            return editSelectedStageTransformEvent(transaction, entity, object)
    }
}
export const addTimingEntity = (transaction: Transaction, entity: TimingEntity) => {
    switch (entity.type) {
        case 'bpm':
            return addBpm(transaction, entity)
        case 'timeScale':
            return addTimeScale(transaction, entity)
        case 'cameraEventJoint':
            return addCameraEventJoint(transaction, entity)
        case 'stageMaskEventJoint':
            return addStageMaskEventJoint(transaction, entity)
        case 'stagePivotEventJoint':
            return addStagePivotEventJoint(transaction, entity)
        case 'stageStyleEventJoint':
            return addStageStyleEventJoint(transaction, entity)
        case 'stageTransformEventJoint':
            return addStageTransformEventJoint(transaction, entity)
    }
}

/** Same-beat objects of a kind, or notes of a slide, together where the first appears, in stored order or its mirror. */
export const inStoredOrder = <T>(
    source: State,
    items: T[],
    entityOf: (item: T) => Entity,
    mirrored = false,
) => {
    const keys = items.map((item) => {
        const entity = entityOf(item)
        return entity.type === 'note'
            ? `note:${entity.slideId}:${entity.beat}`
            : `${entity.type}:${entity.beat}`
    })
    const first = new Map<string, number>()
    for (const [index, key] of keys.entries()) if (!first.has(key)) first.set(key, index)
    const rank = (entity: Entity) =>
        ((entity.type === 'note'
            ? source.store.slides.note.get(entity.slideId)?.indexOf(entity)
            : getInStoreGrid(source.store.grid, entity.type, entity.beat)?.indexOf(entity)) ?? 0) *
        (mirrored ? -1 : 1)
    return items
        .map((item, index) => ({ item, index, at: first.get(keys[index] ?? '') ?? index }))
        .sort(
            (a, b) =>
                a.at - b.at || rank(entityOf(a.item)) - rank(entityOf(b.item)) || a.index - b.index,
        )
        .map(({ item }) => item)
}

/**
 * The order moved objects are added in: objects that meet on one beat land in source-beat order,
 * then stored order, or both reversed when mirrored, and a same-beat pair stays a pair. Notes keep
 * their places.
 */
export const inLandingOrder = <T>(
    source: State,
    items: T[],
    entityOf: (item: T) => Entity,
    mirrored = false,
) => {
    const rank = (entity: Entity) =>
        getInStoreGrid(source.store.grid, entity.type, entity.beat)?.indexOf(entity) ?? 0
    const timing = items
        .filter((item) => entityOf(item).type !== 'note')
        .sort((a, b) => {
            const [x, y] = [entityOf(a), entityOf(b)]
            return (x.beat - y.beat || rank(x) - rank(y)) * (mirrored ? -1 : 1)
        })
    let next = 0
    const sorted = items.map((item) =>
        entityOf(item).type === 'note' ? item : (timing[next++] ?? item),
    )
    return inStoredOrder(source, sorted, entityOf, mirrored)
}

export type SelectionTransformResult = {
    state: State
    counts: NativeCounts
    /** Objects at a destination that the transform removed without moving them. */
    displaced: readonly Entity[]
    /** The initial BPM was added back at beat 0. */
    retainedInitialBpm: boolean
    replacements: ReadonlyMap<Entity, Entity>
    applications: ReadonlyMap<Entity, Entity>
}

export const transformSelectionWithReceipt = (
    source: State,
    selected: Entity[],
    changes: Map<EditableEntity, EditableProperties>,
): SelectionTransformResult => {
    const changed = [...changes].filter(([entity, object]) =>
        Object.entries(object).some(
            ([key, value]) => value !== (entity as unknown as Record<string, unknown>)[key],
        ),
    )
    if (!changed.length)
        return {
            state: source,
            counts: {},
            displaced: [],
            retainedInitialBpm: false,
            replacements: new Map(selected.map((entity) => [entity, entity])),
            applications: new Map<Entity, Entity>(),
        }
    const stays = (entity: EditableEntity, object: EditableProperties) =>
        (object.beat ?? entity.beat) === entity.beat
    const transaction = createTransaction(source)
    const initialBpm = getInStoreGrid(source.store.grid, 'bpm', 0)?.find(
        (entity) => entity.beat === 0,
    )
    const replacements = new Map<Entity, Entity[]>()
    for (const [entity, object] of changed) {
        if (entity.type !== 'note' && !stays(entity, object))
            removeTimingEntity(transaction, entity)
    }
    const ordered = inLandingOrder(source, changed, ([entity]) => entity)
    // The operands, and what this transform puts in their place, are never replaced.
    const kept = new Set<Entity>(changes.keys())
    const displaced = new Set<Entity>()
    for (const [entity, object] of ordered) {
        if (entity.type === 'note') {
            const replaced = editSelectedNote(transaction, entity, object)
            // A tick this edit takes past its slide's end keeps its gameplay place, as detaching does.
            if (entity.isAttached && object.beat !== undefined && replaced[0])
                transaction.store.setOrigin(replaced[0], entity, {
                    left: object.left !== undefined,
                    size: object.size !== undefined,
                    elevation: object.elevation !== undefined,
                })
            replacements.set(entity, replaced)
            continue
        }
        if (stays(entity, object)) {
            const edited = edit(transaction, entity, object)
            for (const other of edited) kept.add(other)
            replacements.set(entity, edited)
            continue
        }
        // A BPM change replaces the BPM changes at its destination, and a time scale its group's
        // there; an event joins the events already there.
        if (object.beat !== undefined && (entity.type === 'bpm' || entity.type === 'timeScale')) {
            for (const other of getInStoreGrid(transaction.store.grid, entity.type, object.beat) ??
                []) {
                if (
                    other.beat === object.beat &&
                    !kept.has(other) &&
                    (!('groupId' in entity) ||
                        ('groupId' in other && other.groupId === entity.groupId))
                ) {
                    displaced.add(other)
                    removeTimingEntity(transaction, other)
                }
            }
        }
        const added = addTimingEntity(transaction, { ...entity, ...object })
        for (const other of added) kept.add(other)
        replacements.set(entity, added)
    }
    const retainedInitialBpm =
        !!initialBpm &&
        !getInStoreGrid(transaction.store.grid, 'bpm', 0)?.some((entity) => entity.beat === 0)
    if (retainedInitialBpm) addBpm(transaction, initialBpm)
    const selection = [...new Set(selected)].flatMap(
        (entity) => replacements.get(entity) ?? [entity],
    )
    const result = transaction.commit(selection)
    const effective = new Map(
        selection.map((entity, index) => [entity, result.selectedEntities[index]]),
    )
    const applied = new Map<Entity, Entity>()
    const live = new Map<Entity, Entity>()
    for (const entity of new Set(selected)) {
        const raw = replacements.get(entity)?.[0] ?? entity
        const after = effective.get(raw)
        if (!after) continue
        if (replacements.has(entity)) applied.set(entity, after)
        if (getInStoreGrid(result.store.grid, after.type, after.beat)?.includes(after))
            live.set(entity, after)
    }
    result.selectedEntities = result.selectedEntities.filter((entity) =>
        getInStoreGrid(result.store.grid, entity.type, entity.beat)?.includes(entity),
    )
    return {
        state: result,
        counts: changedNativeCounts([...applied].map(([before, after]) => ({ before, after }))),
        displaced: [...displaced],
        retainedInitialBpm,
        replacements: live,
        applications: applied,
    }
}

export const transformSelection = (
    source: State,
    selected: Entity[],
    changes: Map<EditableEntity, EditableProperties>,
): State => transformSelectionWithReceipt(source, selected, changes).state
