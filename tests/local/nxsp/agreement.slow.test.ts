import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
    checker,
    expectedByPlan,
    hasUv,
    openedBy,
    parseSavedAt,
    probe,
    probes,
    project,
    readNxsp,
    savedAtCases,
    type Loose,
    type Opened,
} from './agreementProbes'

// Full reader vs independent Python checker agreement across every probe (including 200k-entry and
// over-cap files). On CI `uv` is installed and required, so missing Python fails instead of skipping.

const skipWithoutUv = !hasUv && !process.env.CI

test('the reader and the checker open every probe alike', { skip: skipWithoutUv }, async () => {
    assert.ok(hasUv, 'uv/python is required in CI for .nxsp cross-checker agreement')
    const dir = mkdtempSync(join(tmpdir(), 'nxsp-agree-'))
    try {
        const all = await probes({ includeHeavy: true })
        const paths: string[] = []
        for (const [name, bytes] of Object.entries(all)) {
            const path = join(dir, `${name}.nxsp`)
            writeFileSync(path, bytes)
            paths.push(path)
        }
        const read = checker('--read', ...paths)
        assert.equal(read.status, 0, `${read.stdout}${read.stderr}`)
        const lines = read.stdout
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Loose)
        const strict = checker(...paths).stdout
        for (const [i, [name, bytes]] of Object.entries(all).entries()) {
            const js = await openedBy(bytes)
            const line = lines[i] ?? {}
            const py: Opened = {
                kind: line.kind,
                open: line.open,
                reasons: [
                    ...new Set((line.report as [string, string][]).map(([reason]) => reason)),
                ].sort(),
            }
            assert.deepEqual(py, js, `${name}: ${JSON.stringify(line.report)}`)
            const planned = expectedByPlan[name]
            if (planned) assert.deepEqual(js, planned, `${name} by the format`)
            if (strict.includes(`ok ${paths[i] ?? ''}`))
                assert.deepEqual([js.kind, js.open], ['nxsp', 'full'], name)
        }
        const outcomes = new Set(lines.map((line) => `${line.kind} ${line.open}`))
        for (const outcome of ['nxsp full', 'nxsp partial', 'unreadable null', 'not-project null'])
            assert.ok(outcomes.has(outcome), outcome)
        for (const name of [
            'noop',
            'notecount-absent',
            'root-float',
            'big',
            'segmented',
            'segment-stored',
            'bpm-zero',
            'version-float',
        ])
            assert.match(strict, new RegExp(`ok .*${name}\\.nxsp`), name)
        for (const name of [
            'version-true',
            'manifest-version-true',
            'ancestor-empty',
            'parent-empty',
            'time-float',
            'cold-chunk',
            'two-values-bool',
        ])
            assert.match(strict, new RegExp(`FAIL .*${name}\\.nxsp`), name)
        assert.match(
            strict,
            /FAIL .*history-cap\.nxsp: history: the manifest and segments are over their cap/,
        )
        assert.doesNotMatch(strict, /Error:/)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test(
    'savedAt reads the same in the reader and the checker: RFC 3339 only, else absent',
    { skip: skipWithoutUv },
    async () => {
        assert.ok(hasUv, 'uv/python is required in CI for .nxsp cross-checker agreement')
        const dir = mkdtempSync(join(tmpdir(), 'nxsp-saved-'))
        try {
            const paths: string[] = []
            for (const [i, [savedAt]] of savedAtCases.entries()) {
                const path = join(dir, `${i}.nxsp`)
                writeFileSync(path, await probe(project((p) => (p.revision.savedAt = savedAt))))
                paths.push(path)
            }
            const read = checker('--read', ...paths)
            assert.equal(read.status, 0, `${read.stdout}${read.stderr}`)
            const lines = read.stdout
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as Loose)
            for (const [i, [savedAt, millis]] of savedAtCases.entries()) {
                const js = await readNxsp(new Uint8Array(readFileSync(paths[i] as string)))
                assert.equal(js.kind, 'nxsp')
                const label = JSON.stringify(savedAt)
                assert.equal(js.kind === 'nxsp' ? js.open : '', 'full', label)
                assert.equal(lines[i]?.open, 'full', label)
                assert.equal(parseSavedAt(savedAt) ?? null, millis, label)
                const kept = js.kind === 'nxsp' ? js.project?.revision?.savedAt : undefined
                assert.equal(kept === undefined ? null : parseSavedAt(kept), millis, label)
                assert.equal(lines[i]?.savedAt ?? null, parseSavedAt(savedAt) ?? null, label)
            }
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    },
)
