import { editorTextureLimit } from '../../../utils/canvas'
import { LIMITS } from './limits'

let fallback: number | undefined

// Only probe with a separate context if the preview needs a texture before the chart opens.
export const maxTextureSide = () => {
    if (editorTextureLimit !== undefined) return Math.min(editorTextureLimit, LIMITS.textureSide)
    if (fallback !== undefined) return fallback
    fallback = LIMITS.textureSide
    try {
        const canvas = document.createElement('canvas')
        const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
        const side = gl?.getParameter(gl.MAX_TEXTURE_SIZE) as unknown
        if (typeof side === 'number' && side > 0) fallback = Math.min(side, LIMITS.textureSide)
        gl?.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
        // No WebGL here: the cap alone applies.
    }
    return fallback
}
