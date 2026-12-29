import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { callSites } from './peekCallSites'

const root = new URL('../../', import.meta.url)

const sources = readdirSync(new URL('src/', root), { recursive: true, encoding: 'utf8' })
    .map((path) => `src/${path.replaceAll('\\', '/')}`)
    .filter((path) => /\.(ts|vue)$/.test(path))
    .map((path) => ({ path, source: readFileSync(new URL(path, root), 'utf8') }))

const count = (source: string, pattern: RegExp) => source.match(pattern)?.length ?? 0

test('commands run only through runCommand', () => {
    const callers = sources
        .filter(({ source }) => source.includes('.execute('))
        .map(({ path }) => path)
    assert.deepEqual(callers, ['src/editor/commands/runCommand.ts'])
})

test('every direct pushState and replaceState call site is listed with its gate', () => {
    const found = Object.fromEntries(
        sources.flatMap(({ path, source }) => {
            const push = count(source, /\bpushState\(/g)
            const replace = count(source, /\breplaceState\(/g)
            return push || replace ? [[path, { push, replace }]] : []
        }),
    )
    const listed = Object.fromEntries(
        Object.entries(callSites).map(([path, { push, replace }]) => [path, { push, replace }]),
    )
    assert.deepEqual(found, listed)
})
