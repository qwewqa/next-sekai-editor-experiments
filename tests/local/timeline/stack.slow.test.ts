import test from 'node:test'
import { checkSingleBlockRewrites } from './stackChecks'

test("a 20,000-step stack's flush rewrites only the block it touches", async () => {
    await checkSingleBlockRewrites(20_000)
})
