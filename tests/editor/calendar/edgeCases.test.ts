import assert from 'node:assert/strict'
import test from 'node:test'
import {
    TIME_LIMIT,
    clampToDomain,
    dateText,
    dayKey,
    daysBetween,
    hourKey,
    minuteKey,
    nextBoundary,
    resolveZone,
    sameDay,
    sameYear,
    spanKey,
} from '../../../src/calendar/calendar'

type Case = {
    readonly label: string
    readonly tz: string
    readonly t: number
    readonly date: string
    readonly day: number
    readonly hour: number
    readonly minute: number
    readonly next: number
}

// Representative literal edge cases across DST gaps/folds, negative DST, half-hour and 45-minute
// offsets, southern hemisphere transitions, extreme UTC+14/-11 year boundaries, leap days, and
// pre-epoch clamping.
const CASES: readonly Case[] = [
    {
        label: 'UTC epoch',
        tz: 'UTC',
        t: 0,
        date: '1970-01-01',
        day: 0,
        hour: 0,
        minute: 0,
        next: 3_600_000,
    },
    {
        label: 'UTC pre-epoch negative timestamp clamps to epoch',
        tz: 'UTC',
        t: Date.UTC(1969, 11, 31, 23, 30, 15),
        date: '1970-01-01',
        day: 0,
        hour: 0,
        minute: 0,
        next: 3_600_000,
    },
    {
        label: 'UTC negative year -100 clamps to epoch',
        tz: 'UTC',
        t: Date.UTC(-100, 5, 15, 12, 30, 0),
        date: '1970-01-01',
        day: 0,
        hour: 0,
        minute: 0,
        next: 3_600_000,
    },
    {
        label: 'UTC century non-leap 1900-02-28 clamps to epoch',
        tz: 'UTC',
        t: Date.UTC(1900, 1, 28, 23, 45, 0),
        date: '1970-01-01',
        day: 0,
        hour: 0,
        minute: 0,
        next: 3_600_000,
    },
    {
        label: 'UTC century leap 2000-02-29',
        tz: 'UTC',
        t: Date.UTC(2000, 1, 29, 12, 0, 0),
        date: '2000-02-29',
        day: 11_016,
        hour: 951_825_600_000,
        minute: 15_863_760,
        next: 951_829_200_000,
    },
    {
        label: 'UTC leap day 2024-02-29 end of day',
        tz: 'UTC',
        t: Date.UTC(2024, 1, 29, 23, 59, 59),
        date: '2024-02-29',
        day: 19_782,
        hour: 1_709_247_600_000,
        minute: 28_487_519,
        next: 1_709_251_200_000,
    },
    {
        label: 'NY spring-forward gap before 01:59 EST',
        tz: 'America/New_York',
        t: Date.UTC(2026, 2, 8, 6, 59, 0),
        date: '2026-03-08',
        day: 20_520,
        hour: 1_772_949_600_000,
        minute: 29_549_219,
        next: 1_772_953_200_000,
    },
    {
        label: 'NY spring-forward gap after 03:00 EDT',
        tz: 'America/New_York',
        t: Date.UTC(2026, 2, 8, 7, 0, 0),
        date: '2026-03-08',
        day: 20_520,
        hour: 1_772_953_200_000,
        minute: 29_549_220,
        next: 1_772_956_800_000,
    },
    {
        label: 'NY fall-back fold 1st 01:30 EDT',
        tz: 'America/New_York',
        t: Date.UTC(2026, 10, 1, 5, 30, 0),
        date: '2026-11-01',
        day: 20_758,
        hour: 1_793_509_200_000,
        minute: 29_891_850,
        next: 1_793_512_800_000,
    },
    {
        label: 'NY fall-back fold 2nd 01:30 EST',
        tz: 'America/New_York',
        t: Date.UTC(2026, 10, 1, 6, 30, 0),
        date: '2026-11-01',
        day: 20_758,
        hour: 1_793_512_800_000,
        minute: 29_891_910,
        next: 1_793_516_400_000,
    },
    {
        label: 'London spring-forward 00:59 GMT',
        tz: 'Europe/London',
        t: Date.UTC(2026, 2, 29, 0, 59, 0),
        date: '2026-03-29',
        day: 20_541,
        hour: 1_774_742_400_000,
        minute: 29_579_099,
        next: 1_774_746_000_000,
    },
    {
        label: 'London fall-back 1st 01:15 BST',
        tz: 'Europe/London',
        t: Date.UTC(2026, 9, 25, 0, 15, 0),
        date: '2026-10-25',
        day: 20_751,
        hour: 1_792_886_400_000,
        minute: 29_881_455,
        next: 1_792_890_000_000,
    },
    {
        label: 'Dublin negative DST summer',
        tz: 'Europe/Dublin',
        t: Date.UTC(2026, 6, 1, 12, 0, 0),
        date: '2026-07-01',
        day: 20_635,
        hour: 1_782_907_200_000,
        minute: 29_715_120,
        next: 1_782_910_800_000,
    },
    {
        label: 'Dublin negative DST winter',
        tz: 'Europe/Dublin',
        t: Date.UTC(2026, 0, 15, 12, 0, 0),
        date: '2026-01-15',
        day: 20_468,
        hour: 1_768_478_400_000,
        minute: 29_474_640,
        next: 1_768_482_000_000,
    },
    {
        label: 'Casablanca Ramadan transition',
        tz: 'Africa/Casablanca',
        t: Date.UTC(2026, 2, 22, 1, 30, 0),
        date: '2026-03-22',
        day: 20_534,
        hour: 1_774_141_200_000,
        minute: 29_569_050,
        next: 1_774_144_800_000,
    },
    {
        label: 'Lord Howe 30m southern spring-forward before',
        tz: 'Australia/Lord_Howe',
        t: Date.UTC(2026, 9, 3, 15, 29, 0),
        date: '2026-10-04',
        day: 20_730,
        hour: 1_791_037_800_000,
        minute: 29_850_689,
        next: 1_791_041_400_000,
    },
    {
        label: 'Lord Howe 30m southern spring-forward after',
        tz: 'Australia/Lord_Howe',
        t: Date.UTC(2026, 9, 3, 15, 30, 0),
        date: '2026-10-04',
        day: 20_730,
        hour: 1_791_039_600_000,
        minute: 29_850_690,
        next: 1_791_043_200_000,
    },
    {
        label: 'Lord Howe 30m southern fall-back fold',
        tz: 'Australia/Lord_Howe',
        t: Date.UTC(2026, 3, 4, 14, 45, 0),
        date: '2026-04-05',
        day: 20_548,
        hour: 1_775_311_200_000,
        minute: 29_588_565,
        next: 1_775_314_800_000,
    },
    {
        label: 'St Johns half-hour offset UTC-3:30',
        tz: 'America/St_Johns',
        t: Date.UTC(2026, 0, 15, 3, 15, 0),
        date: '2026-01-14',
        day: 20_467,
        hour: 1_768_444_200_000,
        minute: 29_474_115,
        next: 1_768_447_800_000,
    },
    {
        label: 'Kolkata +5:30 day boundary',
        tz: 'Asia/Kolkata',
        t: Date.UTC(2026, 5, 10, 18, 45, 0),
        date: '2026-06-11',
        day: 20_615,
        hour: 1_781_116_200_000,
        minute: 29_685_285,
        next: 1_781_119_800_000,
    },
    {
        label: 'Kathmandu +5:45 day boundary',
        tz: 'Asia/Kathmandu',
        t: Date.UTC(2026, 5, 10, 18, 20, 0),
        date: '2026-06-11',
        day: 20_615,
        hour: 1_781_115_300_000,
        minute: 29_685_260,
        next: 1_781_118_900_000,
    },
    {
        label: 'Kiritimati +14 year boundary',
        tz: 'Pacific/Kiritimati',
        t: Date.UTC(2025, 11, 31, 10, 30, 0),
        date: '2026-01-01',
        day: 20_454,
        hour: 1_767_175_200_000,
        minute: 29_452_950,
        next: 1_767_178_800_000,
    },
    {
        label: 'Pago Pago -11 year boundary',
        tz: 'Pacific/Pago_Pago',
        t: Date.UTC(2026, 0, 1, 10, 30, 0),
        date: '2025-12-31',
        day: 20_453,
        hour: 1_767_261_600_000,
        minute: 29_454_390,
        next: 1_767_265_200_000,
    },
]

test('calendar keys, dateText and nextBoundary match literal edge cases across time zones', () => {
    for (const c of CASES) {
        const zone = resolveZone(c.tz)
        assert.equal(dateText(c.t, zone), c.date, `${c.label}: dateText`)
        assert.equal(dayKey(c.t, zone), c.day, `${c.label}: dayKey`)
        assert.equal(hourKey(c.t, zone), c.hour, `${c.label}: hourKey`)
        assert.equal(minuteKey(c.t, zone), c.minute, `${c.label}: minuteKey`)
        assert.equal(nextBoundary(c.t, zone), c.next, `${c.label}: nextBoundary`)
        if (c.t >= 0) {
            assert.notEqual(hourKey(c.next, zone), c.hour, `${c.label}: boundary changes hour`)
            assert.equal(hourKey(c.next - 1, zone), c.hour, `${c.label}: 1 ms before stays in hour`)
        }
    }
})

test('calendar day, year, span and domain clamp relations hold on boundary instants', () => {
    const ny = resolveZone('America/New_York')
    // NY fall-back fold: both 01:30 EDT and 01:30 EST share a dayKey but have distinct spanKeys.
    const fold1 = Date.UTC(2026, 10, 1, 5, 30, 0)
    const fold2 = Date.UTC(2026, 10, 1, 6, 30, 0)
    assert.equal(sameDay(fold1, fold2, ny), true)
    assert.equal(sameYear(fold1, fold2, ny), true)
    assert.notEqual(spanKey(fold1, ny), spanKey(fold2, ny))

    // Leap day vs non-leap day step counts.
    const utc = resolveZone('UTC')
    assert.equal(
        daysBetween(dayKey(Date.UTC(2024, 1, 28), utc), dayKey(Date.UTC(2024, 2, 1), utc)),
        2,
    )
    assert.equal(
        daysBetween(dayKey(Date.UTC(2025, 1, 28), utc), dayKey(Date.UTC(2025, 2, 1), utc)),
        1,
    )

    // Year boundary across UTC+14 and UTC-11: same instant is 2026 in Kiritimati, 2025 in UTC.
    const dec31 = Date.UTC(2025, 11, 31, 10, 30, 0)
    const jan1 = Date.UTC(2026, 0, 1, 10, 30, 0)
    assert.equal(sameYear(dec31, jan1, resolveZone('Pacific/Kiritimati')), true)
    assert.equal(sameYear(dec31, jan1, resolveZone('Pacific/Pago_Pago')), true)
    assert.equal(sameYear(dec31, jan1, utc), false)

    // Domain bounds.
    assert.equal(clampToDomain(Number.NaN), 0)
    assert.equal(clampToDomain(-1), 0)
    assert.equal(clampToDomain(TIME_LIMIT + 1000), TIME_LIMIT)
})
