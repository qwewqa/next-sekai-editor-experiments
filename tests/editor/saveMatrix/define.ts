import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cells, runCell } from './matrix'

// If listing owners fails, an old binding or Export target can survive a Save (R8).
const ownerPaths = [
    'save-first',
    'save-as',
    'save-as/reloaded',
    'save-as/ahead',
    'separate',
    'notfound-saveas',
]

export const defineMatrix = (pathIds: string[]) => {
    const known: string[] = []
    test(`fault matrix: ${pathIds.join(', ')}`, async () => {
        const covered = new Set<string>()
        const unexpected: string[] = []
        for (const { path, pick, fault } of cells()) {
            if (!pathIds.includes(path.id)) continue
            const { violations } = await runCell(path, pick, fault)
            covered.add(path.id)
            for (const { invariant, detail } of violations) {
                const message = `${path.id} / ${pick} / ${fault.id}: ${invariant}: ${detail}`
                if (
                    invariant === 'I9' &&
                    fault.id === 'owners-unread' &&
                    ownerPaths.includes(path.id) &&
                    (pick === 'other' || pick === 'target') &&
                    /is bound to chain-other and chain-own|is chain-target's Export target/.test(
                        detail,
                    )
                )
                    known.push(message)
                else unexpected.push(message)
            }
        }
        assert.ok(covered.size > 0)
        assert.deepEqual(covered, new Set(pathIds))
        assert.deepEqual(unexpected, [])
    })

    if (pathIds.some((path) => ownerPaths.includes(path)))
        test(
            'R8-owners: stale bindings when listing owners fails',
            { todo: 'an accepted residual' },
            (t) => {
                for (const line of known) t.diagnostic(line)
                assert.ok(known.length > 0, 'R8-owners no longer occurs in any cell here')
            },
        )
}
