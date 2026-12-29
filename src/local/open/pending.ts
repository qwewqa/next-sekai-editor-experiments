import type { KvTx } from '../kv/types'
import { isReadableSessionVersion } from '../records/unknownValues'

type Session = {
    v?: unknown
    id?: unknown
    lastSeq?: unknown
    chainId?: unknown
    importPending?: unknown
    parent?: { id?: unknown; uptoSeq?: unknown }
}

// A continuation or fork can inherit Undo steps from a file that is still opening.
// While Delete can still be undone, the import is hidden. Check skipped
// steps as we read them, without marking them missing in storage.
export const importStatus = async (tx: KvTx, rows: readonly unknown[]) => {
    const sessions = new Map<string, Session>()
    for (const row of rows as (Session | undefined)[])
        if (typeof row?.id === 'string') sessions.set(row.id, row)

    const pending: { sessionId: string; chainId: string }[] = []
    let hidden = false
    for (const [id, session] of sessions) {
        if (!isReadableSessionVersion(session.v)) continue
        if (session.importPending === true && typeof session.chainId === 'string') {
            const chain = (await tx.get('chains', session.chainId)) as
                { deleting?: unknown } | undefined
            if (chain?.deleting === undefined)
                pending.push({ sessionId: id, chainId: session.chainId })
            else hidden = true
        }
        const parent = session.parent
        if (
            typeof parent?.id !== 'string' ||
            typeof parent.uptoSeq !== 'number' ||
            sessions.has(parent.id)
        )
            continue
        const source = (await tx.get('sessions', parent.id)) as Session | undefined
        if (source) sessions.set(parent.id, source)
    }
    return { pending, hidden, sessions }
}
