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
export const formatLaterImpact = (before: TimingDraft, after: TimingDraft, index: number) => {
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
    const later = interpolateRaw(t.laterSections, count)
    const sign = (delta: number) => (delta > 0 ? '+' : delta < 0 ? '−' : '')
    if (Math.abs(ms) >= 0.05) {
        const value = formatDecimal(Math.round(Math.abs(ms) * 10) / 10)
        return `${later} · ${sign(ms)}${value}\u00a0ms`
    }
    const round = (beats: number) => (Math.sign(beats) * Math.round(Math.abs(beats) * 100)) / 100
    const first = round(min)
    const last = round(max)
    if (!first && !last) return ''
    if (first === last)
        return `${later} · ${sign(first)}${interpolateRaw(t.beatShift, Math.abs(first))}`
    const signed = (n: number) => sign(n) + formatDecimal(Math.abs(n))
    return `${later} · ${interpolateRaw(t.beatShift, signed(first) + '…' + signed(last))}`
}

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
): TimingStatusState => {
    const t = i18n.value.commands.timing
    const defaultTempo = preview.sectionIndex === 0 && hasDefaultTempo(draft, hasContent)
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
        const parts = [previewBpm(bpm, previous)]
        if (preview.suggestion.meterChanged) parts.push(formatTimingMeter(meter, t.meterShort))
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
        return {
            kind: 'suggestionPreview',
            message: parts.join(' · '),
            actionLabel: t.useSuggestion,
        }
    }
    const { fittedBpm, sectionIndex, clickCount, peakCount, matchedBeats } = preview
    const unchanged = isTimingDraftEqual(preview.previewDraft, draft)
    const id = preview.previewDraft.anchors[sectionIndex]?.id
    const original = draft.anchors.findIndex((a) => a.id === id)
    const previous = draft.anchors[original]?.bpm ?? fittedBpm
    const parts = [
        unchanged
            ? t.fitUnchanged
            : previewBpm(fittedBpm, defaultTempo && draft.offset === 0 ? undefined : previous),
    ]
    if (offsetChange) parts.push(offsetChange)
    if (sectionIndex && !unchanged) {
        const from = getAnchorTimesS(draft)[original]
        const to = getAnchorTimesS(preview.previewDraft)[sectionIndex]
        if (from !== undefined && to !== undefined && formatTime(from) !== formatTime(to))
            parts.push(`${formatTime(from)} → ${formatTime(to)}`)
    }
    if (alignment) parts.push(alignment)
    if (laterText) parts.push(laterText)

    // At half or double tempo, every matched click can be exact.
    const total = Math.max(clickCount, peakCount)
    const sparse = matchedBeats < total * MIN_FIT_COVERAGE
    let warning = ''
    if (sparse) {
        const text = clickCount >= peakCount ? t.fitClicksMatched : t.fitBeatsMatched
        warning = interpolateRaw(text, matchedBeats, total)
    } else if (preview.downbeatMismatch) {
        warning = t.fitDownbeatWarning
    } else if (total === 0) {
        warning = t.noPeaks
    }
    if (warning) parts.push(warning)
    else if (!unchanged && matchedBeats < 4)
        parts.push(interpolateRaw(t.fitFewMatches, matchedBeats))
    return {
        kind: unchanged ? 'feedback' : 'fitPreview',
        message: parts.join(' · '),
        severity: warning ? 'warning' : undefined,
        actionLabel: unchanged ? undefined : t.useSuggestion,
    }
}
