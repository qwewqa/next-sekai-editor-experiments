export type BpmObject = {
    beat: number
    bpm: number
    meter?: number
}

export const defaultBpm = { beat: 0, bpm: 60, meter: 4 } as const
