import { hashKey } from './db'
import { toHex } from './hash'
import type { KvTx } from './kv/types'
import { unpackHashes, type NodesRow } from './records/rows'
import { groupChunks } from './records/split'
import { isKnownNodeType, isReadableRootVersion } from './records/unknownValues'

// Rapid Undo or Redo can pass through a step without loading its state.
export const canSkipLoading = (kind: unknown) => kind === 'undo' || kind === 'redo'

type SnapshotStatus = 'held' | 'missingChunk' | 'unreadable'

/** Opening a file stores every stack root and node before its chunks.
 * A missing chunk can belong to a stopped import. An unreadable node cannot.
 * Check each part once per transaction, excluding media. */
export const snapshotCheck = (
    tx: KvTx,
    hasChunk = async (hash: Uint8Array) => (await tx.getKey('chunks', hashKey(hash))) !== undefined,
) => {
    const chunks = new Map<string, Promise<boolean>>()
    const nodes = new Map<string, SnapshotStatus>()
    const chunk = (hash: Uint8Array) => {
        const key = toHex(hash)
        const read = chunks.get(key) ?? hasChunk(hash)
        chunks.set(key, read)
        return read
    }

    const inspect = async (hash: Uint8Array): Promise<SnapshotStatus> => {
        const row = (await tx.get('nodes', hashKey(hash))) as NodesRow | undefined
        if (
            !row ||
            !isKnownNodeType(row.t) ||
            !(row.refs instanceof Uint8Array) ||
            row.refs.length % 16
        )
            return 'unreadable'
        const refs = unpackHashes(row.refs)
        let result: SnapshotStatus = 'held'
        if (row.t === 'root') {
            const header = refs.shift()
            if (
                !isReadableRootVersion(row.v) ||
                !header ||
                !Array.isArray(row.kinds) ||
                refs.length < row.kinds.length
            )
                return 'unreadable'
            if (!(await chunk(header))) result = 'missingChunk'
            refs.length = row.kinds.length
        } else {
            const depth: unknown = row.depth
            if (depth === 0) {
                for (const group of groupChunks(refs))
                    if (!(await Promise.all(group.map(chunk))).every(Boolean)) return 'missingChunk'
                return 'held'
            }
            if (depth !== 1) return 'unreadable'
        }
        for (const child of refs) {
            const status = await check(child)
            if (status === 'unreadable') return status
            if (status === 'missingChunk') result = status
        }
        return result
    }

    const check = async (hash: Uint8Array): Promise<SnapshotStatus> => {
        const key = toHex(hash)
        const known = nodes.get(key)
        if (known) return known
        nodes.set(key, 'unreadable') // A cycle in a damaged tree.
        const status = await inspect(hash)
        nodes.set(key, status)
        return status
    }
    return check
}
