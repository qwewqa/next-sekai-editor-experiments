import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { languageTag, pluralForm } from '../../src/i18n/plural'

type Localization = { [key: string]: string | Localization }
const directory = new URL('../../src/i18n/', import.meta.url)
const flatten = (localization: Localization, prefix = ''): Record<string, string> =>
    Object.fromEntries(
        Object.entries(localization).flatMap(([key, value]) => {
            const path = prefix ? `${prefix}.${key}` : key
            return typeof value === 'string'
                ? [[path, value]]
                : Object.entries(flatten(value, path))
        }),
    )
const locales = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
const translatedLocales = locales.filter((locale) => locale !== 'en')
const byLocale = Object.fromEntries(
    locales.map((locale) => {
        const file = new URL(`${locale}/index.json`, directory)
        const messages = JSON.parse(readFileSync(file, 'utf8')) as Localization
        return [locale, flatten(messages)] as const
    }),
)
const read = (locale: string) => byLocale[locale]!
const english = read('en')
const placeholders = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort()
// Singular and plural forms, as "{0} object|{0} objects", each hold every placeholder.
const forms = (text: string) => text.split('|')

test('English messages have at most a singular and a plural form', () => {
    for (const [key, text] of Object.entries(english)) {
        assert.ok(forms(text).length <= 2, key)
        for (const form of forms(text))
            assert.deepEqual(placeholders(form), placeholders(forms(text)[0]!), key)
    }
})

for (const locale of translatedLocales) {
    test(`${locale} includes every English message and preserves interpolation placeholders`, () => {
        const translated = read(locale)
        assert.deepEqual(Object.keys(translated).sort(), Object.keys(english).sort())
        for (const [key, text] of Object.entries(translated)) {
            assert.ok(text.trim(), `${locale}.${key}: empty translation`)
            assert.ok(
                !/\uFFFD|\?{2,}|\p{L}\?\p{L}/u.test(text),
                `${locale}.${key}: damaged Unicode`,
            )
            assert.ok(forms(text).length <= 2, `${locale}.${key}: too many forms`)
            for (const form of forms(text))
                assert.deepEqual(
                    placeholders(form),
                    placeholders(forms(english[key]!)[0]!),
                    `${locale}.${key}`,
                )
        }
    })
}

// A choice's line is split where its text starts, so the name comes first and the text last.
test('the choice line template puts the name first and the text last in every locale', () => {
    for (const locale of locales)
        assert.match(read(locale)['modals.form.choiceLine']!, /^\{0\}[^{}]+\{1\}$/, locale)
})

test("plural forms follow each locale's rules", () => {
    const message = '{0} object|{0} objects'
    assert.equal(pluralForm('en', message, '1'), '{0} object')
    assert.equal(pluralForm('en', message, '0'), '{0} objects')
    assert.equal(pluralForm('en', message, '2'), '{0} objects')
    // French counts zero as singular.
    assert.equal(pluralForm('fr', message, '0'), '{0} object')
    assert.equal(pluralForm('fr', message, '2'), '{0} objects')
    // Chinese has one form; locale codes map to language tags.
    assert.equal(pluralForm('zhs', message, '1'), '{0} objects')
    assert.equal(pluralForm('en', 'Saved', '1'), 'Saved')
})

test('every locale has a language tag that names its script', () => {
    const scripts: Record<string, string> = {
        en: 'Latn',
        fr: 'Latn',
        ja: 'Jpan',
        ko: 'Kore',
        tr: 'Latn',
        zhs: 'Hans',
        zht: 'Hant',
    }
    for (const locale of locales) {
        // An unknown code such as "zht" maximizes to no script, so Chinese fonts fall back.
        assert.equal(
            new Intl.Locale(languageTag(locale)).maximize().script,
            scripts[locale],
            locale,
        )
    }
})

test('status bar scope names start with a capital where the script has case', () => {
    for (const locale of locales) {
        const messages = read(locale)
        for (const key of [
            'statusBar.group.all',
            'statusBar.group.one',
            'statusBar.stage.all',
            'statusBar.stage.one',
        ]) {
            // A leading placeholder is the name itself, as in Turkish "{0} grubu".
            const first = messages[key]!.charAt(0)
            assert.equal(first, first.toLocaleUpperCase(locale), `${locale} ${key}`)
        }
    }
})

test('group and stage names stand apart from the noun after them', () => {
    for (const locale of ['ja', 'ko', 'zhs', 'zht']) {
        const messages = read(locale)
        for (const key of ['statusBar.group.one', 'statusBar.stage.one']) {
            // Names such as "Verse" or Korean "기본" (Default) don't run into the noun or take 번 ("number"):
            // a space or quotation marks set them apart.
            assert.match(messages[key]!, /^\{0\} \S|[“「]\{0\}[”」]/, `${locale} ${key}`)
            assert.doesNotMatch(messages[key]!, /번/, `${locale} ${key}`)
        }
    }
    for (const [key, text] of Object.entries(read('ko')))
        assert.doesNotMatch(text, /\{\d+\}번/, `ko ${key}`)
})

test('both flip commands name their axis', () => {
    for (const locale of locales) {
        const messages = read(locale)
        // As French "Retourner" beside "Retourner verticalement" did not.
        const horizontal = messages['commands.flip.title']!
        const vertical = messages['commands.flipVertical.title']!
        assert.ok(!vertical.startsWith(horizontal) && !horizontal.startsWith(vertical), locale)
    }
})

test('division commands are named as their dialog is, as lane division commands are', () => {
    for (const locale of locales) {
        const messages = read(locale)
        // Not French "Passer à la division personnalisée" beside "Division personnalisée". The command adds an ellipsis.
        for (const axis of ['divisions', 'laneDivisions'])
            assert.equal(
                messages[`commands.${axis}.custom.title`]?.replace(/…$/, ''),
                messages[`commands.${axis}.custom.modal.title`],
                `${locale} ${axis}`,
            )
        // Each label that asks first ends with an ellipsis and has a dialog title without one.
        for (const [label, title] of [
            ['commands.open.title', 'commands.open.dialogTitle'],
            ['commands.scaleBeat.title', 'commands.scaleBeat.dialogTitle'],
            ['commands.scaleWidth.title', 'commands.scaleWidth.dialogTitle'],
            ['commands.scaleElevation.title', 'commands.scaleElevation.dialogTitle'],
            ['commands.laneLimits.custom', 'commands.laneLimits.customTitle'],
            ['settings.resetSettings', 'settings.resetSettingsTitle'],
            ['settings.resetKeybinds', 'settings.resetKeybindsTitle'],
        ] as const) {
            assert.ok(messages[label]!.endsWith('…'), `${locale} ${label}`)
            assert.equal(messages[label]!.replace(/…$/, ''), messages[title], `${locale} ${label}`)
        }
    }
})

test("unit labels follow their locale's pattern", () => {
    const unit = '\\((?:초|밀리초|비트|레인|%|秒|毫秒|拍|ミリ秒)\\)'
    // Japanese and Korean put a space before the parenthesis.
    for (const locale of ['ja', 'ko'])
        for (const [key, text] of Object.entries(read(locale)))
            assert.doesNotMatch(text, new RegExp(`[^\\s]${unit}`), `${locale} ${key}`)
    // Chinese uses full-width parentheses.
    for (const locale of ['zhs', 'zht'])
        for (const [key, text] of Object.entries(read(locale)))
            assert.doesNotMatch(text, new RegExp(unit), `${locale} ${key}`)
})

test('Japanese writes すべて, never 全て', () => {
    for (const [key, text] of Object.entries(read('ja'))) assert.doesNotMatch(text, /全て/, key)
})

test('Japanese writes ペースト, as the command, never 貼り付け', () => {
    for (const [key, text] of Object.entries(read('ja'))) assert.doesNotMatch(text, /貼り付/, key)
})

test('Japanese units take half-width parentheses', () => {
    for (const [key, text] of Object.entries(read('ja')))
        assert.doesNotMatch(text, /（(?:ミリ秒|秒|拍|レーン|度|%|px|Mbps|±)）$/, key)
})

test('Turkish editor names all use Editör', () => {
    for (const [key, text] of Object.entries(read('tr')))
        assert.doesNotMatch(text, /[Dd]üzenleyici/, key)
})

test('Turkish writes the beats unit one way, lower case as its other units', () => {
    for (const [key, text] of Object.entries(read('tr')))
        for (const [unit] of text.matchAll(/\(vuruş\w*\)/giu)) assert.equal(unit, '(vuruş)', key)
})

test('Korean show settings all end in 표시', () => {
    for (const [key, text] of Object.entries(read('ko')))
        if (/^settings\.editor\.show/.test(key)) assert.match(text, /표시$/, key)
})

test('English uses curly apostrophes', () => {
    for (const [key, text] of Object.entries(english)) assert.doesNotMatch(text, /'/, key)
})

test('French text uses one typographic style', () => {
    for (const [key, text] of Object.entries(read('fr'))) {
        assert.doesNotMatch(text, /'/, `fr ${key}: curly apostrophes, as most of fr`)
        // A no-break space before ? ! ; (narrow) and : %, so the mark never wraps alone; "(%)" is a unit.
        // A colon between digits is a ratio such as 1:1, which takes none.
        assert.doesNotMatch(
            text,
            /[^\u202f][?!;]|[^\u00a0(]%|[^\u00a0(](?:(?<!\d):|:(?!\d))/,
            `fr ${key}`,
        )
    }
})

test('Preview Editor units stay on the line of the word before them', () => {
    for (const locale of locales)
        for (const [key, text] of Object.entries(read(locale)))
            // As fr "Durée du fondu de sortie (s)", which left "(s)" alone at 390.
            if (key.startsWith('utilities.previewEditor.'))
                assert.doesNotMatch(text, / [(（]/, `${locale} ${key}`)
})

// Keep the locale lists explicit so a new translation starts with no exceptions.
// Give a reason when adding a key, such as a shared spelling or a file name.
const shared = ['fr', 'ja', 'ko', 'tr', 'zhs', 'zht']
const englishKeyNames = ['ja', 'ko', 'tr', 'zhs', 'zht']
const bgm = ['ja', 'zht']
const identicalToEnglish: Record<string, string[]> = {
    'commands.bgm.title': bgm,
    'commands.bpm.title': shared,
    'commands.divisions.custom.modal.division': ['fr'],
    'commands.events.title': shared,
    'commands.laneDivisions.custom.modal.division': ['fr'],
    'commands.note.title.default': ['fr'],
    'commands.previewAssets.nextSekai': shared,
    'commands.previewAssets.nextSekai01': shared,
    'commands.previewAssets.nextSekai02': shared,
    // French keeps “skin” throughout the preview settings.
    'commands.previewAssets.noun.skin': ['fr'],
    'commands.previewAssets.skin': ['fr'],
    'commands.slide.title.default': ['fr'],
    // French spells these timing terms the same way.
    'commands.timing.pause': ['fr'],
    'commands.timing.noteShiftWarning': ['fr'],
    'commands.timing.sectionCount': ['fr'],
    'commands.timing.sectionDouble': shared,
    'commands.timing.sectionHalf': ['ja', 'ko', 'zhs', 'zht'],
    'commands.timing.sectionHeading': ['fr'],
    'commands.timing.sections': ['fr'],
    'commands.timing.suggestions': ['fr'],
    'commands.timing.suggestionsReady': ['fr'],
    'commands.timing.volumeMixer': ['fr'],
    'commands.toggleVolume.type.bgm': bgm,
    'commands.visibilities.toggle.types.bpm': shared,
    'commands.visibilities.toggle.types.note': ['fr'],
    // The device, time and count share the same one-line format.
    'conflict.saved': ['fr', 'ko', 'tr'],
    'conflict.savedNoNotes': ['fr', 'ko', 'tr'],
    'elevation.auto': ['fr'],
    // The file name used by Sonolus servers.
    'export.placeholder': shared,
    // Turkish uses “Video”. French keeps “Format”, “Pause” and “Standard”.
    'exportVideo.fileType': ['tr'],
    'exportVideo.format': ['fr'],
    // These locales keep the Latin abbreviations for both units.
    'exportVideo.fps': ['ja', 'ko', 'tr', 'zhs', 'zht'],
    'exportVideo.kbps': ['ja', 'ko', 'tr', 'zhs', 'zht'],
    'exportVideo.pause': ['fr'],
    'exportVideo.qualities.standard': ['fr'],
    // The same comma as English.
    'exportVideo.unavailableSeparator': ['fr', 'ko', 'tr'],
    'exportVideo.video': ['tr'],
    // French also uses “note”, “description”, “tags”, “type” and “version”.
    'history.details.counts.note': ['fr'],
    'history.quoted': ['ko', 'tr', 'zhs'],
    'history.quotedField': ['fr', 'ko', 'tr', 'zhs', 'zht'],
    'historyChanges.fields.description': ['fr'],
    'historyChanges.fields.tags': ['fr'],
    'historyChanges.fields.type': ['fr'],
    'load.version': ['fr'],
    'modals.form.bpm.label': shared,
    'modals.form.cameraRotation.label': ['fr'],
    'modals.form.cameraZoom.label': ['fr'],
    // The same colon as English.
    'modals.form.choiceLine': ['ko', 'tr'],
    'modals.form.colors.cyan': ['fr'],
    'modals.form.connectorType.active': ['fr'],
    'modals.form.connectorType.guide': ['fr'],
    'modals.form.connectorType.label': ['fr'],
    'modals.form.judgmentLineColor.cyan': ['fr'],
    'modals.form.key.names.alt': shared,
    'modals.form.key.names.backspace': englishKeyNames,
    'modals.form.key.names.ctrl': shared,
    'modals.form.key.names.delete': englishKeyNames,
    'modals.form.key.names.end': englishKeyNames,
    'modals.form.key.names.enter': englishKeyNames,
    'modals.form.key.names.escape': englishKeyNames,
    'modals.form.key.names.home': englishKeyNames,
    'modals.form.key.names.insert': englishKeyNames,
    'modals.form.key.names.pageDown': englishKeyNames,
    'modals.form.key.names.pageUp': englishKeyNames,
    'modals.form.key.names.shift': englishKeyNames,
    'modals.form.key.names.space': englishKeyNames,
    'modals.form.key.names.tab': shared,
    'modals.form.listJoin': ['fr', 'ko', 'tr'],
    'modals.form.noteType.trace': ['fr'],
    'modals.form.rotation.label': ['fr'],
    'modals.form.sentenceJoin': ['fr', 'ko', 'tr'],
    'modals.form.sfx.normalFlick': ['fr'],
    'modals.form.sfx.normalTap': ['fr'],
    'modals.form.sfx.normalTick': ['fr'],
    'modals.form.sfx.normalTrace': ['fr'],
    'modals.form.timeScaleTransition.label': ['fr'],
    'modals.form.unset.auto': ['fr'],
    'modals.info.ok': ['fr', 'ja'],
    'open.media.bgm': bgm,
    'peek.notes': ['fr'],
    'save.bgm': bgm,
    'settings.about.version': ['fr'],
    'settings.editor.waveformVisualization.fft': ['fr', 'ja', 'ko', 'tr', 'zht'],
    'settings.editor.waveformVisualization.volume': ['fr'],
    'settings.localData.filePicker.auto': ['fr'],
    'settings.panels.groupsStagesSideBySide.auto': ['fr'],
    'settings.preview.controls.auto': ['fr'],
    'settings.preview.position.auto': ['fr'],
    'settings.preview.position.title': ['fr'],
    'settings.preview.transport.auto': ['fr'],
    'sidebars.view.division': ['fr'],
    // French uses “Combo”. French and Turkish both use “Normal”.
    'statistics.combo': ['fr'],
    'statistics.normal': ['fr', 'tr'],
    // The interval, Tap & Flick join and figure pair only add punctuation.
    'statistics.span': ['fr', 'tr', 'zhs', 'zht'],
    'statistics.tapAndFlick': ['fr'],
    'statistics.withAll': ['fr', 'ko', 'tr'],
    'tools.bpm.title': shared,
    'tools.brush.kinds.note': ['fr'],
    'utilities.previewEditor.bgm': bgm,
    'workspace.folders.path': shared,
    'workspace.manager.copyName': shared,
    'workspace.properties.kinds.bpm': shared,
    'workspace.properties.kinds.note': ['fr'],
}

test('a non-English value is not identical to English, except where it is allowed', () => {
    for (const [key, allowed] of Object.entries(identicalToEnglish))
        for (const locale of allowed)
            assert.ok(translatedLocales.includes(locale), `Unknown locale ${locale} for ${key}`)

    for (const locale of translatedLocales) {
        const messages = read(locale)
        const matching = Object.keys(english).filter((key) => messages[key] === english[key])
        const allowed = Object.entries(identicalToEnglish)
            .filter(([, codes]) => codes.includes(locale))
            .map(([key]) => key)
        assert.deepEqual(matching.sort(), allowed.sort(), `Messages matching English in ${locale}`)
    }
})

// Web strings never say draft, document or project, except "project file".
// App-only keys, their prefixes and the "App" suffix are exempt. There are none before the native apps.
const APP_ONLY_KEYS: string[] = []
const APP_ONLY_PREFIXES: string[] = []

test('English web strings do not say draft, document or project', () => {
    const exempt = (key: string) =>
        APP_ONLY_KEYS.includes(key) ||
        APP_ONLY_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
        key.endsWith('App')
    for (const [key, text] of Object.entries(english)) {
        if (exempt(key)) continue
        assert.doesNotMatch(
            text.replace(/project files?/gi, ''),
            /\b(draft|document|project)s?\b/i,
            key,
        )
    }
})

test('notification.title is gone from every locale', () => {
    for (const locale of locales) assert.ok(!('notification.title' in read(locale)), locale)
})

test('shortcut refusal notes end in a full stop, as in English', () => {
    for (const locale of ['en', 'fr', 'tr', 'zhs', 'zht'])
        for (const key of ['modals.form.key.reserved', 'modals.form.key.altGraph'])
            assert.match(read(locale)[key]!, /[.。]$/, `${locale} ${key}`)
})

test('event tool names start with a capital where the script has case', () => {
    for (const locale of locales) {
        const messages = read(locale)
        for (const [key, text] of Object.entries(messages)) {
            if (!key.startsWith('events.')) continue
            const first = text.charAt(0)
            assert.equal(first, first.toLocaleUpperCase(locale), `${locale} ${key}`)
        }
    }
})

test('Turkish command titles use Title Case', () => {
    const messages = read('tr')
    const titles = Object.entries(messages).filter(
        ([key]) =>
            key.startsWith('commands.') && !key.includes('.modal.') && /\.title(\.|$)/.test(key),
    )
    for (const [key, text] of [
        ...titles,
        ...['contextMenu.title', 'contextMenu.editProperties', 'elevation.edit'].map(
            (key) => [key, messages[key]!] as const,
        ),
    ])
        for (const word of text.replace(/\{\d+\}/g, '').split(/[\s/]+/)) {
            const first = word.match(/\p{L}/u)?.[0]
            if (first) assert.equal(first, first.toLocaleUpperCase('tr'), `tr ${key}: ${text}`)
        }
})

test('Step Details quoting wrappers and count phrases exist in every locale', () => {
    for (const locale of locales) {
        const messages = read(locale)
        for (const key of ['history.quoted', 'history.quotedField'])
            assert.equal(placeholders(messages[key]!).join(), '{0}', `${locale} ${key}`)
        // A name is always quoted; only Japanese also quotes a field label (to end a doubled を).
        assert.match(
            messages['history.quoted']!,
            /^(?:“\{0\}”|「\{0\}」|«\u00a0\{0\}\u00a0»)$/,
            locale,
        )
        assert.equal(messages['history.quotedField'] !== '{0}', locale === 'ja', locale)
        for (const kind of [
            'note',
            'bpm',
            'timeScale',
            'event',
            'group',
            'stage',
            'groupFolder',
            'stageFolder',
        ]) {
            const text = messages[`history.details.counts.${kind}`]!
            assert.ok(text.includes('{0}'), `${locale} ${kind}`)
            // English and French count 0 and 1 apart from the rest; the other locales have one form.
            assert.equal(
                forms(text).length,
                locale === 'en' || locale === 'fr' ? 2 : 1,
                `${locale} ${kind}`,
            )
        }
    }
})

test('messages use no straight quotes, and French guillemets hold a no-break space inside', () => {
    for (const locale of locales)
        for (const [key, text] of Object.entries(read(locale)))
            assert.ok(!text.includes('"'), `${locale} ${key}`)
    for (const [key, text] of Object.entries(read('fr')))
        assert.doesNotMatch(text, /«(?!\u00a0)|(?<!\u00a0)»/u, key)
})

// AgreementSentence.vue links the two documents' names inside the sentence by finding them in it.
// Korean and Chinese use the button's word twice, once for the button and once as the verb.
test('the agreement sentence names each document once, and the button, in every locale', () => {
    for (const locale of locales) {
        const messages = read(locale)
        const sentence = messages['agreement.sentence']!
        for (const key of ['agreement.terms', 'agreement.privacy']) {
            const name = messages[key]!
            assert.equal(sentence.split(name).length - 1, 1, `${locale}: ${key} once`)
        }
        assert.ok(sentence.includes(messages['agreement.agree']!), `${locale}: agreement.agree`)
    }
})
