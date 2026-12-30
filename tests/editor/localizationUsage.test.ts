import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import english from '../../src/i18n/en/index.json' with { type: 'json' }

type Localization = { [key: string]: string | Localization }
const keysOf = (messages: Localization, prefix = ''): string[] =>
    Object.entries(messages).flatMap(([key, value]) =>
        typeof value === 'string' ? [prefix + key] : keysOf(value, prefix + key + '.'),
    )

const BEFORE = String.raw`(?<![A-Za-z0-9_$])`
const AFTER = String.raw`(?![A-Za-z0-9_$])`
/** A local name starts here: not a word character, and not a property of something else. */
const LOCAL = String.raw`(?<![A-Za-z0-9_$.])`

// Match the full path even when a section gets a local name or a destructured binding.
const readPaths = (sources: string[]) => {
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
    return paths
}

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
    'save.changedWhileWriting': 'FileErrorKey',
    'save.notLocal': 'FileErrorKey',
    'save.noSpace': 'FileErrorKey',
    'save.writeFailed': 'FileErrorKey',
    'save.openedContentGone': 'FileErrorKey',
    'name.': "the file name problem's reason",
    'tools.brush.kinds.': 'BrushGroup',
    'modals.form.key.names.': "the key's name from the event",
    'modals.loading.': 'TaskFailureKind',
    'peek.loadingShort': 'fixedLines in history/changes.ts, read through fixedLine',
    'open.media.': 'the media name, read as open.media[line.media] in commands/open/project.ts',
    'peek.noChanges': 'fixedLines in history/changes.ts, read through fixedLine',
    'peek.unavailableShort': 'fixedLines in history/changes.ts, read through fixedLine',
    'commands.open.opened': "levelData: 'opened' in open/index.ts, read as the result's message",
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
    'history.summary.movedGroupsInto': 'moved${suffix}Into in operationPresentation/format.ts',
    'history.summary.movedGroupsOut': 'moved${suffix}Out in operationPresentation/format.ts',
    'history.summary.movedStagesInto': 'moved${suffix}Into in operationPresentation/format.ts',
    'history.summary.movedStagesOut': 'moved${suffix}Out in operationPresentation/format.ts',
}

// Messages chosen by format, action or subject.
const subjects = '(Notes|Bpm|TimeScales|Events|Objects)'
const owners = '(Groups|Stages|GroupFolders|StageFolders)'
const families: Record<string, RegExp[]> = {
    'commands.open.': [/^imported(Chcy|Usc|Sus)$/],
    'history.summary.': [
        /^scaled(Beats|Width|Elevations)$/,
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

const keys = keysOf(english)
const matches = (key: string, entry: string) =>
    entry.endsWith('.') ? key.startsWith(entry) : key === entry

test('every English message is read by some source file', () => {
    const cwd = join(import.meta.dirname, '../../src')
    const files = globSync('**/*.{ts,vue}', { cwd, exclude: ['i18n/**'] })
    const paths = readPaths(files.map((file) => readFileSync(join(cwd, file), 'utf8')))
    const entries = Object.keys(dynamic)
    const unused = keys.filter(
        (key) => !paths.has(key) && !inFamily(key) && !entries.some((entry) => matches(key, entry)),
    )
    assert.deepEqual(
        unused,
        [],
        'unused messages: remove them from all locales, or list the access pattern',
    )
})

test('every dynamic-access entry still matches a message', () => {
    for (const entry of Object.keys(dynamic))
        assert.ok(
            keys.some((key) => matches(key, entry)),
            `${entry} matches no message`,
        )
})

test('the scan distinguishes similar keys through aliases and destructuring', () => {
    const paths = readPaths([
        'i18n.value.commands.reset.title',
        'const labels = computed(() => i18n.value.settings.localData); const { recovery } = labels.value; recovery.journal',
        'const { file: messages } = i18n.value; messages.opened',
    ])
    assert.ok(paths.has('commands.reset.title'))
    assert.ok(paths.has('settings.localData.recovery.journal'))
    assert.ok(paths.has('file.opened'))
    assert.ok(!paths.has('tools.reset.title'))
    assert.ok(!paths.has('settings.localData.recovery.title'))
})
