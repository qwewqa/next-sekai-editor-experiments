import { i18n } from '../../i18n'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import { formatDecimal } from '../../utils/size'
import {
    draftBeatToAudioS,
    formatOffsetMs,
    formatSectionBpm,
    formatTimingMeter,
    getAnchorTimesS,
    hasDefaultTempo,
    isTimingDraftEqual,
    MIN_FIT_COVERAGE,
} from './core'
import type { TimingDraft, TimingPreview, TimingShift, TimingStatusState } from './types'

// A preview can insert or replace a short section. Compare the remaining
// markers by identity, even when their indices change.
export const formatLaterImpact = (
    before: TimingDraft,
    after: TimingDraft,
    index: number,
    stationary = '',
) => {
    if (index + 1 >= after.anchors.length) return ''
    const original = new Map(before.anchors.map((a) => [a.id, a]))
    let count = 0
    let min = Infinity
    let max = -Infinity
    let ms = 0
    for (let i = index + 1; i < after.anchors.length; i++) {
        const marker = after.anchors[i]
        if (!marker) continue
        const from = original.get(marker.id)
        if (!from) continue
        // With Beats the later audio times all shift by the same amount.
        if (!count)
            ms =
                (draftBeatToAudioS(after, marker.beat) - draftBeatToAudioS(before, from.beat)) *
                1000
        const delta = marker.beat - from.beat
        min = Math.min(min, delta)
        max = Math.max(max, delta)
        count++
    }
    if (!count) return ''
    const t = i18n.value.commands.timing
    const signed = (delta: number, scale: number) => {
        const magnitude = Math.round(Math.abs(delta) * scale) / scale
        if (!magnitude) return '0'
        return (delta > 0 ? '+' : '−') + formatDecimal(magnitude)
    }
    if (Math.abs(ms) >= 0.05) return interpolateRaw(t.laterShiftTime, count, signed(ms, 10))
    if (Math.max(Math.abs(min), Math.abs(max)) < 0.005) return stationary
    const first = signed(min, 100)
    const last = signed(max, 100)
    return interpolateRaw(t.laterShiftBeats, count, first === last ? first : first + '…' + last)
}

export const suggestionCount = (count: number) =>
    interpolateRaw(i18n.value.commands.timing.suggestionsReady, count)

export const shiftStatus = (summary: TimingShift): TimingStatusState | null => {
    const { affectedCount, minShiftMs, maxShiftMs } = summary
    if (!affectedCount) return null
    const t = i18n.value.commands.timing
    const text = summary.notesOnly ? t.noteShiftWarning : t.objectShiftWarning
    const magnitude = (ms: number) => formatDecimal(Math.round(Math.abs(ms) * 10) / 10)
    const first = magnitude(minShiftMs)
    const last = magnitude(maxShiftMs)
    const span = (a: string, b: string) => (a === b ? a : `${a}–${b}`)
    const when =
        maxShiftMs < 0
            ? interpolateRaw(t.shiftEarlier, span(last, first))
            : minShiftMs > 0
              ? interpolateRaw(t.shiftLater, span(first, last))
              : interpolateRaw(t.shiftBoth, first, last)
    return {
        kind: 'timingShift',
        message: interpolateRaw(text, affectedCount, when),
        severity: 'warning',
    }
}

export const previewBpm = (bpm: number, previous?: number) => {
    const next = formatSectionBpm(bpm)
    const before = previous === undefined ? next : formatSectionBpm(previous)
    return before === next ? `${next} BPM` : `${before} → ${next} BPM`
}

export const previewStatus = (
    preview: TimingPreview,
    draft: TimingDraft,
    hasContent: boolean,
    weak: boolean,
): TimingStatusState => {
    const t = i18n.value.commands.timing
    const defaultTempo = preview.sectionIndex === 0 && hasDefaultTempo(draft, hasContent)
    const largeChange = (bpm: number, from?: number) =>
        from !== undefined && !defaultTempo && Math.max(from, bpm) / Math.min(from, bpm) >= 1.8
    const deltaMs = (preview.previewDraft.offset - draft.offset) * 1000
    const shifted = (bpm: number) =>
        (draft.offset !== 0 || hasContent) && Math.abs(deltaMs) >= 30000 / bpm
    const changeWarning = (bpm: number, from?: number) => {
        if (weak) return t.weakSectionWarning
        if (largeChange(bpm, from)) return t.tempoWarning
        if (shifted(bpm)) return t.offsetWarning
        return ''
    }
    const beforeOffset = formatOffsetMs(draft.offset)
    const afterOffset = formatOffsetMs(preview.previewDraft.offset)
    const offsetChange =
        beforeOffset === afterOffset
            ? ''
            : `${t.offsetShort} ${beforeOffset} → ${afterOffset}\u00a0ms`
    let added = 0
    for (const id of preview.previewDraft.bridges ?? []) {
        if (!draft.bridges?.has(id)) added++
    }
    const alignment = added ? interpolateRaw(t.shortSectionsAdded, added) : ''
    const laterText = formatLaterImpact(draft, preview.previewDraft, preview.sectionIndex)
    if (preview.kind === 'suggestion') {
        const { bpm, meter, updatesSectionIndex } = preview.suggestion
        const previous =
            updatesSectionIndex === undefined ? undefined : draft.anchors[updatesSectionIndex]?.bpm
        const parts = [previewBpm(bpm, previous), formatTimingMeter(meter, t.meterShort)]
        if (preview.sectionIndex === 0) {
            if (offsetChange) parts.push(offsetChange)
        } else {
            const times = getAnchorTimesS(preview.previewDraft)
            const start = formatTime(preview.suggestion.timeS)
            const end = times[preview.sectionIndex + 1]
            parts.push(end === undefined ? start : `${start}–${formatTime(end)}`)
        }
        if (alignment) parts.push(alignment)
        if (laterText) parts.push(laterText)
        const warning = changeWarning(bpm, previous)
        if (warning) parts.push(warning)
        return {
            kind: 'suggestionPreview',
            message: parts.join(' · '),
            severity: warning ? 'warning' : undefined,
            actionLabel: t.useSuggestion,
        }
    }
    const { fittedBpm, sectionIndex, clickCount, peakCount, matchedBeats } = preview
    const unchanged = isTimingDraftEqual(preview.previewDraft, draft)
    const id = preview.previewDraft.anchors[sectionIndex]?.id
    const original = draft.anchors.findIndex((a) => a.id === id)
    const previous = draft.anchors[original]?.bpm ?? fittedBpm
    const parts = [previewBpm(fittedBpm, defaultTempo && draft.offset === 0 ? undefined : previous)]
    if (offsetChange) parts.push(offsetChange)
    if (sectionIndex && !unchanged) {
        const from = getAnchorTimesS(draft)[original]
        const to = getAnchorTimesS(preview.previewDraft)[sectionIndex]
        if (from !== undefined && to !== undefined && formatTime(from) !== formatTime(to))
            parts.push(`${formatTime(from)} → ${formatTime(to)}`)
    }
    if (unchanged) parts.push(t.fitUnchanged)
    else if (alignment) parts.push(alignment)
    if (laterText) parts.push(laterText)

    // At half or double tempo, every matched click can be exact.
    const total = Math.max(clickCount, peakCount)
    const sparse = matchedBeats < total * MIN_FIT_COVERAGE
    let warning = changeWarning(fittedBpm, previous)
    if (sparse) {
        const text = clickCount >= peakCount ? t.fitClicksMatched : t.fitBeatsMatched
        warning = interpolateRaw(text, matchedBeats, total)
    } else if (preview.downbeatMismatch) {
        warning = t.fitDownbeatWarning
    } else if (total === 0) {
        warning = t.weakSectionWarning
    }
    if (warning) parts.push(warning)
    else if (!unchanged && matchedBeats < 4)
        parts.push(interpolateRaw(t.fitFewMatches, matchedBeats))
    return {
        kind: unchanged ? 'feedback' : 'fitPreview',
        message: parts.join(' · '),
        severity: warning ? 'warning' : undefined,
        actionLabel: unchanged ? undefined : t.useFit,
    }
}
