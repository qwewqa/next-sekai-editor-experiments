import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildNative, stageNativePublic } from '../../scripts/build-native.mjs'
import {
    checkNativeBundle,
    localReferences,
    mentionsCrate,
} from '../../scripts/check-native-bundle.mjs'
import { nativeIndexHtml, productName } from '../../scripts/native.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const planted = join(root, 'public/resource/skin.scp')

let scratch
let dist
let createdDir // the first folder the test created, if any

const copyDist = async (name) => {
    const target = join(scratch, name)
    await mkdir(target, { recursive: true })
    for (const entry of await readdir(dist, { withFileTypes: true })) {
        if (entry.name === 'tempo-detect') {
            // Symlink unchanged immutable tempo-detect assets instead of copying 26 MB per tamper case.
            const srcDir = join(dist, entry.name)
            const dstDir = join(target, entry.name)
            await mkdir(dstDir, { recursive: true })
            for (const asset of await readdir(srcDir))
                await symlink(join(srcDir, asset), join(dstDir, asset))
            continue
        }
        await cp(join(dist, entry.name), join(target, entry.name), { recursive: true })
    }
    return target
}

const problemsOf = (directory, options) => checkNativeBundle(directory, { root, ...options })

before(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'sekai-native-test-'))
    // A local public/resource/ must not reach the build; plant one when the checkout has none.
    if (!existsSync(planted)) {
        createdDir = await mkdir(dirname(planted), { recursive: true })
        await writeFile(planted, 'planted')
    }
    dist = await buildNative({ root, outDir: join(scratch, 'dist-native') })
})

after(async () => {
    // Remove only what the test made: the planted file, and the folders it created.
    if (existsSync(planted) && readFileSync(planted, 'utf8') === 'planted') {
        await rm(planted, { force: true })
        if (createdDir) await rm(createdDir, { recursive: true, force: true })
    }
    await rm(scratch, { recursive: true, force: true })
})

test('a native build passes the bundle check, with a planted public/resource/ left out', async () => {
    assert.deepEqual(await problemsOf(dist), [])
    assert.equal(existsSync(join(dist, 'resource')), false)
    assert.equal(existsSync(join(dist, 'favicon.ico')), false)
    assert.equal(existsSync(join(dist, 'thumbnail.png')), false)
})

test('exact quoted and unquoted package descriptors pass the native reference check', async () => {
    const directory = await copyDist('package-descriptors')
    await writeFile(
        join(directory, 'assets/descriptors.js'),
        `const a={name:'coconut-next-sekai-1',source:'https://coconut.sonolus.com/next-sekai'};
const b={"name":"coconut-next-sekai-1","source":"https://coconut.sonolus.com/next-sekai"};
const c={'name':'coconut-next-sekai-1','source':'https://coconut.sonolus.com/next-sekai'};
const d={name:\`coconut-next-sekai-1\`,source:\`https://coconut.sonolus.com/next-sekai\`};`,
    )
    assert.deepEqual(await problemsOf(directory), [])
})

test('the staged public folder holds only the allowlist', async () => {
    const staged = join(scratch, 'staged')
    await stageNativePublic(root, staged)
    const top = (await readdir(staged)).sort()
    assert.deepEqual(
        top.filter((name) => name !== 'theme.js'),
        [
            'LICENSE.txt',
            'THIRD_PARTY_NOTICES.txt',
            'builtin',
            'notices',
            'tempo-detect',
            'third-party',
        ],
    )
    assert.deepEqual((await readdir(join(staged, 'builtin'))).sort(), [
        'background.scp',
        'effect.scp',
        'particle.scp',
        'skin.scp',
    ])
    assert.deepEqual((await readdir(join(staged, 'tempo-detect'))).sort(), [
        'config.json',
        'rten.wasm',
        'staged-17-f16.rten.onnx.bundle.br',
    ])
    assert.ok(existsSync(join(staged, 'notices/builtin-assets-CC0.txt')))
    assert.ok(existsSync(join(staged, 'notices/AGPL-3.0-or-later.txt')))
    assert.ok(existsSync(join(staged, 'notices/tempo-detect-AGPL-3.0.txt')))
    assert.ok(existsSync(join(staged, 'notices/rten-MIT-Apache-2.0.txt')))
    assert.ok(existsSync(join(staged, 'notices/Brotli-MIT.txt')))
})

test('a native build resolves #platform and #asset-defaults to their native targets', async () => {
    const assets = join(dist, 'assets')
    let all = ''
    for (const file of (await readdir(assets)).filter((name) => name.endsWith('.js')))
        all += await readFile(join(assets, file), 'utf8')
    assert.ok(all.includes('Not implemented in this build.'), 'the platform stub is in')
    assert.ok(all.includes('builtin/'), 'the Built-in defaults are in')
    assert.equal(/resource\/|bg-[\w-]{8}\.png/.test(all), false)
})

test('the web build keeps the default targets', async () => {
    const imports = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).imports
    assert.deepEqual(Object.keys(imports['#platform']), ['native', 'default'])
    assert.deepEqual(Object.keys(imports['#asset-defaults']), ['native', 'builtin-only', 'default'])
    assert.ok(import.meta.resolve('#platform').endsWith('/src/platform/web.ts'))
    assert.ok(
        import.meta.resolve('#asset-defaults').endsWith('/src/preview/assets/defaults.web.ts'),
    )
})

test('the native page has no og tags, icon link or support gate and keeps its theme script', async () => {
    const html = await readFile(join(dist, 'index.html'), 'utf8')
    assert.equal(/og:|rel="icon"|gate.js|support gate/.test(html), false)
    assert.ok(html.includes(`<title>${productName}</title>`))
    assert.ok(html.includes('dataset.theme'))
    assert.ok(html.includes('name="description"'))
    assert.ok(html.includes('name="viewport"'))
    const source = await readFile(join(root, 'index.html'), 'utf8')
    assert.ok(source.includes('og:image'), 'the web page is unchanged')
    assert.ok(source.includes('src="/gate.js"'), 'the web page loads the support gate')
    assert.throws(() => nativeIndexHtml('<html><head></head></html>'), /title/)
})

test("a page's local references are found", () => {
    assert.deepEqual(
        localReferences(
            '<script src="/theme.js"></script><link href="/assets/a.css?x=1" rel="stylesheet"><img src="https://x/y.png"><script src="//cdn/z.js"></script>',
        ),
        ['theme.js', 'assets/a.css'],
    )
})

test('the bundle check fails on each kind of web-only content', async () => {
    assert.deepEqual(await problemsOf(await copyDist('clean')), [])
    const tamper = async (name, change, expected, options) => {
        const directory = await copyDist(name)
        await change(directory)
        const problems = await problemsOf(directory, options)
        assert.ok(
            problems.some((problem) => expected.test(problem)),
            `${name}: ${problems.join('; ') || 'no problem'}`,
        )
        assert.equal(
            problems.some((problem) => /tempo-detect/.test(problem)),
            false,
            `${name}: unexpected tempo-detect problem: ${problems.join('; ')}`,
        )
    }
    const index = (directory) => join(directory, 'index.html')
    const addToIndex = async (directory, text) =>
        writeFile(
            index(directory),
            (await readFile(index(directory), 'utf8')).replace('</head>', `${text}</head>`),
        )

    const cases = [
        tamper('sw', (d) => writeFile(join(d, 'sw.js'), '//'), /service worker/),
        tamper('manifest', (d) => writeFile(join(d, 'app.webmanifest'), '{}'), /manifest/),
        tamper('link', (d) => addToIndex(d, '<link rel="manifest" href="/m.json">'), /manifest/),
        tamper(
            'register',
            (d) =>
                writeFile(
                    join(d, 'assets/sw-register.js'),
                    'navigator.serviceWorker.register("x")',
                ),
            /service worker/,
        ),
        tamper(
            'resource',
            (d) => mkdir(join(d, 'resource')).then(() => writeFile(join(d, 'resource/a'), 'x')),
            /resource\/ exists/,
        ),
        tamper(
            'hash',
            (d) => cp(join(root, 'src/preview/bg.png'), join(d, 'assets/picture-abcdefgh.png')),
            /web-only file bg\.png/,
        ),
        tamper(
            'reference',
            (d) => writeFile(join(d, 'assets/x.js'), 'fetch("https://coconut.sonolus.com")'),
            /reference coconut/,
        ),
        ...[
            ['fetch-source', 'fetch("https://coconut.sonolus.com/next-sekai")'],
            ['fetch-template', 'fetch(`https://coconut.sonolus.com/next-sekai`)'],
            [
                'source-endpoint',
                'const x={source:"https://coconut.sonolus.com/next-sekai/levels/list"}',
            ],
            ['resource-host', 'fetch("https://resources.coconut.sonolus.com/data")'],
            ['other-key', 'const x={othername:"coconut-next-sekai-1"}'],
            [
                'concatenated-source',
                'const x={source:"https://coconut.sonolus.com/next-sekai"+"/levels"}',
            ],
            [
                'interpolated-source',
                'const x={source:`https://coconut.sonolus.com/next-sekai${path}`}',
            ],
            [
                'concatenated-template',
                'const x={source:`https://coconut.sonolus.com/next-sekai`+path}',
            ],
        ].map(([name, text]) =>
            tamper(
                name,
                (directory) => writeFile(join(directory, 'assets/x.js'), text),
                /reference coconut/,
            ),
        ),
        tamper('og', (d) => addToIndex(d, '<meta property="og:image" content="x">'), /og:image/),
        tamper(
            'theme',
            (d) => addToIndex(d, '<script src="/theme.js"></script>'),
            /theme\.js, which is missing/,
        ),
        tamper('missing', (d) => rm(join(d, 'builtin/skin.scp')), /builtin\/skin\.scp is missing/),
        tamper(
            'lock',
            async (d) => writeFile(join(d, 'builtin/skin.scp'), 'changed'),
            /does not match builtin-assets\.lock\.json/,
        ),
        tamper('cc0', (d) => rm(join(d, 'notices/builtin-assets-CC0.txt')), /CC0/),
        tamper(
            'rten-notice',
            (d) => writeFile(join(d, 'notices/rten-MIT-Apache-2.0.txt'), 'changed'),
            /rten-MIT-Apache-2\.0\.txt/,
        ),
        tamper(
            'brotli-notice',
            (d) => writeFile(join(d, 'notices/Brotli-MIT.txt'), 'changed'),
            /Brotli-MIT\.txt/,
        ),
        tamper(
            'credit',
            (d) => writeFile(join(d, 'THIRD_PARTY_NOTICES.txt'), 'nothing'),
            /Font Awesome credit/,
        ),
    ]
    if (!existsSync(join(root, 'src-tauri/Cargo.lock')))
        cases.push(tamper('full', async () => undefined, /Cargo\.lock is missing/, { full: true }))
    await Promise.all(cases)
})

test('a crate counts as named only by its whole name', () => {
    const notices = 'catalog 1.0\nserde_json 1.0.1\nlog-surgeon\nurl 2.5.0\n'
    assert.equal(mentionsCrate(notices, 'log'), false)
    assert.equal(mentionsCrate(notices, 'serde'), false)
    assert.equal(mentionsCrate(notices, 'cat'), false)
    assert.equal(mentionsCrate(notices, 'serde_json'), true)
    assert.equal(mentionsCrate(notices, 'url'), true)
    assert.equal(mentionsCrate('a.b 1', 'a.b'), true)
    assert.equal(mentionsCrate('axb 1', 'a.b'), false)
})
