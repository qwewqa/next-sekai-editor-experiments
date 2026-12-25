import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isKnown } from './known'
import { cells, runCell } from './matrix'

// Representative save-matrix cells run against real wall-clock timers (`realtime: true`) to keep
// end-to-end timer integration verified alongside the fast fake-clock matrix.
const REALTIME_CELLS: readonly [path: string, plan: string, fault: string][] = [
    ['save-as', 'own', 'import-running'],
    ['save-as', 'own', 'cancel-build'],
    ['write-back', 'own', 'import-pending-never-starts'],
]

for (const [pathId, planId, faultId] of REALTIME_CELLS) {
    test(`realtime save matrix cell: ${pathId} / ${planId} / ${faultId}`, async () => {
        const match = cells().find(
            (cell) =>
                cell.path.id === pathId && cell.plan.id === planId && cell.fault.id === faultId,
        )
        assert.ok(match, `missing cell ${pathId} / ${planId} / ${faultId}`)
        const result = await runCell(match.path, match.plan, match.fault, { realtime: true })
        const unexpected = result.violations
            .filter((v) => !v.invariant.startsWith('info:') && !isKnown(result, v))
            .map((v) => `${result.id}: ${v.invariant}: ${v.detail}`)
        assert.deepEqual(unexpected, [])
    })
}
