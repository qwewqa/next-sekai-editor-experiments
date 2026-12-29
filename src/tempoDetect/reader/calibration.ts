import { Platt } from './primitives'

/** Frozen Reader v2 reference code SHA-256 and version. */
export const READER_VERSION = '2.1.0'
export const SCHEMA_VERSION = 'reader-v2/1' as const
export const FROZEN_READER_CODE_SHA256 =
    'abec35e7a33c545b8c34ca9b59677c520b865861c5ed6b9e8fa313010ee65d4c'

/** Frozen beat-head Platt scaling and readout latency constants. */
export const DEFAULT_FROZEN_BEAT_A = 1.0915932599181533
export const DEFAULT_FROZEN_BEAT_B = -0.6556891239050977
export const DEFAULT_FROZEN_LATENCY_S = -0.00015080096463293557
export const DEFAULT_FROZEN_BEAT_THRESHOLD = 0.7
export const HOLD_LOGIT_CUT_EQUIV =
    (Math.log(0.2 / 0.8) - DEFAULT_FROZEN_BEAT_B) / DEFAULT_FROZEN_BEAT_A

/** Frozen active calibration constants for the bundled tempo model. */
export const SHIP_RALL_S1_MODEL = 'ship_rall_s1'
export const SHIP_RALL_S1_BAR_A = 1.4405075163635401
export const SHIP_RALL_S1_BAR_B = -4.569164205011504
export const SHIP_RALL_S1_CHANGE_MODE_THRESHOLD = 0.05
export const SHIP_RALL_S1_CALIBRATION_SHA256 =
    'c0ea207e9f8138d74e03e07630d00c1134e9da1562bbd882342547bb0fd08650'

export type ModelCalibration = {
    readonly model: string
    readonly barPlatt: Platt
    readonly changeModeThreshold: number
    readonly calibrationSha256: string
}

export type CalibrationOverride = {
    readonly model?: string
    readonly bar_a?: number
    readonly bar_b?: number
    readonly bar_platt?: { readonly bar_a: number; readonly bar_b: number }
    readonly change_mode_threshold?: number | { readonly threshold: number }
    readonly calibration_sha256?: string
}

export const DEFAULT_CALIBRATION: ModelCalibration = {
    model: SHIP_RALL_S1_MODEL,
    barPlatt: new Platt(SHIP_RALL_S1_BAR_A, SHIP_RALL_S1_BAR_B),
    changeModeThreshold: SHIP_RALL_S1_CHANGE_MODE_THRESHOLD,
    calibrationSha256: SHIP_RALL_S1_CALIBRATION_SHA256,
}

export function resolveCalibration(
    override?: ModelCalibration | CalibrationOverride | null,
): ModelCalibration {
    if (!override) return DEFAULT_CALIBRATION
    if ('barPlatt' in override) return override

    const barA = override.bar_platt?.bar_a ?? override.bar_a ?? SHIP_RALL_S1_BAR_A
    const barB = override.bar_platt?.bar_b ?? override.bar_b ?? SHIP_RALL_S1_BAR_B
    const rawThresh = override.change_mode_threshold
    const changeModeThreshold =
        typeof rawThresh === 'number'
            ? rawThresh
            : (rawThresh?.threshold ?? SHIP_RALL_S1_CHANGE_MODE_THRESHOLD)
    const model = override.model ?? SHIP_RALL_S1_MODEL
    const isDefault =
        model === SHIP_RALL_S1_MODEL &&
        Math.abs(barA - SHIP_RALL_S1_BAR_A) <= 1e-12 &&
        Math.abs(barB - SHIP_RALL_S1_BAR_B) <= 1e-12 &&
        Math.abs(changeModeThreshold - SHIP_RALL_S1_CHANGE_MODE_THRESHOLD) <= 1e-12

    return {
        model,
        barPlatt: new Platt(barA, barB),
        changeModeThreshold,
        calibrationSha256:
            override.calibration_sha256 ?? (isDefault ? SHIP_RALL_S1_CALIBRATION_SHA256 : 'custom'),
    }
}
