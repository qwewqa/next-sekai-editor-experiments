import { dayKey, fieldsOf, hourKey, nextBoundary, type Zone } from '../../../src/calendar/calendar'

export const MINUTE = 60_000
export const HOUR = 3_600_000
const WEEK = 7 * 24 * HOUR

export const names = Intl.supportedValuesOf('timeZone')

const offsetOf = (time: number, zone: Zone) => {
    const f = fieldsOf(time, zone)
    return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second, f.ms) - time
}

const transitionIn = (low: number, high: number, zone: Zone) => {
    const was = offsetOf(low, zone)
    while (high - low > 1) {
        const middle = Math.floor((low + high) / 2)
        if (offsetOf(middle, zone) === was) low = middle
        else high = middle
    }
    return high
}

export type Breach = { zone: string; time: string; what: string }

export const createTracker = () => ({ windows: 0, zones: new Set<string>() })

export const scan = (zone: Zone, years: Iterable<number>, looked = createTracker()): Breach[] => {
    const breaches: Breach[] = []
    const note = (time: number, what: string) =>
        breaches.push({ zone, time: new Date(time).toISOString(), what })
    for (const year of years) {
        let weekDay: number | undefined
        let weekHour: number | undefined
        let weekOffset: number | undefined
        const end = Date.UTC(year + 1, 0, 1) + WEEK
        for (let t = Math.max(0, Date.UTC(year, 0, 1) - WEEK); t < end; t += WEEK) {
            const day = dayKey(t, zone)
            const hour = hourKey(t, zone)
            if (weekDay !== undefined && (day < weekDay || hour < weekHour!))
                note(t, 'weekly keys decrease')
            if (hour > t) note(t, 'hour key after the time')
            const offset = offsetOf(t, zone)
            if (weekOffset !== undefined && offset !== weekOffset) {
                const moved = transitionIn(t - WEEK, t, zone)
                window(moved)
            }
            weekDay = day
            weekHour = hour
            weekOffset = offset
        }
    }
    function window(moved: number) {
        looked.windows++
        looked.zones.add(zone)
        const start = Math.floor(moved / MINUTE) * MINUTE - 100 * MINUTE
        let previousDay: number | undefined
        let previousHour: number | undefined
        const samples: number[] = []
        for (let t = start; t <= start + 200 * MINUTE; t += MINUTE) {
            const day = dayKey(t, zone)
            const hour = hourKey(t, zone)
            if (previousDay !== undefined && (day < previousDay || hour < previousHour!))
                note(t, 'keys decrease')
            if (hour > t) note(t, 'hour key after the time')
            previousDay = day
            previousHour = hour
            samples.push(t)
        }
        for (let i = 0; i < samples.length - 1; i += 6) {
            const t = samples[i]! + 17_000
            const boundary = nextBoundary(t, zone)
            const current = hourKey(t, zone)
            if (!(boundary > t)) note(t, 'next boundary not after the time')
            else if (hourKey(boundary, zone) === current) note(t, 'no change at the next boundary')
            else if (hourKey(boundary - 1, zone) !== current)
                note(t, 'change before the next boundary')
        }
    }
    return breaches
}

export const sampledYears = () => {
    const years: number[] = []
    for (let year = 2011; year <= 2040; year += 3) years.push(year)
    return [...years, 2016, 2026, 2027]
}

export const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => from + i)

export const ALLOWED: Record<string, readonly [from: string, to: string]> = {
    'America/Goose_Bay': ['1987', '2010-12'],
    'America/Moncton': ['1993', '2006-12'],
    'America/St_Johns': ['1987', '2010-12'],
    'Antarctica/Casey': ['2010-03', '2010-04'],
}

export const allowed = (breach: Breach) => {
    const span = ALLOWED[breach.zone]
    return span !== undefined && breach.time >= span[0] && breach.time < span[1] + '-32'
}
