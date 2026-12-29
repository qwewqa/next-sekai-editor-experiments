// The preview can reuse the editor's first valid measurement without keeping a canvas alive.
export let editorTextureLimit: number | undefined

export const readTextureLimit = (gl: WebGL2RenderingContext) => {
    const size = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    if (Number.isFinite(size) && size > 0) editorTextureLimit ??= size
    return size
}

export const createBlob = (canvas: HTMLCanvasElement) =>
    new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (blob) {
                resolve(blob)
            } else {
                reject(new Error('Unexpected missing blob'))
            }
        })
    })
