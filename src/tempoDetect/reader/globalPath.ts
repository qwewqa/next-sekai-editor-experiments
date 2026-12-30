import type { ReaderV2ChangeCandidate, ReaderV2Section } from '../types'
import * as F from './fit'
import { type Peaks, roundHalfUp, searchSorted, TIE_EPS } from './primitives'
import { fitSegments, MIN_FIT_BEATS, type Seg, usable } from './segment'

const MIN_PERIOD = 0.2
const MAX_PEAKS = 1800
const SPLIT_COST = 6
const DOWNBEAT_CREDIT = 1.5
const WIDTH_S = 0.035
type Grid = Pick<F.Line, 'origin' | 'period'>

function support(time: number, grid: Grid) {
    const beats = (time - grid.origin) / grid.period
    const error = ((beats - roundHalfUp(beats)) * grid.period) / WIDTH_S
    return Math.max(0, 1 - error * error)
}

/**
 * Exact for a fixed grid bank before refitting. A segment [j,e) scores
 * prefix[e] - prefix[j] minus separate entry and exit costs. Thus each grid
 * needs only its best eligible start, even when a later cut moves an earlier one.
 * The first peak of the next segment is also the join target for the old grid.
 */
export function bestPath(
    times: Float64Array,
    weights: Float64Array,
    bars: Float64Array,
    grids: readonly Grid[],
) {
    const n = times.length
    const count = grids.length
    if (n < MIN_FIT_BEATS || count === 0 || n > MAX_PEAKS) return null
    const best = new Float64Array(n + 1).fill(-Infinity)
    best[0] = 0
    const back = new Int32Array(n + 1)
    const prefix = new Float64Array(count)
    const enter = new Float64Array(count).fill(-Infinity)
    const from = new Int32Array(count)
    const ring = new Float64Array(MIN_FIT_BEATS * count)
    for (let e = 1; e <= n; e++) {
        const j = e - MIN_FIT_BEATS
        const slot = ((e - 1) % MIN_FIT_BEATS) * count
        const start = best[j] ?? -Infinity
        const first = times[j] ?? 0
        const t = times[e - 1] ?? 0
        const weight = weights[e - 1] ?? 0
        const next = times[e]
        const bar =
            next !== undefined && (bars[searchSorted(bars, next - 0.07)] ?? Infinity) <= next + 0.07
        const cost = bar ? SPLIT_COST - DOWNBEAT_CREDIT : SPLIT_COST
        for (let k = 0; k < count; k++) {
            const grid = grids[k]
            if (!grid) continue
            // Read prefix[j] now. Save prefix[e] after adding the last peak of this span.
            const saved = ring[slot + k] ?? 0
            if (j >= 0 && Number.isFinite(start)) {
                const v = start - saved - (j > 0 ? 2 * (1 - support(first, grid)) : 0)
                if (v > (enter[k] ?? -Infinity) + TIE_EPS) {
                    enter[k] = v
                    from[k] = j
                }
            }
            prefix[k] = (prefix[k] ?? 0) + support(t, grid) * weight
            ring[slot + k] = prefix[k] ?? 0
            if (j < 0) continue
            const v =
                (enter[k] ?? -Infinity) +
                (prefix[k] ?? 0) -
                (next === undefined ? 0 : cost + 1.6 * (1 - support(next, grid)))
            if (v > (best[e] ?? -Infinity) + TIE_EPS) {
                best[e] = v
                back[e] = from[k] ?? 0
            }
        }
    }
    const score = best[n] ?? -Infinity
    if (!Number.isFinite(score)) return null
    const starts: number[] = []
    for (let e = n; e > 0; e = back[e] ?? 0) starts.push(back[e] ?? 0)
    return { starts: starts.reverse(), score }
}

function solveRun(pk: Peaks, bk: Peaks, lo: number, hi: number, run: number, base: Seg[]): Seg[] {
    const n = hi - lo
    if (n < 2 * MIN_FIT_BEATS || n > MAX_PEAKS) return base
    const times = pk.times.subarray(lo, hi)
    const weights = pk.probs.subarray(lo, hi)
    const grids: Grid[] = []
    const add = (line: F.Line | null) => {
        if (line && line.period >= MIN_PERIOD && line.period <= 1.25 && line.kept >= 6)
            grids.push(line)
    }
    for (const seg of base) add(seg.line)
    add(F.fitGrown(times, weights))
    for (const w of [8, 16, 32, 64, 128]) {
        if (w > n) break
        const stride = Math.max(4, w / 4)
        for (let start = 0; start + w < n; start += stride) {
            add(F.fitQuick(times.subarray(start, start + w), weights.subarray(start, start + w)))
        }
        add(F.fitQuick(times.subarray(n - w), weights.subarray(n - w)))
    }
    const path = bestPath(times, weights, bk.times, grids)
    if (!path) return base
    const parts: Seg[] = path.starts.map((j, i) => ({
        i0: lo + j,
        i1: lo + (path.starts[i + 1] ?? n),
        line: null,
        run,
        margin: 0,
        rejectedGain: 0,
        factor: 1,
    }))
    fitSegments(pk, parts)
    const fitted = refitPath(pk, parts, base)
    // The search cannot represent subdivisions faster than its shortest period.
    // Keep the local fit if dropping a boundary loses pulse coverage.
    if (
        fitted.length < base.length &&
        fitted.some((s) => s.line && !F.coversPulse(s.line)) &&
        base.some((s) => s.line && s.line.period < MIN_PERIOD) &&
        base.every((s) => usable(s.line)) &&
        fitCost(base) < fitCost(fitted)
    )
        return base
    return fitted
}

function segmentCost(s: Seg) {
    // Without a fit, count every peak as an outlier.
    return s.line?.cost ?? (s.i1 - s.i0) * F.CLIP
}

function fitCost(parts: Seg[]) {
    return parts.reduce((cost, s) => cost + segmentCost(s), 0)
}

// The search counts peaks, but a fit needs eight distinct beats. Try giving
// either neighbor one peak, or taking one, before discarding a boundary.
function shiftBoundary(pk: Peaks, parts: Seg[], index: number) {
    let best: { index: number; left: Seg; right: Seg; cost: number } | undefined
    for (const i of [index - 1, index]) {
        const a = parts[i]
        const b = parts[i + 1]
        if (!a || !b) continue
        for (const shift of [-1, 1]) {
            const cut = b.i0 + shift
            if (cut - a.i0 < MIN_FIT_BEATS || b.i1 - cut < MIN_FIT_BEATS) continue
            const left = { ...a, i1: cut }
            const right = { ...b, i0: cut }
            fitSegments(pk, [left, right])
            if (!usable(left.line) || !usable(right.line)) continue
            // Compare the change in cost since the two pairs cover different peaks.
            const cost = left.line.cost + right.line.cost - segmentCost(a) - segmentCost(b)
            if (!best || cost < best.cost) best = { index: i, left, right, cost }
        }
    }
    if (!best) return false
    parts[best.index] = best.left
    parts[best.index + 1] = best.right
    return true
}

// Both partitions cover the same run. At a shared boundary they can switch
// without skipping a peak or assigning one to two sections.
export function refitPath(pk: Peaks, parts: Seg[], base: Seg[]) {
    let usedLocal = false
    const local = new Map(base.map((s, i) => [s.i0, i]))
    const boundary = (i: number) => local.get(parts[i]?.i0 ?? -1)
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        if (!part || usable(part.line) || shiftBoundary(pk, parts, i)) continue
        let left = i
        let right = i + 1
        while (left > 0 && boundary(left) === undefined) left--
        while (right < parts.length && boundary(right) === undefined) right++
        const start = boundary(left)
        const end = right === parts.length ? base.length : boundary(right)
        if (start === undefined || end === undefined) return base
        usedLocal = true
        parts.splice(left, right - left, ...base.slice(start, end))
        i = left + end - start - 1
    }
    // With an unresolved fit, extra boundaries can turn a quiet passage into
    // several short sections or start the beat again on the wrong phase.
    return usedLocal && parts.length > base.length ? base : parts
}

export function globalSegments(
    pk: Peaks,
    bk: Peaks,
    runs: readonly (readonly [number, number])[],
    base: Seg[],
) {
    const groups: Seg[][] = runs.map(() => [])
    for (const seg of base) groups[seg.run]?.push(seg)
    return runs.flatMap(([lo, hi], i) => solveRun(pk, bk, lo, hi, i, groups[i] ?? []))
}

// Local candidates can be displaced by the search. Report the final changes.
export function publishedChanges(sections: readonly ReaderV2Section[]): ReaderV2ChangeCandidate[] {
    const changes: ReaderV2ChangeCandidate[] = []
    for (let i = 1; i < sections.length; i++) {
        const before = sections[i - 1]
        const after = sections[i]
        if (!after || !before) continue
        if (before.bpm === after.bpm && after.change_kind !== 'restart') continue
        changes.push({
            t_s: after.start_s,
            old_bpm: before.bpm,
            new_bpm: after.bpm,
            score: Math.min(before.confidence, after.confidence),
            accepted: true,
            kind: after.change_kind ?? 'tempo_change',
            window_s: [after.start_s, after.start_s],
        })
    }
    return changes
}
