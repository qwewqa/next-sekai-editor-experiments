import type { LevelDataEntity } from '@sonolus/core'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    buildFolderTree,
    entriesInTreeOrder,
    flattenFolderTree,
    folderPathParts,
    insertFolderInTree,
    moveEntriesInTree,
    moveEntryInTree,
    moveFolderInTree,
    normalizeFolders,
    stepEntryInTree,
    stepFolderInTree,
    templateParts,
    ungroupInTree,
    type FolderId,
    type FolderObject,
    type FolderTreeItem,
} from '../../src/chart/folders'
import { parseLevelDataChart } from '../../src/chart/parse/levelData'
import { serializeToLevelDataEntities } from '../../src/levelData/entities/serialize'
import { createState } from '../../src/state'
import { entity, ref } from './levelDataSynthetic'

type Entry = { name: string; folderId?: FolderId }

const A = 1 as FolderId
const B = 2 as FolderId

const entries = (...items: [string, FolderId?][]) =>
    new Map<string, Entry>(
        items.map(([name, folderId]) => [
            name,
            folderId === undefined ? { name } : { name, folderId },
        ]),
    )

const folders = (...items: [FolderId, string, number?][]) =>
    new Map<FolderId, FolderObject>(
        items.map(([id, name, index]) => [id, { name, index: index ?? 0 }]),
    )

/** A compact picture of a tree: `x` for entries, `[A: x y]` for folders. */
const show = (tree: readonly FolderTreeItem<string>[] | undefined) =>
    tree
        ?.map((item) =>
            item.type === 'entry' ? item.id : `[${String(item.id)}: ${item.members.join(' ')}]`,
        )
        .join(' ')

test('a folder sits at its first member and gathers the rest', () => {
    const tree = buildFolderTree(entries(['a'], ['b', A], ['c'], ['d', A]), folders([A, 'F']))
    assert.equal(show(tree), 'a [1: b d] c')
})

test('empty folders sit at their index, in folder order on ties', () => {
    const tree = buildFolderTree(entries(['a'], ['b'], ['c']), folders([A, 'F', 1], [B, 'G', 1]))
    assert.equal(show(tree), 'a [1: ] [2: ] b c')
    assert.equal(show(buildFolderTree(entries(['a']), folders([A, 'F', Infinity]))), 'a [1: ]')
})

test('links to missing folders count as none', () => {
    const tree = buildFolderTree(entries(['a', B], ['b']), folders([A, 'F', 9]))
    assert.equal(show(tree), 'a b [1: ]')
})

test('flattening keeps members contiguous and records indices', () => {
    const source = entries(['a'], ['b', A], ['c'], ['d', A])
    const { entries: flat, folders: flatFolders } = normalizeFolders(source, folders([A, 'F']))
    assert.deepEqual([...flat.keys()], ['a', 'b', 'd', 'c'])
    assert.equal(flat.get('d')?.folderId, A)
    assert.equal(flat.get('c')?.folderId, undefined)
    assert.equal(flatFolders.get(A)?.index, 1)
    // Unchanged values keep their identity.
    assert.equal(flat.get('a'), source.get('a'))
})

test('moving an entry into, within and out of a folder', () => {
    const tree = buildFolderTree(entries(['a'], ['b', A], ['c', A], ['d']), folders([A, 'F']))
    assert.equal(show(moveEntryInTree(tree, 'a', { folder: A })), '[1: b c a] d')
    assert.equal(show(moveEntryInTree(tree, 'a', { folder: A, before: 'c' })), '[1: b a c] d')
    assert.equal(show(moveEntryInTree(tree, 'c', {})), 'a [1: b] d c')
    assert.equal(
        show(moveEntryInTree(tree, 'c', { before: { type: 'folder', id: A } })),
        'a c [1: b] d',
    )
    assert.equal(moveEntryInTree(tree, 'b', { folder: A, before: 'c' }), undefined)
    assert.equal(moveEntryInTree(tree, 'a', { folder: B }), undefined)
})

test('moving a folder carries its members', () => {
    const tree = buildFolderTree(entries(['a'], ['b', A], ['c', A], ['d']), folders([A, 'F']))
    assert.equal(show(moveFolderInTree(tree, A)), 'a d [1: b c]')
    assert.equal(show(moveFolderInTree(tree, A, { type: 'entry', id: 'a' })), '[1: b c] a d')
    assert.equal(moveFolderInTree(tree, A, { type: 'entry', id: 'd' }), undefined)
})

test('stepping crosses folder edges one step at a time', () => {
    const tree = buildFolderTree(entries(['a'], ['b', A], ['c', A], ['d']), folders([A, 'F']))
    // A loose entry steps into an expanded folder at the near end.
    assert.equal(show(stepEntryInTree(tree, 'a', 1)), '[1: a b c] d')
    assert.equal(show(stepEntryInTree(tree, 'd', -1)), 'a [1: b c d]')
    // Members swap inside, and leave at either edge.
    assert.equal(show(stepEntryInTree(tree, 'b', 1)), 'a [1: c b] d')
    assert.equal(show(stepEntryInTree(tree, 'b', -1)), 'a b [1: c] d')
    assert.equal(show(stepEntryInTree(tree, 'c', 1)), 'a [1: b] c d')
    // Collapsed folders are stepped over whole.
    assert.equal(show(stepEntryInTree(tree, 'a', 1, () => false)), '[1: b c] a d')
    // The ends.
    assert.equal(stepEntryInTree(tree, 'a', -1), undefined)
    assert.equal(stepEntryInTree(tree, 'd', 1), undefined)
})

test('folders step past their top-level neighbors', () => {
    const tree = buildFolderTree(entries(['a'], ['b', A], ['c']), folders([A, 'F']))
    assert.equal(show(stepFolderInTree(tree, A, -1)), '[1: b] a c')
    assert.equal(show(stepFolderInTree(tree, A, 1)), 'a c [1: b]')
    assert.equal(stepFolderInTree(stepFolderInTree(tree, A, 1)!, A, 1), undefined)
})

test('ungrouping leaves members in place; new folders insert empty', () => {
    const tree = buildFolderTree(entries(['a'], ['b', A], ['c', A], ['d']), folders([A, 'F']))
    assert.equal(show(ungroupInTree(tree, A)), 'a b c d')
    assert.equal(
        show(insertFolderInTree(tree, B, { type: 'entry', id: 'd' })),
        'a [1: b c] [2: ] d',
    )
    const flat = flattenFolderTree(
        insertFolderInTree(tree, B, { type: 'entry', id: 'd' }),
        entries(['a'], ['b', A], ['c', A], ['d']),
        folders([A, 'F'], [B, 'G']),
    )
    assert.equal(flat.folders.get(B)?.index, 3)
    assert.deepEqual([...flat.folders.keys()], [A, B])
})

test('a target name leads with its folder as parts, wrapped by its template', () => {
    const entries = new Map<number, Entry>([
        [1, { name: 'Lead', folderId: A }],
        [2, { name: 'Bridge' }],
    ])
    const folders = new Map<FolderId, FolderObject>([[A, { name: 'Verse', index: 0 }]])

    assert.deepEqual(
        templateParts('{0} Group', [folderPathParts(entries, folders, 1, '{0} › {1}')]),
        [
            { text: 'Verse', role: 'folder' },
            { text: ' › ' },
            { text: 'Lead', role: 'name' },
            { text: ' Group' },
        ],
    )
    // Loose entries show just their name; a leading template keeps its text first.
    assert.deepEqual(
        templateParts('groupe {0}', [folderPathParts(entries, folders, 2, '{0} › {1}')]),
        [{ text: 'groupe ' }, { text: 'Bridge', role: 'name' }],
    )
    assert.deepEqual(folderPathParts(entries, folders, 3, '{0} › {1}'), [])
})

test('several entries move into a folder in tree order, as one change', () => {
    const tree = buildFolderTree(
        entries(['a'], ['b', A], ['c'], ['d', B], ['e', B]),
        folders([A, 'F'], [B, 'G']),
    )
    assert.deepEqual(entriesInTreeOrder(tree), ['a', 'b', 'c', 'd', 'e'])
    assert.equal(show(moveEntriesInTree(tree, new Set(['e', 'a', 'd']), A)), '[1: b a d e] c [2: ]')
    assert.equal(show(moveEntriesInTree(tree, new Set(['b']), A)), undefined)
    assert.equal(show(moveEntriesInTree(tree, new Set(['a']), 9 as FolderId)), undefined)
})

test('several entries leave their folders to just below each', () => {
    const tree = buildFolderTree(
        entries(['a'], ['b', A], ['c', A], ['d'], ['e', B]),
        folders([A, 'F'], [B, 'G']),
    )
    assert.equal(
        show(moveEntriesInTree(tree, new Set(['a', 'b', 'e']), undefined)),
        'a [1: c] b d [2: ] e',
    )
    assert.equal(show(moveEntriesInTree(tree, new Set(['a', 'd']), undefined)), undefined)
})

test('entries already in the folder keep their places; only newcomers join at its end', () => {
    const tree = buildFolderTree(
        entries(['a'], ['b', A], ['c', A], ['d', A], ['e']),
        folders([A, 'F']),
    )
    assert.equal(show(moveEntriesInTree(tree, new Set(['b']), A)), undefined)
    assert.equal(show(moveEntriesInTree(tree, new Set(['b', 'd']), A)), undefined)
    assert.equal(show(moveEntriesInTree(tree, new Set(['b', 'd', 'e', 'a']), A)), '[1: b c d a e]')
})

const group = (name: string, title: string, folder?: string) =>
    entity(
        '#TIMESCALE_GROUP',
        { editorName: ref(title), ...(folder === undefined ? {} : { editorFolder: ref(folder) }) },
        name,
    )

const folder = (name: string, title: string, index?: number, parent?: string) =>
    entity(
        'EditorGroupFolder',
        {
            editorName: ref(title),
            ...(index === undefined ? {} : { editorIndex: index }),
            ...(parent === undefined ? {} : { editorFolder: ref(parent) }),
        },
        name,
    )

const groupTree = (chart: ReturnType<typeof parseLevelDataChart>) =>
    buildFolderTree(chart.groups, chart.groupFolders ?? new Map())
        .map((item) => {
            if (item.type === 'entry') return chart.groups.get(item.id)?.name
            const members = item.members.map((id) => chart.groups.get(id)?.name)
            return `[${chart.groupFolders?.get(item.id)?.name}: ${members.join(' ')}]`
        })
        .join(' ')

const roundTrip = (members: LevelDataEntity[], includeFolders = true) => {
    const chart = parseLevelDataChart([
        entity('Initialization', { initialLife: 1000 }),
        entity('#BPM_CHANGE', { '#BEAT': 0, '#BPM': 60 }),
        group('g0', 'Default'),
        ...members,
    ])
    const state = createState(chart, 0)
    const output: LevelDataEntity[] = serializeToLevelDataEntities(
        state.initialLife,
        state.isDynamicStages,
        state.store,
        state.groups,
        state.stages,
        includeFolders ? { groups: state.groupFolders, stages: state.stageFolders } : undefined,
    )
    return { chart, output, reopened: parseLevelDataChart(output) }
}

test('folders, members and empty folders round-trip', () => {
    const { chart, output, reopened } = roundTrip([
        group('g1', 'Lead', 'f0'),
        group('g2', 'Bass'),
        group('g3', 'Echo', 'f0'),
        folder('f0', 'Verse', 1),
        folder('f1', 'Empty', 3),
    ])
    // Members gather at the folder's first member.
    assert.equal(groupTree(chart), 'Default [Verse: Lead Echo] Bass [Empty: ]')
    assert.equal(groupTree(reopened), groupTree(chart))
    const written = output.filter((item) => item.archetype === 'EditorGroupFolder')
    assert.deepEqual(
        written.map((item) => item.data),
        [
            [
                { name: 'editorName', ref: 'Verse' },
                { name: 'editorIndex', value: 1 },
            ],
            [
                { name: 'editorName', ref: 'Empty' },
                { name: 'editorIndex', value: 4 },
            ],
        ],
    )
    const refs = output
        .filter((item) => item.archetype === '#TIMESCALE_GROUP')
        .map((item) => item.data.find((data) => data.name === 'editorFolder'))
    assert.deepEqual(refs, [
        undefined,
        { name: 'editorFolder', ref: written[0]?.name },
        { name: 'editorFolder', ref: written[0]?.name },
        undefined,
    ])
})

test('blank group and folder names load as default names', () => {
    const { chart } = roundTrip([group('g1', '', 'f0'), group('g2', '  '), folder('f0', ' ')])
    assert.equal(groupTree(chart), 'Default [f0: #1] #2')
})

test('levels without folders and clipboard data carry no folder data', () => {
    const plain = roundTrip([group('g1', 'Lead')])
    const clipboard = roundTrip([group('g1', 'Lead', 'f0'), folder('f0', 'Verse')], false)
    for (const { output } of [plain, clipboard])
        for (const item of output) {
            assert.ok(!item.archetype.startsWith('Editor'))
            assert.ok(!item.data.some((data) => data.name === 'editorFolder'))
        }
})

test('nested folders from a later version flatten into their top-level ancestor', () => {
    const { chart } = roundTrip([
        group('g1', 'Lead', 'inner'),
        group('g2', 'Bass', 'outer'),
        group('g3', 'Deep', 'deepest'),
        folder('outer', 'Song', 1),
        folder('inner', 'Verse', 1, 'outer'),
        folder('deepest', 'Bar', 1, 'inner'),
        // A cycle neither hangs nor loses its members.
        folder('x', 'X', 9, 'y'),
        folder('y', 'Y', 9, 'x'),
        group('g4', 'Loop', 'x'),
    ])
    assert.equal(groupTree(chart), 'Default [Song: Lead Bass Deep] [X: Loop]')
})

test('stage folders exist only with dynamic stages', () => {
    const stageFolder = entity('EditorStageFolder', { editorName: ref('Stages') }, 's')
    const off = roundTrip([stageFolder])
    assert.equal(off.chart.stageFolders?.size ?? 0, 0)
    const stage = entity(
        'Stage',
        { editorName: ref('Main'), fromStart: 1, untilEnd: 1, editorFolder: ref('s') },
        'st',
    )
    const { chart, output, reopened } = roundTrip([stage, stageFolder])
    assert.equal(chart.stageFolders?.size, 1)
    assert.equal(reopened.stageFolders?.size, 1)
    assert.equal(output.filter((item) => item.archetype === 'EditorStageFolder').length, 1)
    const written = output.find((item) => item.archetype === 'Stage')
    assert.ok(written?.data.some((data) => data.name === 'editorFolder'))
})
