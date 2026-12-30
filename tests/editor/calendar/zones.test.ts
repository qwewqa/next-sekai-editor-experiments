import assert from 'node:assert/strict'
import test from 'node:test'
import { dayKey, hourKey, nextBoundary, resolveZone } from '../../../src/calendar/calendar'
import { HOUR, MINUTE, allowed, createTracker, names, range, scan, type Breach } from './zonesScan'

test('no zone steps its keys back or leaves its hour (representative years 2016, 2026, 2027)', () => {
    const breaches: Breach[] = []
    const looked = createTracker()
    const years = [2016, 2026, 2027]
    for (const name of [...names, 'UTC'])
        breaches.push(
            ...scan(resolveZone(name), years, looked).filter((breach) => !allowed(breach)),
        )
    assert.deepEqual(breaches.slice(0, 5), [])
    assert.ok(looked.windows > 700, `${looked.windows} windows`)
    assert.ok(looked.zones.size > 150, `${looked.zones.size} zones moved`)
})

test("the allow-list: Goose Bay, Moncton, St. John's and Casey breach before 2011, and only inside their years", () => {
    const goose = scan(resolveZone('America/Goose_Bay'), range(1987, 2010))
    const moncton = scan(resolveZone('America/Moncton'), range(1993, 2006))
    assert.ok(goose.length > 0, 'Goose Bay does not breach')
    assert.ok(moncton.length > 0, 'Moncton does not breach')
    const stJohns = scan(resolveZone('America/St_Johns'), range(1987, 2010))
    const casey = scan(resolveZone('Antarctica/Casey'), range(2009, 2010))
    assert.ok(stJohns.length > 0, "St. John's does not breach")
    assert.ok(casey.length > 0, 'Casey does not breach')
    for (const breach of [...goose, ...moncton, ...stJohns, ...casey])
        assert.ok(allowed(breach), `${breach.zone} ${breach.time}`)
    assert.deepEqual(scan(resolveZone('America/Goose_Bay'), range(2011, 2030)), [])
    assert.deepEqual(scan(resolveZone('America/Moncton'), range(2007, 2030)), [])
    for (const name of ['America/St_Johns', 'Antarctica/Casey'])
        assert.deepEqual(scan(resolveZone(name), range(2011, 2030)), [], name)
})

test('Samoa skipped December 30, 2011 at midnight', () => {
    const zone = resolveZone('Pacific/Apia')
    const midnight = Date.UTC(2011, 11, 30, 10)
    assert.equal(dayKey(midnight, zone) - dayKey(midnight - 1, zone), 2)
    assert.equal(nextBoundary(midnight - MINUTE, zone), midnight)
    assert.equal(hourKey(midnight, zone), midnight)
})

test('an hour that is not 60 minutes long ends where the clock moves, not an hour on', () => {
    const caracas = resolveZone('America/Caracas')
    const start = Date.UTC(2016, 4, 1, 6, 10) // 02:10 in Caracas
    assert.equal(nextBoundary(start, caracas), Date.UTC(2016, 4, 1, 6, 30))
    assert.equal(hourKey(Date.UTC(2016, 4, 1, 6, 30), caracas), Date.UTC(2016, 4, 1, 6, 30))
    assert.equal(nextBoundary(Date.UTC(2016, 4, 1, 6, 30), caracas), Date.UTC(2016, 4, 1, 7, 0))
    const lordHowe = resolveZone('Australia/Lord_Howe')
    for (let t = Date.UTC(2026, 3, 4, 13); t < Date.UTC(2026, 3, 4, 17); t += 7 * MINUTE) {
        const boundary = nextBoundary(t, lordHowe)
        const current = hourKey(t, lordHowe)
        assert.ok(boundary > t && boundary <= t + HOUR, `after ${t}`)
        assert.notEqual(hourKey(boundary, lordHowe), current)
        assert.equal(hourKey(boundary - 1, lordHowe), current)
    }
})
