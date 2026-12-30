import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { languageTag, pluralForm } from '../../src/i18n/plural'
import { linkParts } from '../../src/utils/linkParts'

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

for (const locale of locales) {
    test(`${locale} has every message and the right placeholders in every plural form`, () => {
        const messages = read(locale)
        assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort())
        for (const [key, text] of Object.entries(messages)) {
            const name = `${locale}.${key}`
            assert.doesNotMatch(text, /\uFFFD|\?{2,}|\p{L}\?\p{L}/u, `${name}: damaged Unicode`)
            const variants = forms(text)
            assert.ok(variants.length <= 2, `${name}: too many forms`)
            const expected = placeholders(forms(english[key]!)[0]!)
            for (const form of variants) {
                assert.ok(form.trim(), `${name}: empty translation`)
                assert.deepEqual(placeholders(form), expected, name)
            }
        }
    })
}

// Single words such as "Note" can have the same spelling in two languages.
test('translated phrases do not repeat the English text', () => {
    for (const [key, text] of Object.entries(english)) {
        if (
            key.startsWith('commands.previewAssets.nextSekai') ||
            key.startsWith('modals.form.key.names.')
        )
            continue
        if (!forms(text).some((form) => /[a-z]+[^a-z]+[a-z]+/i.test(form))) continue
        for (const locale of locales)
            if (locale !== 'en') assert.notEqual(read(locale)[key], text, `${locale}.${key}`)
    }
})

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
    assert.deepEqual(new Set(locales), new Set(Object.keys(scripts)))
    for (const locale of locales) {
        // An unknown code such as "zht" maximizes to no script, so Chinese fonts fall back.
        assert.equal(
            new Intl.Locale(languageTag(locale)).maximize().script,
            scripts[locale],
            locale,
        )
    }
})

// fileLabel.ts drops the file name and separator to join the event to the status label.
test('file events begin with the file name and a separator', () => {
    for (const locale of locales)
        for (const key of ['file.opened', 'file.downloaded']) {
            const text = read(locale)[key]!
            assert.match(text, /^\{0\} · /, `${locale}.${key}`)
            assert.deepEqual(placeholders(text), ['{0}', '{1}'], `${locale}.${key}`)
        }
})

test('Step Details can quote names and show a count for every kind', () => {
    for (const locale of locales) {
        const messages = read(locale)
        assert.match(messages['history.quoted']!, /^.+\{0\}.+$/, locale)
        for (const key of ['history.quoted', 'history.quotedField'])
            assert.deepEqual(placeholders(messages[key]!), ['{0}'], `${locale}.${key}`)
        for (const [key, text] of Object.entries(messages)) {
            if (!key.startsWith('history.details.counts.')) continue
            assert.ok(text.includes('{0}'), `${locale}.${key}`)
            assert.equal(
                forms(text).length,
                locale === 'en' || locale === 'fr' ? 2 : 1,
                `${locale}.${key}`,
            )
        }
    }
})

test('the agreement sentence links both documents and names the button', () => {
    for (const locale of locales) {
        const messages = read(locale)
        const sentence = messages['agreement.sentence']!
        assert.ok(
            linkParts(sentence, [messages['agreement.terms']!, messages['agreement.privacy']!]),
            locale,
        )
        assert.ok(sentence.includes(messages['agreement.agree']!), locale)
    }
})
