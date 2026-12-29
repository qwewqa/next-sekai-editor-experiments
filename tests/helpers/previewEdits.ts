import type { State } from '../../src/state'
import { createSlideId } from '../../src/state/entities/slides'
import type { NoteEntity } from '../../src/state/entities/slides/note'
import { addNote, removeNote } from '../../src/state/mutations/slides/note'
import { editBpm } from '../../src/state/operations/bpm'
import { editSelectedNote } from '../../src/state/operations/note'
import { createTransaction } from '../../src/state/transaction'

const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// Each test keeps its own seed and history. The order of the edits determines the sequence.
export const createPreviewEdits = (seed: number, states: readonly State[]) => {
    const next = random(seed)
    const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T
    const count = (max: number) => 1 + Math.floor(next() * max)

    // One edited note per slide, so each transaction's entities stay current.
    const notesOf = (state: State, max: number) => {
        const slides = [...state.store.slides.note.values()]
        const chosen: NoteEntity[] = []
        for (let i = 0; i < count(max) && slides.length; i++) {
            const notes = slides.splice(Math.floor(next() * slides.length), 1)[0]!
            chosen.push(pick(notes))
        }
        return chosen
    }
    const edit = (state: State, notes: NoteEntity[], change: (note: NoteEntity) => object) => {
        const transaction = createTransaction(state)
        return transaction.commit(
            notes.flatMap((note) => editSelectedNote(transaction, note, change(note))),
        )
    }
    const spread = (state: State) => {
        const beats = [...state.store.slides.note.values()].flat().map((note) => note.beat)
        return (note: NoteEntity) => ({ beat: pick(beats) ?? note.beat })
    }

    const changes: ((state: State, step: number) => State)[] = [
        (state) => edit(state, notesOf(state, 20), (note) => ({ left: note.left + 1 })),
        // Ties between slides use the map's order.
        (state) => edit(state, notesOf(state, 20), spread(state)),
        (state) => {
            const stage = pick([...state.stages.keys()])
            const group = pick([...state.groups.keys()])
            return edit(state, notesOf(state, 3), () => ({ stageId: stage, groupId: group }))
        },
        (state) => {
            const transaction = createTransaction(state)
            for (const note of notesOf(state, 30))
                for (const each of state.store.slides.note.get(note.slideId) ?? [])
                    removeNote(transaction, each)
            return transaction.commit([])
        },
        (state) => {
            // Duplicates, some on the same beats.
            const transaction = createTransaction(state)
            const shift = pick([0, 0, 1, 7])
            for (const note of notesOf(state, 30)) {
                const slideId = createSlideId()
                for (const each of state.store.slides.note.get(note.slideId) ?? [])
                    addNote(transaction, slideId, { ...each, beat: each.beat + shift })
            }
            return transaction.commit([])
        },
        // Undo, redo and peeks jump to an earlier state.
        () => pick(states),
        (state) => {
            const transaction = createTransaction(state)
            const bpm = [...state.store.grid.bpm.values()].flatMap((cell) => [...cell])[0]!
            return transaction.commit(editBpm(transaction, bpm, { bpm: bpm.bpm + 1 }))
        },
    ]
    return { next, pick, edit, changes }
}
