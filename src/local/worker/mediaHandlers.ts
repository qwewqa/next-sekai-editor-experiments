import { isHash16Hex } from '../hash'
import { readStoredMedia } from '../save/media'
import type { WorkerContext } from './handlers'
import { transfer } from './rpc'

// The storage worker's media read: a stored item's bytes for a state that names
// its hash but holds no audio, as after a reload.

export const mediaHandlers = (context: WorkerContext) => ({
    /**
     * The bytes of a stored media item, re-hashed against its key (and the row's own digest), as
     * a transferred buffer. Undefined when the row is missing or its bytes are not whole: that is
     * "not held". A read that could not be made rejects, which is not an answer.
     */
    readMedia: async (hash: string): Promise<ArrayBuffer | undefined> => {
        if (!isHash16Hex(hash)) return
        const media = await readStoredMedia(context.core, hash)
        if (media.kind === 'unreadable') throw media.error
        if (media.kind !== 'whole') return
        context.core.mediaStored(hash)
        return transfer(media.bytes, [media.bytes])
    },
})
