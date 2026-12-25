export type WaveformTilePixels = {
    width: number
    height: number
    /**
     * Row-major uint8 samples with time rows reversed (`row = height - 1 - localY`,
     * where `localY = 0` is the earliest sample in the tile). For FFT tiles, stores
     * raw un-contrasted dB bytes: bins `0..3` are the 5 ms peak strip and `4..127`
     * are log-spaced frequency bands.
     */
    alpha: Uint8Array
    /** Optional monotonic byte-to-alpha LUT applied at main-chart rasterization. */
    contrast?: Uint8Array
}

// Keep the original amplitudes alongside their public PNG URLs. Rendering can
// now build its peak-preserving mip levels without decoding the PNG or reading
// pixels back from the GPU. URL lifetime is also the lifetime of these samples.
const tiles = new Map<string, WaveformTilePixels>()

export const getWaveformTilePixels = (url: string) => tiles.get(url)
export const retainWaveformTilePixels = (url: string, pixels: WaveformTilePixels) =>
    tiles.set(url, pixels)
export const releaseWaveformTilePixels = (url: string) => tiles.delete(url)

export const createWaveformTilePixels = (
    pixels: Uint8Array,
    width: number,
    height: number,
    index: number,
    contrast?: Uint8Array,
): WaveformTilePixels => {
    const alpha = new Uint8Array(width * height)
    for (let y = 0; y < height; y++) {
        const source = (index * height + y) * width
        alpha.set(pixels.subarray(source, source + width), (height - 1 - y) * width)
    }
    return contrast ? { width, height, alpha, contrast } : { width, height, alpha }
}

// White pixels encode volume/spectral power in their alpha channel. Maximum
// reduction preserves 5 ms attacks even when the display samples fewer rows,
// and commutes with monotonic contrast curves.
export const reduceWaveformTilePixels = ({
    width,
    height,
    alpha,
    contrast,
}: WaveformTilePixels): WaveformTilePixels => {
    const reducedHeight = Math.ceil(height / 2)
    const reduced = new Uint8Array(width * reducedHeight)
    for (let y = 0; y < reducedHeight; y++) {
        for (let x = 0; x < width; x++) {
            const first = y * 2 * width + x
            reduced[y * width + x] = Math.max(alpha[first] ?? 0, alpha[first + width] ?? 0)
        }
    }
    return contrast
        ? { width, height: reducedHeight, alpha: reduced, contrast }
        : { width, height: reducedHeight, alpha: reduced }
}

export const createWaveformTileImage = ({ width, height, alpha, contrast }: WaveformTilePixels) => {
    const image = new ImageData(width, height)
    image.data.fill(255)
    if (contrast) {
        for (let i = 0; i < alpha.length; i++) image.data[i * 4 + 3] = contrast[alpha[i] ?? 0] ?? 0
    } else {
        for (let i = 0; i < alpha.length; i++) image.data[i * 4 + 3] = alpha[i] ?? 0
    }
    return image
}
