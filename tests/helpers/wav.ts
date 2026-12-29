/** Signed 16-bit samples, one per channel per frame. Omit sample for silence. */
export const pcm16Wav = (
    sampleRate: number,
    frames: number,
    sample?: (frame: number, channel: number) => number,
    channels = 1,
) => {
    const blockAlign = channels * 2
    const data = Buffer.alloc(44 + frames * blockAlign)
    data.write('RIFF', 0)
    data.writeUInt32LE(data.length - 8, 4)
    data.write('WAVEfmt ', 8)
    data.writeUInt32LE(16, 16)
    data.writeUInt16LE(1, 20)
    data.writeUInt16LE(channels, 22)
    data.writeUInt32LE(sampleRate, 24)
    data.writeUInt32LE(sampleRate * blockAlign, 28)
    data.writeUInt16LE(blockAlign, 32)
    data.writeUInt16LE(16, 34)
    data.write('data', 36)
    data.writeUInt32LE(data.length - 44, 40)
    if (sample) {
        let offset = 44
        for (let frame = 0; frame < frames; frame++) {
            for (let channel = 0; channel < channels; channel++) {
                offset = data.writeInt16LE(Math.round(sample(frame, channel)), offset)
            }
        }
    }
    return data
}

const SAMPLE_RATE = 22050

export const makeClickTrackWav = (seconds = 8, bpm = 120): Buffer => {
    const length = Math.floor(SAMPLE_RATE * seconds)
    const samples = new Float32Array(length)
    const period = 60 / bpm
    const clickLen = Math.floor(SAMPLE_RATE * 0.06)
    for (let beat = 0; beat * period < seconds; beat++) {
        const start = Math.floor(beat * period * SAMPLE_RATE)
        const isDownbeat = beat % 4 === 0
        for (let k = 0; k < clickLen && start + k < length; k++) {
            const t = k / SAMPLE_RATE
            const env = Math.exp(-t * (isDownbeat ? 28 : 45))
            const kick = isDownbeat
                ? 0.65 * Math.sin(2 * Math.PI * (140 * Math.exp(-t * 18) + 50) * t)
                : 0.35 * Math.sin(2 * Math.PI * 220 * t)
            const snap =
                (isDownbeat ? 0.3 : 0.4) *
                (Math.sin(2 * Math.PI * 1100 * t) + 0.5 * Math.sin(2 * Math.PI * 2700 * t)) *
                Math.exp(-t * 90)
            samples[start + k] = Math.max(-0.98, Math.min(0.98, env * (kick + snap)))
        }
    }
    return pcm16Wav(SAMPLE_RATE, length, (i) => (samples[i] ?? 0) * 32767)
}
