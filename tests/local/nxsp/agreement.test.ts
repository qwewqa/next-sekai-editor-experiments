import assert from 'node:assert/strict'
import test from 'node:test'
import { expectedByPlan, openedBy, parseSavedAt, probes, savedAtCases } from './agreementProbes'

// Fast reader-only format checks against the expected outcomes; the full Python cross-checker
// (including the 200,000-entry and over-cap probes) runs in `agreement.slow.test.ts`.

test('the reader opens every planned probe with the expected format outcome', async () => {
    const all = await probes({ includeHeavy: false })
    const outcomes = new Set<string>()
    for (const [name, bytes] of Object.entries(all)) {
        const js = await openedBy(bytes)
        outcomes.add(`${js.kind} ${js.open}`)
        const planned = expectedByPlan[name]
        if (planned) assert.deepEqual(js, planned, `${name} by the format`)
    }
    for (const outcome of ['nxsp full', 'nxsp partial', 'unreadable null', 'not-project null'])
        assert.ok(outcomes.has(outcome), outcome)
})

test('savedAt parses RFC 3339 timestamps only, else absent', () => {
    for (const [savedAt, millis] of savedAtCases)
        assert.equal(parseSavedAt(savedAt) ?? null, millis, JSON.stringify(savedAt))
})
