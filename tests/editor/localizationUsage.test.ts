import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

type Localization = { [key: string]: string | Localization }
const source = new URL('../../src/', import.meta.url)
const flatten = (localization: Localization, prefix = ''): Record<string, string> =>
    Object.fromEntries(
        Object.entries(localization).flatMap(([key, value]) => {
            const path = prefix ? `${prefix}.${key}` : key
            return typeof value === 'string'
                ? [[path, value]]
                : Object.entries(flatten(value, path))
        }),
    )
const read = (locale: string) =>
    flatten(
        JSON.parse(
            readFileSync(new URL(`i18n/${locale}/index.json`, source), 'utf8'),
        ) as Localization,
    )
const english = read('en')
const locales = readdirSync(new URL('i18n/', source), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

const sources = (() => {
    const files: string[] = []
    const strings = new URL('i18n/', source).href
    const walk = (directory: URL) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory)
            if (entry.isDirectory()) {
                if (child.href !== strings) walk(child)
            } else if (/\.(ts|vue)$/.test(entry.name)) {
                files.push(readFileSync(child, 'utf8'))
            }
        }
    }
    walk(source)
    return files
})()

const BEFORE = String.raw`(?<![A-Za-z0-9_$])`
const AFTER = String.raw`(?![A-Za-z0-9_$])`
/** A local name starts here: not a word character, and not a property of something else. */
const LOCAL = String.raw`(?<![A-Za-z0-9_$.])`

/**
 * Single-pass static index over all source files recording every i18n path read directly or
 * through a local alias / destructured binding, plus every bare identifier for 1-segment keys.
 */
const { wordTokens, referencedPaths } = (() => {
    const tokens = new Set<string>()
    const paths = new Set<string>()
    const recordChain = (prefix: readonly string[], chain: string) => {
        const parts = chain.split(/\??\./).filter(Boolean)
        let current = prefix.join('.')
        for (const part of parts) {
            current = current ? `${current}.${part}` : part
            paths.add(current)
        }
    }
    const rootExpr = String.raw`[\w$.?]*(?:${BEFORE}i18n(?:\.value)?|${BEFORE}strings|${BEFORE}t)`
    const chainPart = String.raw`(?:\??\.[A-Za-z0-9_$]+)`
    const directRe = new RegExp(
        String.raw`${BEFORE}(?:i18n(?:\.value)?|t|strings|en)(${chainPart}+)${AFTER}`,
        'g',
    )
    const aliasRe = new RegExp(
        String.raw`(?:const|let|var)\s+(\w+)\s*=\s*(?:computed\(\s*)?(?:\(\)\s*=>\s*)?${rootExpr}(${chainPart}*)${AFTER}(?!\??\.[\w$])`,
        'g',
    )
    const rootTakeRe = new RegExp(
        String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*${rootExpr}(${chainPart}*)${AFTER}(?!\??\.[\w$])`,
        'g',
    )
    const localTakeRe = new RegExp(
        String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*${LOCAL}(\w+)(?:\(\)|\.value)?${AFTER}`,
        'g',
    )
    const identRe = /[A-Za-z0-9_$]+/g
    const baseHolders = new Set(['i18n', 't', 'strings', 'en'])

    const parseDestructure = (list: string): [string, string][] => {
        const out: [string, string][] = []
        for (const item of list.split(',')) {
            const [from, to] = item.split(':').map((part) => part.trim())
            if (from && /^\w+$/.test(from)) out.push([from, to && /^\w+$/.test(to) ? to : from])
        }
        return out
    }

    for (const text of sources) {
        for (const [token] of text.matchAll(identRe)) tokens.add(token)
        for (const [, chain] of text.matchAll(directRe)) recordChain([], chain!)

        const bindings: [string, string[]][] = []
        const seenBinding = new Set<string>()
        const addBinding = (name: string, prefix: string[]) => {
            const id = `${name}:${prefix.join('.')}`
            if (seenBinding.has(id)) return
            seenBinding.add(id)
            bindings.push([name, prefix])
        }

        for (const [, name, chain] of text.matchAll(aliasRe)) {
            addBinding(name!, chain ? chain.split(/\??\./).filter(Boolean) : [])
        }
        for (const [, list, chain] of text.matchAll(rootTakeRe)) {
            const prefix = chain ? chain.split(/\??\./).filter(Boolean) : []
            for (const [from, to] of parseDestructure(list!)) {
                const next = [...prefix, from]
                paths.add(next.join('.'))
                addBinding(to, next)
            }
        }

        if (bindings.length > 0) {
            const localTakes = new Map<string, [string, string][]>()
            for (const [, list, sourceName] of text.matchAll(localTakeRe)) {
                const parsed = parseDestructure(list!)
                if (!parsed.length) continue
                const existing = localTakes.get(sourceName!)
                if (existing) existing.push(...parsed)
                else localTakes.set(sourceName!, parsed)
            }
            for (let i = 0; i < bindings.length; i++) {
                const [name, prefix] = bindings[i]!
                const taken = localTakes.get(name)
                if (!taken) continue
                for (const [from, to] of taken) {
                    const next = [...prefix, from]
                    paths.add(next.join('.'))
                    addBinding(to, next)
                }
            }
            for (const [name, prefix] of bindings) {
                if (prefix.length === 0 && baseHolders.has(name)) continue
                const useRe = new RegExp(
                    String.raw`${LOCAL}${name}(?:\(\)|\.value)?(${chainPart}+)${AFTER}`,
                    'g',
                )
                for (const [, chain] of text.matchAll(useRe)) recordChain(prefix, chain!)
            }
        }
    }
    return { wordTokens: tokens, referencedPaths: paths }
})()

/**
 * Whether some source file reads the key, by resolving its access path by name. The path is read
 * whole (`i18n.value.history.details.leaf`, or `details.leaf` after `const details =
 * i18n.value.history.details`), so the last two names matching some other section's does not count
 * (`tools.note.switched` does not read `commands.note.switched`). A section (or the root, `i18n.value`)
 * may be bound to a name (`const d = t.history.details`, `const text = () => i18n.value.load`,
 * `const strings = computed(() => i18n.value.settings.localData)`), and a name may be taken out
 * of a bound name by destructuring (`const { recovery } = strings.value`, `const { file: strings }
 * = i18n.value`); the rest of the path is then read through that name. A leaf that merely appears
 * in a file that mentions the section does not count. It is a static, name-based scan, not a
 * proof: the dynamic patterns below are listed by hand.
 */
const referenced = (key: string) =>
    key.includes('.') ? referencedPaths.has(key) : wordTokens.has(key)

const listLines =
    "the description's lines, read as choices[value] for each option in fieldDescription.ts"

/**
 * Sections whose keys are chosen at run time by a typed value (a reason, a kind, a key name), so
 * no source names them. The types make each one required where it is read; a key added under one
 * of these without a reader is only caught by review. Each entry is reviewed, and a prefix that no
 * longer matches a key must be dropped.
 */
const dynamic: Record<string, string> = {
    'commands.open.refusals.': 'ImportRefusal reason names',
    'commands.previewAssets.noun.': 'Record<AssetType>',
    'commands.previewAssets.import.': 'Record<ImportErrorCode>',
    'commands.previewAssets.serverImport.': 'Record<ImportErrorCode> for a server item',
    'commands.previewAssets.part.': 'the part named by the refused entry',
    'commands.previewAssets.server.': 'the server error kinds',
    'agreement.updated.': 'the changed page, read as updated[change] in AgreementDialog.vue',
    'settings.editor.theme.': "the setting's options",
    'settings.preview.position.': "the setting's options",
    'settings.preview.transport.': "the setting's options",
    'settings.preview.controls.': "the setting's options",
    'settings.panels.groupsStagesSideBySide.': "the setting's options",
    'settings.localData.filePicker.': "the setting's options",
    'settings.descriptions.beatDisplay.': listLines,
    'exportVideo.formatDescription.choices.': listLines,
    'exportVideo.qualities.': 'the Quality choices, aliased in ExportVideoSettings.vue',
    'exportVideo.errors.': 'VideoFailure reasons, read through text() in failure.ts',
    'settings.descriptions.elevationEditorSideBySide.': listLines,
    'settings.descriptions.groupsStagesSideBySide.': listLines,
    'settings.descriptions.filePicker.': listLines,
    'settings.descriptions.playStartPosition.': listLines,
    'settings.descriptions.previewTransportPosition.': listLines,
    'settings.descriptions.previewControls.': listLines,
    'settings.descriptions.waveform.': listLines,
    'settings.descriptions.zeroWidthNotes.': listLines,
    'settings.descriptions.mouseSecondaryTool.': listLines,
    'settings.descriptions.touchQuickScrollShow.': listLines,
    'modals.form.descriptions.noteType.': listLines,
    'modals.form.descriptions.connectorType.': listLines,
    'modals.form.descriptions.connectorPresentation.': listLines,
    'modals.form.descriptions.cameraZoomVerticalAlign.': listLines,
    'modals.form.descriptions.connectorLayer.': listLines,
    'modals.form.descriptions.timeScaleTransition.': listLines,
    'modals.form.descriptions.divisionParity.': listLines,
    'modals.form.descriptions.borderStyle.': listLines,
    'modals.form.descriptions.rotationCenter.': listLines,
    'modals.form.descriptions.anchor.': listLines,
    'modals.form.descriptions.generateSimLines.': listLines,
    'workspace.dock.': "the setting's options",
    'storage.': 'StorageLineKey',
    'save.': 'FileErrorKey',
    'name.': "the file name problem's reason",
    'tools.brush.kinds.': 'BrushGroup',
    'modals.form.key.names.': "the key's name from the event",
    'modals.loading.': 'TaskFailureKind',
    'peek.loadingShort': 'fixedLines in history/changes.ts, read through fixedLine',
    'open.media.': 'the media name, read as open.media[line.media] in commands/open/project.ts',
    'peek.noChanges': 'fixedLines in history/changes.ts, read through fixedLine',
    'peek.unavailableShort': 'fixedLines in history/changes.ts, read through fixedLine',
    'commands.open.opened': "levelData: 'opened' in open/index.ts, read as the result's message",
    'commands.open.imported': 'the importedChcy/Usc/Sus map in open/index.ts',
    'commands.open.revision.': 'RevisionWarning names, read as revision[message]',
    'commands.scaleBeat.': 'labelKeys in scaleSelection/labels.ts',
    'commands.scaleWidth.': 'labelKeys in scaleSelection/labels.ts',
    'commands.scaleElevation.': 'labelKeys in scaleSelection/labels.ts',
    'commands.editorLayout.': 'the layout name, read as editorLayout[layout]',
    'commands.visibilities.toggle.types.': 'the visibility key, read as types[key]',
    'commands.previewAssets.skin': 'the asset type, read as strings[type]',
    'commands.previewAssets.particle': 'the asset type, read as strings[type]',
    'commands.previewAssets.background': 'the asset type, read as strings[type]',
    'commands.previewAssets.effect': 'the asset type, read as strings[type]',
    'commands.divisions.custom.modal.title':
        "the modal's labels, chosen by axis in CustomDivisionModal.vue",
    'commands.laneDivisions.custom.modal.title':
        "the modal's labels, chosen by axis in CustomDivisionModal.vue",
    'commands.divisions.custom.modal.division':
        "the modal's labels, chosen by axis in CustomDivisionModal.vue",
    'commands.laneDivisions.custom.modal.division':
        "the modal's labels, chosen by axis in CustomDivisionModal.vue",
    'tools.bpm.':
        'the subject and action, read as tools[subject][action] in operationPresentation/format.ts',
    'tools.timeScale.':
        'the subject and action, read as tools[subject][action] in operationPresentation/format.ts',
    'tools.events.':
        'the subject and action, read as tools[subject][action] in operationPresentation/format.ts',
    'tools.note.':
        'the subject and action, read as tools[subject][action] in operationPresentation/format.ts',
    'history.summary.scaled': 'chosen by the scaled axis in operationPresentation/aggregate.ts',
    'history.details.counts.':
        'the kind, read as phrases[kind] in operationPresentation/details.ts',
    'commands.manageGroups.modal.added':
        'the action, read as modal[action] in operationPresentation/format.ts',
    'commands.manageGroups.modal.deleted':
        'the action, read as modal[action] in operationPresentation/format.ts',
    'commands.manageGroups.modal.moved':
        'the action, read as modal[action] in operationPresentation/format.ts',
    'commands.manageStages.modal.added':
        'the action, read as modal[action] in operationPresentation/format.ts',
    'commands.manageStages.modal.deleted':
        'the action, read as modal[action] in operationPresentation/format.ts',
    'commands.manageStages.modal.moved':
        'the action, read as modal[action] in operationPresentation/format.ts',
    'history.details.pointer':
        "the paste location, read as d[at === 'pointer' ? ...] in details.ts",
    'history.details.position':
        "the paste location, read as d[at === 'pointer' ? ...] in details.ts",
    'historyChanges.fields.':
        'spread into the property labels in editor/history/propertyPresentation.ts',
    'modals.form.ease.': 'the ease name, read as ease[value] in EaseField.vue',
    'modals.form.colors.': 'the color name, read as colors[name]',
    'modals.form.key.': 'the refusal reason, read as key[refusedAs] in KeyField.vue',
    'offscreenNotes.': 'the side, read as offscreenNotes[side]',
    'workspace.panels.': 'the panel id, read as panels[id] in workspace/panels.ts',
    'workspace.docks.': 'the side, read as docks[side]',
    'workspace.collapse.': 'the side, read as collapse[side]',
    'workspace.expand.': 'the side, read as expand[side]',
    'workspace.resize.': 'the side, read as resize[side]',
    'workspace.groups.renamed':
        "workspace[group ? 'groups' : 'stages'] in operationPresentation/format.ts",
    'workspace.groups.propertySet':
        "workspace[group ? 'groups' : 'stages'] in operationPresentation/format.ts",
    'workspace.stages.renamed':
        "workspace[group ? 'groups' : 'stages'] in operationPresentation/format.ts",
    'workspace.stages.propertySet':
        "workspace[group ? 'groups' : 'stages'] in operationPresentation/format.ts",
    'workspace.properties.': 'the section name, read as properties[section] in PropertiesPanel.vue',
    'file.downloaded': 'the file event, joined in labelText.ts',
    'file.opened': 'the file event, joined in labelText.ts',
    'history.summary.movedGroupsInto': 'moved${suffix}Into in operationPresentation/format.ts',
    'history.summary.movedGroupsOut': 'moved${suffix}Out in operationPresentation/format.ts',
    'history.summary.movedStagesInto': 'moved${suffix}Into in operationPresentation/format.ts',
    'history.summary.movedStagesOut': 'moved${suffix}Out in operationPresentation/format.ts',
}

/**
 * The History presentation builds these names from an action and a subject
 * (operationPresentation/format.ts), and TypeScript requires the whole family of each template, so
 * a name outside every family and not named in a source file is unused.
 */
const subjects = '(Notes|Bpm|TimeScales|Events|Objects)'
const owners = '(Groups|Stages|GroupFolders|StageFolders)'
const families: Record<string, RegExp[]> = {
    'history.summary.': [
        /^(added|edited|moved)(Notes|Bpm|TimeScales|Events)$/,
        new RegExp(`^(deleted|cut|brushed)${subjects}$`),
        new RegExp(`^setOn${subjects}$`),
        new RegExp(`^setValueOn${subjects}$`),
        new RegExp(`^(added|duplicated|deleted)${owners}$`),
        /^(duplicated|deleted)(Groups|Stages)AndFolders$/,
    ],
    'history.operation.': [
        new RegExp(`^setValueOn${subjects}$`),
        new RegExp(`^changedOn${subjects}$`),
        /^(deleted|cut|brushed)(Notes|Bpm|TimeScales|Events)$/,
        new RegExp(`^(added|duplicated|deleted)${owners}$`),
        /^(duplicated|deleted)(Groups|Stages)AndFolders$/,
        /^renamed(Group|Stage)(Folder)?$/,
        /^renamedTo(Group|Stage)Folder$/,
        /^moved(Group|Stage)s?(Into|Out)$/,
        /^(added|duplicated|deleted|moved)Named(Group|Stage)Folder$/,
        /^created(Group|Stage)FolderWith$/,
        /^changed(Group|Stage)Properties$/,
    ],
}
const inFamily = (key: string) =>
    Object.entries(families).some(
        ([prefix, patterns]) =>
            key.startsWith(prefix) &&
            patterns.some((pattern) => pattern.test(key.slice(prefix.length))),
    )

// Messages that were shown or planned but are no longer read; they come back only by being used.
const removed = [
    'peek.viewing',
    'peek.viewingShort',
    'peek.notesOf',
    'peek.eventsOf',
    'history.edits',
    'history.initialize',
    'file.saved',
    'file.changedSinceSaved',
    'file.changedSinceDownload',
    'file.changedSinceOpened',
    'file.short.saved',
    'file.short.changed',
    'file.short.downloaded',
    'file.short.opened',
    'file.short.notSaved',
    'state.short.fileMissing',
    'state.short.changedOnDisk',
    'state.short.newerOnDisk',
    'state.short.notStored',
    'save.noBgm',
    'save.bgmSize',
    'tools.eraser.erased',
    'tools.slide.edited',
    'tools.slide.added',
    'tools.slide.moved',
    'tools.slide.modal.title',
    'entry.recovered',
    'entry.recoveredDropped',
    'workspace.folders.movedInto',
    'workspace.folders.movedOut',
    'commands.reset.reset',
    'sidebars.default.set',
    'sidebars.default.setNotes',
    'sidebars.default.setBpm',
    'sidebars.default.setTimeScales',
    'sidebars.default.setEvents',
    'sidebars.default.editedNotes',
    'workspace.folders.added',
    'workspace.folders.renamed',
    'workspace.folders.moved',
    'workspace.folders.deleted',
    'workspace.folders.duplicated',
    'history.details.nameShortened',
    'settings.localData.recovery.legacy',
    'notice.sameFileMaybeElsewhere',
    'open.earlierUnchecked',
    'open.unsavedEarlierMaybe',
    'open.unsavedChangesMaybe',
]

test('every English message is read by some source file', () => {
    const unused = Object.keys(english).filter(
        (key) =>
            !referenced(key) &&
            !inFamily(key) &&
            !Object.keys(dynamic).some((prefix) => key.startsWith(prefix)),
    )
    assert.deepEqual(
        unused,
        [],
        'unused messages: remove them from all locales, or list the access pattern',
    )
})

test('every dynamic-access entry still matches a message', () => {
    for (const prefix of Object.keys(dynamic))
        assert.ok(
            Object.keys(english).some((key) => key.startsWith(prefix)),
            `${prefix} matches no message`,
        )
})

test('the scan finds a key that nothing names', () => {
    assert.equal(referenced('peek.neverNamedAnywhere'), false)
    assert.equal(referenced('commands.reset.title'), true)
})

// A common leaf name must not be satisfied by unrelated files that mention the section.
test('the scan reports made-up keys that share a leaf name with real ones', () => {
    for (const key of [
        'history.details.group',
        'history.details.note',
        'history.details.stage',
        'history.operation.title',
        'history.summary.all',
        'historyChanges.fields.name',
    ])
        assert.equal(referenced(key), false, key)
    assert.equal(referenced('history.details.changed'), true)
})

// The whole access path counts, not only its last two names: a generic parent (`modal`, `note`)
// or leaf (`title`, `delete`) read under one section does not hide the same pair under another.
test('the scan reports made-up keys under a generic parent', () => {
    for (const key of [
        'commands.slide.delete',
        'commands.bgm.modal.delete',
        'commands.properties.modal.title',
        'commands.previewAssets.modal.delete',
        'help.title',
        'elevation.title',
    ]) {
        assert.ok(!(key in english), `${key} is real`)
        assert.equal(referenced(key), false, key)
    }
})

test('the scan finds real keys read through a path, an alias or a destructured name', () => {
    for (const key of [
        'commands.reset.title', // the whole path
        'commands.previewAssets.modal.title', // strings = computed(() => i18n.value.commands.previewAssets)
        'commands.previewAssets.fallback.panel', // an alias of the section above the parent
        'settings.localData.recovery.journal', // const { recovery } = strings.value
        'history.savedOn', // const { history } = context.strings
        'tools.note.title',
    ])
        assert.ok(key in english && referenced(key), key)
})

test('no section path hides a made-up key behind a generic name', () => {
    // A path that is itself a section (`commands.slide.title`) is not a key.
    const sections = new Set(
        Object.keys(english).flatMap((key) => {
            const parts = key.split('.')
            return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('.'))
        }),
    )
    const leaves = ['title', 'delete']
    const hidden = [...sections]
        .flatMap((section) => leaves.map((leaf) => `${section}.${leaf}`))
        .filter((key) => !sections.has(key) && !(key in english) && referenced(key))
    assert.deepEqual(hidden, [])
})

test('removed messages stay out of every locale', () => {
    for (const locale of locales) {
        const keys = new Set(Object.keys(read(locale)))
        for (const key of removed) assert.ok(!keys.has(key), `${locale}.${key} came back`)
    }
})

// ExportLine.vue links "Export Level Data…" inside `save.exportHint` and `save.exportHintFirst`
// by finding the command's title in the text, and shows no link when a locale words one without
// the other.
test("the Save dialog's export hint contains the Export command's title in every locale", () => {
    for (const locale of locales) {
        const messages = read(locale)
        const hint = messages['save.exportHint']!
        const title = messages['commands.exportLevel.title']!
        assert.ok(title, `${locale}: commands.exportLevel.title`)
        assert.ok(hint.includes(title), `${locale}: save.exportHint lacks "${title}"`)
        assert.ok(hint.trim() !== title, `${locale}: the hint is only the link`)
        const first = messages['save.exportHintFirst']!
        assert.equal(
            first.split(title).length - 1,
            1,
            `${locale}: save.exportHintFirst must contain "${title}" once`,
        )
        assert.ok(first.trim() !== title, `${locale}: the first-time hint is only the link`)
    }
})

// labelText.ts joins the file line's event to the status label by dropping the leading "{0} · ".
test('the file line\'s opened and downloaded events start with "{0} · " in every locale', () => {
    for (const locale of locales) {
        const messages = read(locale)
        for (const key of ['file.opened', 'file.downloaded']) {
            const text = messages[key]!
            assert.ok(/^\{0\} · /.test(text), `${locale}.${key} does not start with "{0} · "`)
            assert.ok(
                !text.replace(/^\{0\} · /, '').includes('{0}'),
                `${locale}.${key} names {0} again after the prefix`,
            )
        }
    }
})
