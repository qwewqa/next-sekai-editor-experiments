import assert from 'node:assert/strict'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { gateTag } from '../../scripts/analytics.mjs'
import { injectPolicy, webPolicy } from '../../scripts/csp.mjs'
import {
    builtinFiles,
    builtinTypes,
    checkRelease,
    landingCssLimit,
    lyonNoticeFiles,
    sha256,
    stageReleasePublic,
    staticFiles,
    writeReleaseManifest,
} from '../../scripts/release-utils.mjs'
import { applyTestSite } from '../../scripts/site.mjs'
import {
    builtinRelease,
    indexPage,
    metadata,
    page,
    releaseFixture,
    root,
    temporary,
    withPolicy,
    write,
} from './releaseFixture.mjs'

test('staging includes site notices without reading local preview packages', async (t) => {
    const directory = await temporary(t)
    await stageReleasePublic(root, directory)
    for (const file of lyonNoticeFiles)
        assert.deepEqual(
            await readFile(join(directory, file)),
            await readFile(join(root, 'public', file)),
        )
    await assert.rejects(readFile(join(directory, 'resource/skin.scp')), {
        code: 'ENOENT',
    })
    const notices = await readFile(join(directory, 'THIRD_PARTY_NOTICES.txt'), 'utf8')
    assert.match(notices, /@breezystack\/lamejs 1\.2\.7/)
    assert.match(notices, /Corresponding source archive:/)
    assert.match(notices, /pixi\.js 8\.22\.0/)
    assert.match(notices, /PixiJS 8\.22\.0 includes one checked source patch:/)
    assert.ok(
        notices.includes(
            (await readFile(join(root, 'node_modules/pixi.js/LICENSE'), 'utf8')).trim(),
        ),
        'The complete installed Pixi MIT license must be distributed',
    )
    assert.match(notices, /@pixi\/colord 2\.9\.6/)
    assert.match(notices, /Copyright \(c\) 2020 Vlad Shilov/)
    assert.doesNotMatch(notices, /canvaskit-wasm/)
    const tessellatorNotice = await readFile(join(directory, 'notices/libtess.txt'), 'utf8')
    assert.ok(
        tessellatorNotice.includes(
            await readFile(join(root, 'src/rendering/vendor/libtess.LICENSE'), 'utf8'),
        ),
        'The complete vendored SGI license must be distributed',
    )
    assert.match(tessellatorNotice, /Copyright 2015, Google Inc\./)
    const colorNotice = await readFile(join(directory, 'notices/pixi-colord.txt'), 'utf8')
    assert.ok(notices.includes(colorNotice.trim()))
    assert.match(colorNotice, /5344fbf77b736f81cd33c21050021bc09bc9dd1d/)
    assert.match(
        await readFile(join(directory, 'notices/LGPL-3.0.txt'), 'utf8'),
        /GNU LESSER GENERAL PUBLIC LICENSE/,
    )
    assert.match(
        await readFile(join(directory, 'notices/AGPL-3.0-or-later.txt'), 'utf8'),
        /GNU AFFERO GENERAL PUBLIC LICENSE/,
    )
    assert.equal(
        await readFile(join(directory, 'LICENSE.txt'), 'utf8'),
        await readFile(join(root, 'LICENSE.txt'), 'utf8'),
    )
    assert.equal(
        await readFile(join(directory, 'notices/tempo-detect-AGPL-3.0.txt'), 'utf8'),
        await readFile(join(root, 'src/tempoDetect/LICENSE.txt'), 'utf8'),
    )
    assert.match(
        await readFile(join(directory, 'notices/rten-MIT-Apache-2.0.txt'), 'utf8'),
        /rten-onnx 0\.27\.0/,
    )
    assert.match(notices, /2026 Kyle Chang/)
    assert.match(notices, /AGPL-3\.0-or-later/)
    assert.match(notices, /notices\/AGPL-3\.0-or-later\.txt/)
    assert.match(notices, /notices\/tempo-detect-AGPL-3\.0\.txt/)
})

test('artifact verification detects file tampering and unexpected files', async (t) => {
    const { directory } = await releaseFixture(t)
    await checkRelease(directory, metadata)
    await write(directory, 'assets/index-12345678.js', 'changed')
    await assert.rejects(checkRelease(directory), /file integrity failed/)
    await write(directory, 'assets/index-12345678.js', 'console.log("release")')
    await write(directory, 'resource/next-sekai-resources.scp', 'unintended media')
    await assert.rejects(checkRelease(directory), /Unexpected release file/)
})

test('a release without one of the locked preview packages fails', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    for (const missing of assets) {
        const rest = assets.filter((asset) => asset !== missing)
        await rm(join(directory, missing.file))
        await assert.rejects(
            writeReleaseManifest(directory, metadata, rest),
            new RegExp(`Missing preview package: ${missing.file.replace('.', '[.]')}`),
        )
        await write(directory, missing.file, `test ${missing.file} package`)
    }
})

test('a production bundle names no test key but the three live ones', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const bundle = 'assets/index-12345678.js'
    const keys = 'get("nse.test.version","nse.test.storage","nse.test.startBlank")'
    await write(directory, bundle, keys)
    await writeReleaseManifest(directory, metadata, assets)
    await checkRelease(directory)
    await write(directory, bundle, `${keys};get("nse.test.platform")`)
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /gated key nse\.test\.platform/)
    await write(directory, 'index.html', withPolicy(applyTestSite(indexPage)))
    await writeReleaseManifest(directory, { ...metadata, site: 'test' }, assets)
    await checkRelease(directory)
})

test('a build with a usage statistics target names it, in its policy and its one client', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const analytics = {
        origin: 'https://stats.nse-services.qwewqa.dev',
        website: '11111111-2222-3333-4444-555555555555',
    }
    const withTarget = { ...metadata, analytics }
    const policy = (html) => injectPolicy(html, (scripts) => webPolicy(scripts, analytics.origin))
    const client = `fetch("${analytics.origin}/api/batch")`
    const tagged = (tag = gateTag(analytics, 'production')) =>
        indexPage.replace('</head>', `${tag}</head>`)
    const build = async ({ index = client, origin = analytics.origin, pages = true } = {}) => {
        if (pages) {
            await write(directory, 'index.html', policy(tagged()))
            await write(directory, 'privacy/index.html', policy(page))
            await write(directory, 'terms/index.html', policy(page))
        }
        await write(directory, 'assets/index-12345678.js', `site("${analytics.website}")`)
        await write(directory, 'assets/client-12345678.js', index.replace(analytics.origin, origin))
        await writeReleaseManifest(directory, withTarget, assets)
    }
    await build()
    await checkRelease(directory, { analytics })
    await assert.rejects(
        checkRelease(directory, { analytics: { ...analytics, website: 'another' } }),
        /metadata mismatch: analytics/,
    )
    await assert.rejects(checkRelease(directory, { analytics: null }), /metadata mismatch/)
    await build({ origin: 'https://elsewhere.example' })
    await assert.rejects(checkRelease(directory), /does not name its analytics target/)
    await build()
    await write(directory, 'index.html', policy(indexPage))
    await assert.rejects(checkRelease(directory), /does not tag the gate/)
    await write(
        directory,
        'index.html',
        policy(tagged(gateTag({ ...analytics, website: 'x' }, 'production'))),
    )
    await assert.rejects(checkRelease(directory), /does not tag the gate/)
    await build({ pages: false })
    await write(directory, 'index.html', withPolicy(indexPage))
    await writeReleaseManifest(directory, withTarget, assets)
    await assert.rejects(checkRelease(directory), /Content Security Policy differs/)
    await build({ index: `${client};${client}` })
    await write(directory, 'assets/second-12345678.js', client)
    await writeReleaseManifest(directory, withTarget, assets)
    await assert.rejects(checkRelease(directory), /exactly one analytics client/)
    await writeReleaseManifest(
        directory,
        { ...withTarget, analytics: { origin: 'http://x' } },
        assets,
    )
    await assert.rejects(checkRelease(directory), /Invalid release metadata/)
})

test('a build without a target has no usage statistics client or gate tag', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await write(
        directory,
        'index.html',
        withPolicy(
            indexPage.replace(
                '</head>',
                `${gateTag({ origin: 'https://x', website: 'w' }, 'production')}</head>`,
            ),
        ),
    )
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /without analytics tags its page/)
    await write(directory, 'index.html', withPolicy(indexPage))
    // The gate names the path in every build, and is not a client.
    await write(directory, 'gate.js', 'sendBeacon(origin + "/api/batch")')
    await writeReleaseManifest(directory, metadata, assets)
    await checkRelease(directory)
    await write(directory, 'assets/client-12345678.js', 'fetch("https://x/api/batch")')
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(
        checkRelease(directory),
        /without analytics contains its client: assets.client-12345678.js/,
    )
})

test('an extra hashed bundle still fails when it was not recorded by the build', async (t) => {
    const { directory } = await releaseFixture(t)
    await write(directory, 'assets/unexpected-12345678.js', 'unrecorded')
    await assert.rejects(checkRelease(directory), /file inventory differs/)
})

test('obsolete WebAssembly renderer assets cannot enter a Pixi release', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const path = 'assets/canvaskit-12345678.wasm'
    const bytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])
    await write(directory, path, bytes)
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Unexpected release file/,
    )
})

test('package hashes detect replacements even when the file inventory is recomputed', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await write(directory, 'resource/skin.scp', 'replacement package')
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /Preview asset integrity failed/)
})

test('release identity must match the expected checkout and version', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await assert.rejects(
        checkRelease(directory, { commit: 'b'.repeat(40) }),
        /metadata mismatch: commit/,
    )
    await assert.rejects(
        checkRelease(directory, { version: '2.0.0' }),
        /metadata mismatch: version/,
    )
    await writeReleaseManifest(directory, { ...metadata, sourceDirty: true }, assets)
    await assert.rejects(
        checkRelease(directory, { sourceDirty: false }),
        /metadata mismatch: sourceDirty/,
    )
})

test('missing notices or required packages prevent producing a release manifest', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await rm(join(directory, 'notices/LGPL-3.0.txt'))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Missing release file: notices\/LGPL-3.0.txt/,
    )
})

test('the vendored tessellator notice is required in the release manifest', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await rm(join(directory, 'notices/libtess.txt'))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Missing release file: notices\/libtess.txt/,
    )
})

test('Lyon notice inventory and exact kernel remain required when hashes are recomputed', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const file = lyonNoticeFiles[1]
    await write(directory, file, 'replaced notice')
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Lyon release notice differs/,
    )
    await write(directory, file, await readFile(join(root, 'public', file)))
    await write(directory, 'assets/lyon-12345678.wasm', new Uint8Array([0, 97, 115, 109]))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Lyon release binary differs/,
    )
})

test('the version in the manifest follows the tag rule', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const check = async (change) => {
        await writeReleaseManifest(directory, { ...metadata, ...change }, assets)
        return checkRelease(directory)
    }
    await check({ atTag: true, appVersion: '1.0.0-test' })
    await check({ appVersion: '1.0.0-test' })
    await assert.rejects(check({ atTag: true }), /Invalid release metadata/)
    await assert.rejects(check({ appVersion: '1.0.0-test+bbbbbbbb' }), /Invalid release metadata/)
    await assert.rejects(check({ atTag: undefined }), /Invalid release metadata/)
    await assert.rejects(check({ site: 'staging' }), /Invalid release metadata/)
})

test('the expected version, tag state and site must match the manifest', async (t) => {
    const { directory } = await releaseFixture(t)
    await checkRelease(directory, {
        appVersion: metadata.appVersion,
        atTag: false,
        site: 'production',
    })
    await assert.rejects(checkRelease(directory, { atTag: true }), /metadata mismatch: atTag/)
    await assert.rejects(
        checkRelease(directory, { appVersion: '1.0.0-test' }),
        /mismatch: appVersion/,
    )
    await assert.rejects(checkRelease(directory, { site: 'test' }), /metadata mismatch: site/)
})

test('every page carries the web policy as its first head child, hashing its inline scripts', async (t) => {
    const policy = withPolicy(page)
    const meta = policy.slice(policy.indexOf('<meta http-equiv'), policy.indexOf('/>') + 2)
    const { directory, assets } = await releaseFixture(t)
    const cases = {
        'an unhashed inline script': policy.replace('<title>', '<script>alert(1)</script><title>'),
        'no policy': page,
        'a policy after other tags': page.replace('</title>', '</title>' + meta),
        'a changed policy': policy.replace("'none'", "'self'"),
    }
    for (const [name, html] of Object.entries(cases))
        await t.test(name, async () => {
            await write(directory, 'index.html', html)
            await writeReleaseManifest(directory, metadata, assets)
            await assert.rejects(checkRelease(directory), /Content Security Policy differs/)
        })
})

for (const name of ['privacy', 'terms'])
    test(`the ${name} page is a required entry with the web policy and its own hashed scripts`, async (t) => {
        const file = `${name}/index.html`
        const { directory, assets } = await releaseFixture(t)
        await checkRelease(directory, metadata)
        await rm(join(directory, file))
        await assert.rejects(
            writeReleaseManifest(directory, metadata, assets),
            new RegExp(`Missing release file: ${name}/index\\.html`),
        )
        await write(directory, file, page)
        await writeReleaseManifest(directory, metadata, assets)
        await assert.rejects(
            checkRelease(directory),
            new RegExp(`Content Security Policy differs.*${name}`),
        )
        await write(
            directory,
            file,
            withPolicy(page).replace('<title>', '<script>alert(1)</script><title>'),
        )
        await writeReleaseManifest(directory, metadata, assets)
        await assert.rejects(
            checkRelease(directory),
            new RegExp(`Content Security Policy differs.*${name}`),
        )
    })

test('gate.js is staged as it is in public/, and the release must hold it', async (t) => {
    const staged = await temporary(t)
    await stageReleasePublic(root, staged)
    assert.deepEqual(
        await readFile(join(staged, 'gate.js')),
        await readFile(join(root, 'public/gate.js')),
    )
    assert.ok(staticFiles.includes('gate.js'))
    const { directory, assets } = await releaseFixture(t)
    await rm(join(directory, 'gate.js'))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Missing release file: gate.js/,
    )
})

test('index.html must load gate.js, a classic script, before the bundle', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const bundle = '<script type="module" src="/assets/index-12345678.js"></script>'
    const gate = '<script src="/gate.js"></script>'
    const cases = {
        'no gate': indexPage.replace(gate, ''),
        'the gate after the bundle': indexPage
            .replace(gate, '')
            .replace('</body>', gate + '</body>'),
        'a deferred gate': indexPage.replace(gate, '<script defer src="/gate.js"></script>'),
        'no bundle': indexPage.replace(bundle, ''),
    }
    for (const [name, html] of Object.entries(cases))
        await t.test(name, async () => {
            await write(directory, 'index.html', withPolicy(html))
            await writeReleaseManifest(directory, metadata, assets)
            await assert.rejects(checkRelease(directory), /does not load gate.js before the bundle/)
        })
    await write(directory, 'index.html', withPolicy(indexPage))
    await writeReleaseManifest(directory, metadata, assets)
    await checkRelease(directory, metadata)
})

test("a release fails when the editor's stylesheet lacks the layout utilities", async (t) => {
    const { directory, assets } = await releaseFixture(t)
    // The stylesheet Tailwind generates from the landing pages' content alone.
    await write(directory, 'assets/index-12345678.css', '.flex{display:flex}.fixed{position:fixed}')
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /stylesheet lacks \.absolute and \.size-full$/)
})

test("a release fails when a landing page's stylesheet is over its budget", async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const linked = page.replace(
        '</head>',
        '<link rel="stylesheet" crossorigin href="/assets/landing-12345678.css"></head>',
    )
    await write(directory, 'privacy/index.html', withPolicy(linked))
    await write(directory, 'assets/landing-12345678.css', 'a'.repeat(landingCssLimit))
    await writeReleaseManifest(directory, metadata, assets)
    await checkRelease(directory)
    await write(directory, 'assets/landing-12345678.css', 'a'.repeat(landingCssLimit + 1))
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(
        checkRelease(directory),
        /privacy\/index\.html links 28001 bytes of CSS, over the 28000 byte budget/,
    )
})

test('the test site build must be the one that is marked as such', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    const testMetadata = { ...metadata, site: 'test' }
    await writeReleaseManifest(directory, testMetadata, assets)
    await assert.rejects(checkRelease(directory), /index.html does not match the site: test/)
    await write(directory, 'index.html', withPolicy(applyTestSite(indexPage)))
    await writeReleaseManifest(directory, testMetadata, assets)
    await checkRelease(directory, { site: 'test' })
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /index.html does not match the site: production/)
})

test("the apps' bridge cannot be in a web release", async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await write(directory, 'assets/index-12345678.js', 'window.__TAURI_INTERNALS__.invoke()')
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /__TAURI_INTERNALS__: assets\/index-12345678.js/)
})

test('the dev-only sample seeder cannot be in a web release', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await write(directory, 'assets/index-12345678.js', 'url.searchParams.get("seedSample")')
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /seedSample: assets\/index-12345678.js/)
})

test('the dev-only handle probe cannot be in a web release', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await write(directory, 'assets/index-12345678.js', 'document.title = "nse-handle-probe"')
    await writeReleaseManifest(directory, metadata, assets)
    await assert.rejects(checkRelease(directory), /nse-handle-probe: assets.index-12345678.js/)
})

test('every file in public/ is staged by the release build, except the preview packages', async (t) => {
    const directory = await temporary(t)
    await stageReleasePublic(root, directory)
    const walk = async (folder = '') => {
        const files = []
        for (const entry of await readdir(join(root, 'public', folder), { withFileTypes: true }))
            files.push(
                ...(entry.isDirectory()
                    ? await walk(`${folder}${entry.name}/`)
                    : [folder + entry.name]),
            )
        return files
    }
    for (const file of (await walk()).filter((file) => !file.startsWith('resource/')))
        assert.ok((await readFile(join(directory, file))).length > 0, `${file} must be staged`)
})

test('staging puts the four Built-in packages and their static server in the release', async (t) => {
    const directory = await temporary(t)
    await stageReleasePublic(root, directory)
    for (const file of builtinFiles)
        assert.deepEqual(
            await readFile(join(directory, file)),
            await readFile(join(root, 'public', file)),
        )
    // The server folder is the packages' entries, byte for byte, and one merged sonolus/info.
    for (const [file, bytes] of await builtinRelease())
        assert.deepEqual(await readFile(join(directory, file)), bytes, file)
    const info = JSON.parse(await readFile(join(directory, 'builtin-server/sonolus/info'), 'utf8'))
    assert.equal(info.title, 'Built-in Items')
    assert.deepEqual(
        info.buttons.map((button) => button.type),
        builtinTypes,
    )
    for (const category of ['skins', 'particles', 'backgrounds', 'effects']) {
        const list = JSON.parse(
            await readFile(join(directory, `builtin-server/sonolus/${category}/list`), 'utf8'),
        )
        assert.equal(list.pageCount, 1)
        assert.equal(list.items.length, 1)
        assert.equal(list.items[0].name, 'nse-builtin')
        await readFile(join(directory, `builtin-server/sonolus/${category}/nse-builtin`))
        // Each resource the item names is in the server's repository.
        for (const [key, value] of Object.entries(list.items[0]))
            if (value && typeof value === 'object' && 'url' in value && key !== 'author')
                await readFile(join(directory, 'builtin-server', value.url))
    }
    // Nothing else is written there.
    const walk = async (folder) => {
        const files = []
        for (const entry of await readdir(join(directory, folder), { withFileTypes: true }))
            files.push(
                ...(entry.isDirectory()
                    ? await walk(`${folder}/${entry.name}`)
                    : [`${folder}/${entry.name}`]),
            )
        return files
    }
    assert.deepEqual(
        (await walk('builtin-server')).sort(),
        [...(await builtinRelease()).keys()]
            .filter((file) => file.startsWith('builtin-server/'))
            .sort(),
    )
})

test('the release must hold the locked Built-in packages and exactly their server folder', async (t) => {
    const { directory, assets } = await releaseFixture(t)
    await checkRelease(directory, metadata)

    // A package other than the locked one, even with the manifest recomputed.
    const skin = await readFile(join(directory, 'builtin/skin.scp'))
    await rm(join(directory, 'builtin/skin.scp'))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Missing release file: builtin\/skin\.scp/,
    )
    await write(directory, 'builtin/skin.scp', skin)
    await write(directory, 'builtin/skin.scp', Buffer.concat([skin, Buffer.from('x')]))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Built-in package differs from builtin-assets\.lock\.json: builtin\/skin\.scp/,
    )
    await write(directory, 'builtin/skin.scp', skin)

    // A server file that is not what the packages unpack to.
    const list = 'builtin-server/sonolus/skins/list'
    const original = await readFile(join(directory, list))
    await write(directory, list, 'changed')
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Built-in server file differs from the packages: builtin-server\/sonolus\/skins\/list/,
    )
    await write(directory, list, original)

    // A missing one, and an extra one under the allowed pattern.
    await rm(join(directory, 'builtin-server/sonolus/info'))
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Missing release file: builtin-server\/sonolus\/info/,
    )
    await write(
        directory,
        'builtin-server/sonolus/info',
        (await builtinRelease()).get('builtin-server/sonolus/info'),
    )
    await write(directory, `builtin-server/sonolus/repository/${'a'.repeat(40)}`, 'extra')
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Unexpected release file: builtin-server\/sonolus\/repository/,
    )
    await rm(join(directory, `builtin-server/sonolus/repository/${'a'.repeat(40)}`))

    // Anything else in the folders is refused by name.
    await write(directory, 'builtin/extra.scp', 'extra')
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Unexpected release file/,
    )
    await rm(join(directory, 'builtin/extra.scp'))
    await write(directory, 'builtin-server/sonolus/other', 'extra')
    await assert.rejects(
        writeReleaseManifest(directory, metadata, assets),
        /Unexpected release file/,
    )
    await rm(join(directory, 'builtin-server/sonolus/other'))

    await writeReleaseManifest(directory, metadata, assets)
    await checkRelease(directory, metadata)
})

// Adds a file kept from an earlier build: on disk, and listed in the manifest's retained files.
async function retain(directory, file, content, hash = sha256(Buffer.from(content))) {
    await write(directory, file, content)
    const path = join(directory, 'release-manifest.json')
    const manifest = JSON.parse(await readFile(path, 'utf8'))
    manifest.retained = { ...manifest.retained, [file]: hash }
    await writeFile(path, JSON.stringify(manifest, null, 2) + '\n')
}

test('files kept from earlier builds are checked with the release, apart from its current files', async (t) => {
    const { directory } = await releaseFixture(t)
    await retain(directory, 'assets/HistoryPanel-Ab12Cd34.js', 'console.log("old")')
    // An older Lyon kernel and an older usage statistics client are not the current build's.
    await retain(directory, 'assets/lyon-87654321.wasm', 'old kernel')
    await retain(directory, 'assets/client-Ef56Gh78.js', 'fetch("/api/batch")')
    await checkRelease(directory, metadata)
})

test('a kept file must be on disk, unchanged, a hashed asset, and not current', async (t) => {
    const cases = [
        [
            'a kept file missing from disk',
            async (directory) => {
                await retain(directory, 'assets/gone-Ab12Cd34.js', 'x')
                await rm(join(directory, 'assets/gone-Ab12Cd34.js'))
            },
            /inventory differs/,
        ],
        [
            'a kept file with other bytes',
            (directory) =>
                retain(directory, 'assets/old-Ab12Cd34.js', 'x', sha256(Buffer.from('y'))),
            /integrity failed: assets\/old-Ab12Cd34\.js/,
        ],
        [
            'a kept file that is not a hashed asset',
            (directory) => retain(directory, 'resource/old.scp', 'x'),
            /Invalid retained file: resource\/old\.scp/,
        ],
        [
            'a kept file that is also current',
            (directory) => retain(directory, 'assets/index-12345678.js', 'console.log("release")'),
            /also current/,
        ],
        [
            'a second current Lyon kernel',
            (directory) => write(directory, 'assets/lyon-87654321.wasm', 'old kernel'),
            /exactly one Lyon kernel/,
        ],
    ]
    for (const [name, change, error] of cases) {
        const { directory } = await releaseFixture(t)
        await change(directory)
        await assert.rejects(checkRelease(directory), error, name)
    }
})

test('a release over the Pages size limit fails and says how much is kept', async (t) => {
    const { directory } = await releaseFixture(t)
    await retain(directory, 'assets/big-Ab12Cd34.js', 'x'.repeat(3_000_000))
    await checkRelease(directory, {}, 40_000_000)
    await assert.rejects(
        checkRelease(directory, {}, 28_000_000),
        /The site is \d+ MB, over the 28 MB Pages limit: \d+ MB current, 3 MB kept from earlier builds/,
    )
})
