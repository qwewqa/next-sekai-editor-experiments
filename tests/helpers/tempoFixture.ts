import {
    DEFAULT_CALIBRATION,
    FROZEN_READER_CODE_SHA256,
    READER_VERSION,
    SCHEMA_VERSION,
} from '../../src/tempoDetect/reader/calibration'
import type {
    ReaderV2ChangeCandidate,
    ReaderV2Result,
    ReaderV2Section,
} from '../../src/tempoDetect/types'

export function makeSection(overrides: Partial<ReaderV2Section> = {}): ReaderV2Section {
    const startS = overrides.start_s ?? 0
    const firstBarS = overrides.first_bar_s !== undefined ? overrides.first_bar_s : startS
    return {
        start_s: startS,
        end_s: 32,
        bpm: 120,
        beats_per_bar: '4',
        bar_starts_s: firstBarS !== null ? [firstBarS] : [],
        join_from_previous: null,
        join_to_next: null,
        bar_alt: null,
        bar_margin: 1,
        change_kind: 'initial',
        pickup_beats: 0,
        first_bar_s: firstBarS,
        confidence: 0.95,
        bar_confidence: 0.95,
        bar_phase_candidates: [],
        tempo_alternatives: [],
        ...overrides,
    }
}

export function makeResult(sections: readonly ReaderV2Section[]): ReaderV2Result {
    return {
        schema: SCHEMA_VERSION,
        reader: {
            name: 'reader_v2',
            version: READER_VERSION,
            code_sha256: FROZEN_READER_CODE_SHA256,
            model: DEFAULT_CALIBRATION.model,
            calibration_sha256: DEFAULT_CALIBRATION.calibrationSha256,
            mode: 'full',
        },
        refused: false,
        reason: null,
        fallback: null,
        confidence: 0.95,
        tempo_alternatives: [],
        sections,
        beats: [],
        downbeats: [],
        warnings: [],
        change_candidates: [],
        weak_regions: [],
    }
}

export function makeCandidate(
    time: number,
    bpm: number,
    overrides: Partial<ReaderV2ChangeCandidate> = {},
): ReaderV2ChangeCandidate {
    return {
        t_s: time,
        old_bpm: 120,
        new_bpm: bpm,
        score: 0.8,
        accepted: false,
        kind: 'step',
        window_s: [time - 1, time + 1],
        ...overrides,
    }
}
