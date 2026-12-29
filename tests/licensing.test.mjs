import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

/** The annotations of REUSE.toml: tables of strings and lists of strings, which is all it uses. */
export function parseReuse(text) {
    const annotations = []
    let current
    let list
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith('#')) continue
        if (list) {
            if (line === ']') list = undefined
            else list.push(line.match(/^"([^"]*)",?$/)[1])
            continue
        }
        if (line === '[[annotations]]') {
            current = {}
            annotations.push(current)
            continue
        }
        const [, key, value] = line.match(/^([A-Za-z-]+) = (.*)$/)
        if (value === '[') {
            list = []
            if (current) current[key] = list
        } else if (current) current[key] = value.match(/^"(.*)"$/)[1]
    }
    return annotations
}

const globToRegExp = (glob) =>
    new RegExp(
        '^' +
            glob
                .replace(/[.+^${}()|[\]\\]/g, '\\$&')
                .replace(/\*\*\//g, '@DIRS@')
                .replace(/\*\*/g, '@ANY@')
                .replace(/\*/g, '[^/]*')
                .replace(/@DIRS@/g, '(?:.*/)?')
                .replace(/@ANY@/g, '.*') +
            '$',
    )

/** The annotation that covers a path (the last that matches), and whether it is more than the default. */
export function annotationFor(annotations, path) {
    let found
    for (const annotation of annotations) {
        const paths = [annotation.path].flat()
        if (paths.some((glob) => globToRegExp(glob).test(path))) found = annotation
    }
    return found && { annotation: found, explicit: ![found.path].flat().includes('**') }
}

const annotations = parseReuse(readFileSync(new URL('../REUSE.toml', import.meta.url), 'utf8'))
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)

const media = /\.(?:png|ico|mp3|wav|scp|wasm|br|jpe?g|gif|webp|woff2?|ttf)$/i
const isMedia = (file) => media.test(file) || /(?:^|\/)badges\/.*\.svg$/.test(file)

test('REUSE.toml parses and its default annotation is MIT', () => {
    assert.ok(annotations.length > 5)
    assert.equal(annotations[0].path, '**')
    assert.equal(annotations[0]['SPDX-License-Identifier'], 'MIT')
    for (const annotation of annotations) {
        assert.ok(annotation.path)
        assert.ok(annotation['SPDX-License-Identifier'])
    }
})

test('every tracked binary or media file has an explicit REUSE.toml annotation', () => {
    const files = tracked.filter(isMedia)
    assert.ok(files.length > 10, 'the media files are found')
    const missing = files.filter((file) => !annotationFor(annotations, file)?.explicit)
    assert.deepEqual(missing, [])
})

test('the Built-in files and the icon renders are CC0', () => {
    const built = tracked.filter(
        (file) =>
            /^(?:public\/builtin|builtin-assets\/(?:svg|out))\//.test(file) ||
            /^builtin-assets\/.*\.lock\.json$/.test(file),
    )
    assert.ok(built.length > 0)
    for (const file of built)
        assert.equal(
            annotationFor(annotations, file)?.annotation['SPDX-License-Identifier'],
            'CC0-1.0',
            file,
        )
})

test('every tracked file containing "Font Awesome" is on the CC-BY-4.0 icon list', () => {
    // Files that mention the name without being icon artwork.
    const mentions =
        /^(?:REUSE\.toml|README\.md|CONTRIBUTING\.md|deployment\/|docs\/|scripts\/|tests\/)/
    const icons = tracked.filter((file) => {
        if (isMedia(file) || mentions.test(file)) return false
        // Git still lists files deleted from the working tree until they are staged.
        if (!lstatSync(root + file, { throwIfNoEntry: false })?.isFile()) return false
        return readFileSync(root + file, 'utf8').includes('Font Awesome')
    })
    assert.ok(icons.length > 50, 'the icon components are found')
    const unlisted = icons.filter(
        (file) =>
            annotationFor(annotations, file)?.annotation['SPDX-License-Identifier'] !== 'CC-BY-4.0',
    )
    assert.deepEqual(unlisted, [])
})

test('the upstream-unconfirmed files are not covered by MIT', () => {
    for (const file of ['src/preview/bg.png', 'public/favicon.ico', 'public/thumbnail.png'])
        assert.equal(
            annotationFor(annotations, file)?.annotation['SPDX-License-Identifier'],
            'LicenseRef-Upstream-Unconfirmed',
        )
})

test('Mediabunny is pinned and its unmodified licence is included in releases', () => {
    const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
    assert.equal(JSON.parse(read('package.json')).dependencies.mediabunny, '1.65.0')
    assert.equal(
        JSON.parse(read('package-lock.json')).packages['node_modules/mediabunny'].version,
        '1.65.0',
    )
    assert.equal(
        read('deployment/notices/Mediabunny-MPL-2.0.txt'),
        read('node_modules/mediabunny/LICENSE'),
    )
    assert.ok(read('scripts/release-utils.mjs').includes("'notices/Mediabunny-MPL-2.0.txt'"))
    assert.ok(annotationFor(annotations, 'deployment/notices/Mediabunny-MPL-2.0.txt')?.explicit)
})

test('root LICENSE.txt keeps the upstream MIT notice and states the AGPL-3.0-or-later scope', () => {
    const rootLicense = readFileSync(new URL('../LICENSE.txt', import.meta.url), 'utf8')
    assert.ok(rootLicense.includes('Copyright (c) 2025 NonSpicyBurrito'))
    assert.ok(rootLicense.includes('AGPL-3.0-or-later'))
    assert.ok(rootLicense.includes('2026 Kyle Chang'))
    assert.ok(rootLicense.includes('src/tempoDetect/LICENSE.txt'))
    assert.ok(rootLicense.includes('LICENSES/AGPL-3.0-or-later.txt'))
    assert.ok(rootLicense.includes('public/tempo-detect/rten.wasm'))
})

test('tempo-detection code and model files are AGPL-3.0-or-later with exact upstream exceptions', () => {
    const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
    const agpl = read('LICENSES/AGPL-3.0-or-later.txt')
    assert.ok(agpl.includes('GNU AFFERO GENERAL PUBLIC LICENSE'))
    assert.ok(agpl.includes('Version 3, 19 November 2007'))
    assert.equal(
        annotationFor(annotations, 'LICENSES/AGPL-3.0-or-later.txt')?.annotation[
            'SPDX-License-Identifier'
        ],
        'LicenseRef-Licence-Texts',
    )

    const notice = read('src/tempoDetect/LICENSE.txt')
    assert.ok(notice.includes('Copyright (C) 2026 Kyle Chang'))
    assert.ok(notice.includes('AGPL-3.0-or-later'))
    assert.ok(notice.includes('staged-17-f16.rten.onnx.bundle.br'))
    assert.ok(notice.includes('config.json'))
    assert.ok(notice.includes('brotliDecode.js'))
    assert.ok(notice.includes('Corresponding Source'))

    const rtenNotice = read('deployment/notices/rten-MIT-Apache-2.0.txt')
    assert.ok(rtenNotice.includes('rten-onnx 0.27.0'))

    for (const file of [
        'public/tempo-detect/staged-17-f16.rten.onnx.bundle.br',
        'public/tempo-detect/config.json',
        'src/tempoDetect/LICENSE.txt',
    ]) {
        const entry = annotationFor(annotations, file)?.annotation
        assert.equal(entry?.['SPDX-License-Identifier'], 'AGPL-3.0-or-later', file)
        assert.equal(entry?.['SPDX-FileCopyrightText'], '2026 Kyle Chang', file)
    }

    const tempoDetectFiles = tracked.filter((file) => file.startsWith('src/tempoDetect/'))
    assert.ok(tempoDetectFiles.length > 10, 'tempoDetect sources are tracked')
    for (const file of tempoDetectFiles) {
        const expected =
            file === 'src/tempoDetect/inference/vendor/brotliDecode.js'
                ? 'MIT'
                : 'AGPL-3.0-or-later'
        assert.equal(
            annotationFor(annotations, file)?.annotation['SPDX-License-Identifier'],
            expected,
            file,
        )
    }

    assert.equal(
        annotationFor(annotations, 'public/tempo-detect/rten.wasm')?.annotation[
            'SPDX-License-Identifier'
        ],
        'MIT OR Apache-2.0',
    )
    assert.equal(
        annotationFor(annotations, 'tests/fixtures/tempoDetect/reader-v2-parity-fixtures.json.gz')
            ?.annotation['SPDX-License-Identifier'],
        'CC0-1.0',
    )
    assert.equal(
        annotationFor(annotations, 'src/editor/timing/types.ts')?.annotation[
            'SPDX-License-Identifier'
        ],
        'MIT',
    )

    const releaseUtils = read('scripts/release-utils.mjs')
    assert.ok(releaseUtils.includes("'notices/AGPL-3.0-or-later.txt'"))
    assert.ok(releaseUtils.includes("'notices/tempo-detect-AGPL-3.0.txt'"))
})
