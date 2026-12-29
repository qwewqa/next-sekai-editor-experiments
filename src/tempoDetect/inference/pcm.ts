import { copyChannelRange, pcmBlockFrames, type PcmSource } from '../../utils/pcm'
import { timeout } from '../../utils/promise'

export const finiteSample = (v: number | undefined): number =>
    v !== undefined && Number.isFinite(v) ? v : 0

export const finitePcm = (pcm: Float32Array): Float32Array => {
    for (const sample of pcm) {
        if (!Number.isFinite(sample)) return pcm.map(finiteSample)
    }
    return pcm
}

/** Downmixes planar audio channels to mono in float64, matching (L + R) / 2 for stereo. */
export function downmixToMono(channels: readonly Float32Array[]): Float32Array {
    const first = channels[0]
    if (!first) return new Float32Array(0)
    if (!channels[1]) return finitePcm(first)
    const mono = new Float32Array(first.length)
    mixChannels(channels, mono)
    return mono
}

const mixChannels = (channels: readonly Float32Array[], out: Float32Array) => {
    const [first, second] = channels
    if (channels.length === 2 && first && second) {
        for (let i = 0; i < out.length; i++) {
            out[i] = 0.5 * (finiteSample(first[i]) + finiteSample(second[i]))
        }
        return
    }
    const inv = 1.0 / channels.length
    for (let i = 0; i < out.length; i++) {
        let sum = 0
        for (const ch of channels) sum += finiteSample(ch[i])
        out[i] = sum * inv
    }
}

// The worker takes ownership of the copy. Playback still needs the original channels.
export const copyMono = async (buffer: PcmSource, isCurrent: () => boolean) => {
    const count = buffer.numberOfChannels
    const mono = new Float32Array(buffer.length)
    const scratch: Float32Array<ArrayBuffer>[] = []
    const blockSize = pcmBlockFrames(buffer)
    let deadline = performance.now() + 3
    for (let i = 0; i < mono.length; i += blockSize) {
        if (i > 0 && performance.now() >= deadline) {
            if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
                await scheduler.yield()
            } else {
                await timeout(0)
            }
            if (!isCurrent()) return
            deadline = performance.now() + 3
        }
        const out = mono.subarray(i, i + blockSize)
        if (count === 1) buffer.copyFromChannel(out, 0, i)
        else mixChannels(copyChannelRange(buffer, i, out.length, scratch), out)
    }
    return mono
}
