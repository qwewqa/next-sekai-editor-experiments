import { beatToMeasure, type GridBpm } from '../state/integrals/bpms'
import { snapPhasedBeat } from '../state/integrals/grid'
import { addDecimal, align } from '../utils/math'

export type BeatDisplay = 'beat' | 'measure' | 'both'

// Added in decimal: 0.14 shows as 1.14, and typed 1.01 holds 0.01, not 0.010000000000000009.
export const toDisplayedBeat = (chartBeat: number) => addDecimal(chartBeat, 1)
export const fromDisplayedBeat = (displayedBeat: number) => addDecimal(displayedBeat, -1)
// At most three decimals, trailing zeros trimmed: 1/3 shows as 1.333.
export const shortDisplayedBeat = (chartBeat: number) =>
    Number(toDisplayedBeat(chartBeat).toFixed(3))

export const formatBeatPosition = (
    bpms: GridBpm[],
    chartBeat: number,
    display: BeatDisplay,
    fractional = false,
) => {
    const beat = toDisplayedBeat(fractional ? align(chartBeat, 1000) : chartBeat)
    // Bar grid labels can sit at thirds.
    const beatText = fractional ? beat.toFixed(3) : `${Number(beat.toFixed(3))}`
    if (display === 'beat') return beatText
    // Round from each bar so a bar starting at 1/3 still reads as beat 1.
    const rounded = fractional ? snapPhasedBeat(bpms, chartBeat, 1000) : chartBeat
    const position = beatToMeasure(bpms, rounded)
    const measureBeat = position.beat.toFixed(3)
    const measureText = `${position.measure}.${fractional ? measureBeat : Number(measureBeat)}`
    return display === 'both' ? `${measureText} (${beatText})` : measureText
}
