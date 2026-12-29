export type PcmSource = Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'copyFromChannel'>

// Limit the combined channels of a block to 2 MiB.
export const pcmBlockFrames = (buffer: PcmSource) =>
    Math.floor((512 * 1024) / buffer.numberOfChannels)

// Firefox can copy the whole song on getChannelData after playback starts.
// Reuse the channel arrays and pad the last partial FFT window with silence.
export const copyChannelRange = (
    buffer: PcmSource,
    start: number,
    count: number,
    channels: Float32Array<ArrayBuffer>[],
) => {
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        let data = channels[ch]
        if (!data || data.buffer.byteLength < count * Float32Array.BYTES_PER_ELEMENT) {
            data = new Float32Array(count)
        } else if (data.length !== count) {
            data = new Float32Array(data.buffer, 0, count)
        }
        buffer.copyFromChannel(data, ch, start)
        if (start + count > buffer.length) data.fill(0, buffer.length - start)
        channels[ch] = data
    }
    return channels
}
