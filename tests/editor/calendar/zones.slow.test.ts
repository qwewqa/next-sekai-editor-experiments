import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveZone } from '../../../src/calendar/calendar'
import { allowed, createTracker, names, sampledYears, scan, type Breach } from './zonesScan'

test('no zone steps its keys back or leaves its hour (sampled 2011–2040)', () => {
    const breaches: Breach[] = []
    const looked = createTracker()
    const years = sampledYears()
    for (const name of [...names, 'UTC'])
        breaches.push(
            ...scan(resolveZone(name), years, looked).filter((breach) => !allowed(breach)),
        )
    assert.deepEqual(breaches.slice(0, 5), [])
    assert.ok(looked.windows > 3000, `${looked.windows} windows`)
    assert.ok(looked.zones.size > 150, `${looked.zones.size} zones moved`)
})
