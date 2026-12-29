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
        schema: 'reader-v2/1',
        reader: {
            name: 'reader_v2',
            version: '2.0.0',
            code_sha256: '5a6cecda100d84922fef4bba9efb73033a28a2c30dd37c318336db942b7d250e',
            model: 'ship_rall_s1',
            calibration_sha256: 'c0ea207e9f8138d74e03e07630d00c1134e9da1562bbd882342547bb0fd08650',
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
