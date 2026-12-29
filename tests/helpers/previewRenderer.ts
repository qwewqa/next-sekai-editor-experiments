import type { PreviewRenderer } from '../../src/preview/gl'

export const rendererStubs: Omit<PreviewRenderer, 'maxViewportSize' | 'draw'> = {
    setTexture() {},
    reserveTexture() {},
    setTextureRegion() {},
    readPixels: () => new Uint8Array(),
    begin() {},
    flush() {},
    isContextLost: () => false,
    dispose() {},
}
