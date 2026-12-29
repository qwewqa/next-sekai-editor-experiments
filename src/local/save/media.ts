import type { MediaRef } from '../../state/levelInfo'
import { hashKey } from '../db'
import { equalBytes, fromHex16, sha256, toHex } from '../hash'
import type { MediaInput } from '../nxsp/build'
import { isObject } from '../nxsp/json'
import type { PinnedSource } from '../nxsp/plan'
import { NXSP_CAPS } from '../nxsp/read'
import { directWaiter, type Waiter } from '../scheduler'
import type { SaveStore } from './bodies'

// The media rule: the head's BGM, cover and preview
// audio, each with its bytes when a source holds it (this tab's memory, the media store, or an
// append source's entry whose `sha256` begins with the head's hash) and as metadata only when none
// does. Media that has been replaced is never written. A stored Blob is re-hashed: one gone bad is
// damage in storage, a gap for this write, never a plan error.

export type MediaKind = 'bgm' | 'cover' | 'preview'

/** A media item this tab holds that storage may not: posted for the build. */
export type HeldMedia = { hash: string; bytes: Uint8Array; type: string; filename?: string }

export type MediaPlan = {
    input: MediaInput
    /** Written without its bytes: as metadata only. */
    without: boolean
    /** Over the reader's 1 GB media cap, though held: the "without its …" line. */
    tooLarge?: boolean
    /** A malformed row or a hash mismatch counts as damage. A failed read permits repair. */
    issue?: 'bad' | 'unreadable'
}

// A database error stops the operation. An unreadable Blob can be replaced
// from a verified file copy without treating the stored row as damaged.
export const readStoredMedia = async (
    store: SaveStore,
    hash: string,
    waiter: Waiter = directWaiter,
) => {
    const row = await store.read(['media'], (tx) => tx.get('media', hashKey(fromHex16(hash))))
    if (row === undefined) return { kind: 'missing' } as const
    if (!isObject(row) || !(row.blob instanceof Blob)) return { kind: 'bad' } as const
    try {
        const bytes = await waiter.wait(row.blob.arrayBuffer())
        const digest = await waiter.wait(sha256(new Uint8Array(bytes)))
        const hex = toHex(digest)
        if (
            !hex.startsWith(hash) ||
            (row.sha256 instanceof Uint8Array && !equalBytes(row.sha256, digest))
        )
            return { kind: 'bad' } as const
        const type = typeof row.type === 'string' ? row.type : ''
        return { kind: 'whole', bytes, sha256: hex, type } as const
    } catch (error) {
        return { kind: 'unreadable', error } as const
    }
}

export const isStoredMediaWhole = async (store: SaveStore, hash: string, waiter?: Waiter) =>
    (await readStoredMedia(store, hash, waiter)).kind === 'whole'

/** The project.json form of an append source's item, by kind. */
const sourceForm = (source: PinnedSource, kind: MediaKind) => {
    const project = source.projectJson
    if (!isObject(project)) return
    const form =
        kind === 'bgm'
            ? project.bgm
            : isObject(project.metadata)
              ? project.metadata[kind]
              : undefined
    return isObject(form) ? form : undefined
}

/**
 * An append source's item by kind: its one entry and its `sha256`, when that begins with `hash`
 * (a 16-byte prefix, as a `MediaRef`'s).
 */
export const fromSource = (source: PinnedSource, kind: MediaKind, hash: string) => {
    const form = sourceForm(source, kind)
    if (
        !form ||
        typeof form.file !== 'string' ||
        typeof form.sha256 !== 'string' ||
        !form.sha256.startsWith(hash)
    )
        return
    const name = form.file.normalize('NFC')
    const matching = source.entries.filter((entry) => entry.name.normalize('NFC') === name)
    const [entry] = matching
    if (!entry || matching.length !== 1) return
    return {
        entry,
        sha256: form.sha256,
        type: typeof form.type === 'string' ? form.type : '',
        ...(typeof form.filename === 'string' ? { filename: form.filename } : {}),
    }
}

/**
 * The plan of one media item the head uses. `held` is this tab's copy; the media store is read
 * and re-hashed next; then the append source's entry.
 */
export const planMediaItem = async (
    store: SaveStore,
    kind: MediaKind,
    ref: MediaRef,
    { held, source }: { held?: HeldMedia; source?: PinnedSource },
): Promise<MediaPlan> => {
    const filename = ref.filename
    const metadataOnly = (issue?: MediaPlan['issue'], tooLarge?: boolean): MediaPlan => ({
        input: { hash: ref.hash, size: ref.size, type: ref.type, filename },
        without: true,
        ...(issue ? { issue } : {}),
        ...(tooLarge ? { tooLarge } : {}),
    })
    if (ref.size > NXSP_CAPS.media) return metadataOnly(undefined, true)
    if (held?.hash === ref.hash) {
        const digest = await sha256(held.bytes)
        if (toHex(digest).startsWith(ref.hash))
            return {
                input: {
                    bytes: held.bytes,
                    sha256: toHex(digest),
                    type: ref.type || held.type,
                    filename,
                },
                without: false,
            }
    }
    const stored = await readStoredMedia(store, ref.hash)
    if (stored.kind === 'whole')
        return {
            input: {
                bytes: new Uint8Array(stored.bytes),
                sha256: stored.sha256,
                type: ref.type || stored.type,
                filename,
            },
            without: false,
        }
    const issue = stored.kind === 'missing' ? undefined : stored.kind
    const copied = source && fromSource(source, kind, ref.hash)
    if (source && copied)
        return {
            input: {
                copy: { source: source.token, entryIndex: copied.entry.index },
                sha256: copied.sha256,
                type: ref.type,
                filename,
            },
            without: false,
            ...(issue ? { issue } : {}),
        }
    return metadataOnly(issue)
}
