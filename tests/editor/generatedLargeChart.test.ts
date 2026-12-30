import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseLevelData } from '../../src/levelData/parse'

const committed = readFileSync('tests/fixtures/generated-large.json', 'utf8')

test('the generated file matches the committed chart', () => {
    const generated = execFileSync(
        process.execPath,
        ['scripts/generate-large-chart.mjs', '--stdout'],
        {
            maxBuffer: 64 * 1024 * 1024,
            encoding: 'utf8',
        },
    )
    assert.equal(generated, committed)
})

// Browser tests import the chart through Open. This test checks the level data directly.
test('the generated chart has valid level data and the expected size', () => {
    const data = parseLevelData(JSON.parse(committed))
    assert.ok(committed.length > 1_200_000 && committed.length < 1_700_000)
    assert.ok(data.entities.length > 3000 && data.entities.length < 4000)
    assert.ok(data.entities.some((entity) => entity.archetype === 'Connector'))
})
