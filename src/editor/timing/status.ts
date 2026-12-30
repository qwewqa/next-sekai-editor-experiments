import { i18n } from '../../i18n'
import { formatTime } from '../../utils/format'
import { interpolateRaw } from '../../utils/interpolate'
import {
    formatOffsetMs,
    formatSectionBpm,
    formatTimingMeter,
    getAnchorTimesS,
    hasDefaultTempo,
    isTimingDraftEqual,
    MIN_FIT_COVERAGE,
} from './core'
import type { TimingDraft, TimingPreview, TimingStatusState } from './types'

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
    if (preview.kind === 'suggestion') {
        const { bpm, meter, updatesSectionIndex } = preview.suggestion
        const previous =
            updatesSectionIndex === undefined ? undefined : draft.anchors[updatesSectionIndex]?.bpm
        const parts = [previewBpm(bpm, previous)]
        if (preview.suggestion.meterChanged) parts.push(formatTimingMeter(meter, t.meterShort))
        if (preview.sectionIndex === 0 && offsetChange) parts.push(offsetChange)
        if (alignment) parts.push(alignment)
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
