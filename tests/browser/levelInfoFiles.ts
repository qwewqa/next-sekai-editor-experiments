import { crc32, deflateSync } from 'node:zlib'
import { pcm16Wav } from '../helpers/wav'

const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
}

/** A PNG of `width` × `height`, in one colour with a lighter left half so it is not flat. */
export const png = (width: number, height: number, [r, g, b]: [number, number, number]) => {
    const header = Buffer.alloc(13)
    header.writeUInt32BE(width, 0)
    header.writeUInt32BE(height, 4)
    header[8] = 8
    header[9] = 2
    const rows = Buffer.alloc((width * 3 + 1) * height)
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const at = y * (width * 3 + 1) + 1 + x * 3
            const lift = x < width / 2 ? 60 : 0
            rows[at] = Math.min(255, r + lift)
            rows[at + 1] = Math.min(255, g + lift)
            rows[at + 2] = Math.min(255, b + lift)
        }
    }
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(rows)),
        chunk('IEND', Buffer.alloc(0)),
    ])
}

/** A mono 16-bit WAV of `seconds` of a sine tone at `tone` (samples per radian). */
export const wav = (seconds: number, tone = 5) => {
    const sampleRate = 8000
    return pcm16Wav(sampleRate, Math.round(seconds * sampleRate), (i) => Math.sin(i / tone) * 12000)
}
