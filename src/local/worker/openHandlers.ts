import { FLUSH_STORES, prepareFlush, putMedia, type FlushBatch } from '../flushWrite'
import type { PreparedForeign } from '../foreign'
import { HANDLES } from '../handleRows'
import { KeyRange } from '../kv/types'
import { readEarlierChains } from '../open/earlier'
import type { ImportTarget } from '../open/importLoop'
import {
    prepareBatch,
    prepareOpenHead,
    readStoredChunks,
    rootsReaching,
    writeAbandon,
    writeBatch,
    writeOpenHead,
    writeUnlink,
    type BatchOutcome,
    type OpenStoreRequest,
    type OpenStoreResult,
} from '../open/importWrite'
import {
    attachOpened,
    dropOpened,
    dropOpenedFor,
    openedFile,
    readOpened,
    type OpenReadReply,
} from '../open/opened'
import { importStatus } from '../open/pending'
import { isStoredMediaWhole } from '../save/media'
import { directWaiter, type Waiter } from '../scheduler'
import { refuseUnlessStored, StorageRefusedError, type Progress, type StorageCore } from './core'
import type { WorkerContext } from './handlers'
import type { CallScope } from './rpc'

// The storage worker's open methods: reading a picked `.nxsp`, the open's first
// transaction, the background import's batches, the unlink on damage, and ending
// an import that can't go on. The page drives the batches, holding `nse-import:<sessionId>`.

/** Why a batch couldn't run: the file isn't open in this worker (a restart): read it again. */
export type NotOpened = { kind: 'notOpened' }

// Verify the file's media before adding the session to Recent Sessions. A failed
// Replace has no open tab that could retry a pending Blob write.
const keepMedia = async (
    core: StorageCore,
    media: PreparedForeign['media'],
    wall: number,
    waiter: Waiter,
    progress: Progress,
) => {
    for (const [hash, item] of media) {
        if (!(await isStoredMediaWhole(core, hash, waiter))) {
            const stored = await core.write(['media', 'meta'], (tx) => putMedia(tx, item, wall), {
                durability: 'strict',
                ...progress,
            })
            if (!stored || !(await isStoredMediaWhole(core, hash, waiter)))
                throw new StorageRefusedError('failed')
        }
        core.mediaStored(hash)
    }
}

export const openHandlers = (context: WorkerContext, outside: Waiter = directWaiter) => {
    const waiterOf = (progress: Progress): Waiter => ({
        wait: async (promise) => {
            try {
                return await outside.wait(promise)
            } finally {
                progress.tick?.()
            }
        },
    })
    return {
        /** Reads a picked file; a `.nxsp` stays open here under the reply's id. */
        openRead: (file: Blob, scope?: CallScope): Promise<OpenReadReply> => {
            scope?.tick()
            return readOpened(file).finally(() => scope?.tick())
        },

        /** Forgets an opened file: a cancelled open, or an import that ended. */
        openDrop: (id: string) => {
            dropOpened(id)
            return true
        },

        /** The open's first transaction, strict; the import's batches are planned after it. */
        openStore: async (
            request: OpenStoreRequest,
            scope?: CallScope,
        ): Promise<(OpenStoreResult & { batches: number }) | NotOpened> => {
            const progress: Progress = scope ?? {}
            const opened = openedFile(request.id)
            if (!opened) return { kind: 'notOpened' }
            const keep = request.origin === 'replaced'
            if (keep) refuseUnlessStored(context.core.status)
            const waiter = waiterOf(progress)
            const prepared = await prepareOpenHead(
                opened,
                request,
                (batch) =>
                    prepareFlush(
                        {
                            text: batch.text,
                            ends: batch.ends,
                            snapshots: [batch.snapshot],
                            media: [],
                            entries: [],
                        } as unknown as FlushBatch,
                        waiter,
                    ),
                waiter,
            )
            if (keep && prepared.foreign)
                await keepMedia(
                    context.core,
                    prepared.foreign.media,
                    request.wall,
                    waiter,
                    progress,
                )
            const result = await context.core.write(
                FLUSH_STORES,
                async (tx) => {
                    const stored = await writeOpenHead(tx, opened, request, prepared)
                    if (keep && stored.mediaFailed?.length) throw new StorageRefusedError('failed')
                    return stored
                },
                { durability: 'strict', ...progress },
            )
            for (const hash of result.mediaFailed ?? []) context.core.mediaFailed(hash)
            attachOpened(opened, request.ids.sessionId, prepared.stored, !!prepared.entries)
            if (!opened.plan) dropOpened(opened.id)
            return { ...result, batches: opened.plan?.length ?? 0 }
        },

        /**
         * Reads the bound file again to resume an import a tab didn't finish, when its
         * revision and fingerprint are still the binding's.
         */
        openResume: async (
            request: { sessionId: string; file: Blob; revisionId?: string; fingerprint?: string },
            scope?: CallScope,
        ): Promise<
            | { kind: 'resumed'; id: string; batches: number }
            | { kind: 'changed' }
            | { kind: 'unreadable' }
        > => {
            scope?.tick()
            let reply: OpenReadReply
            try {
                reply = await readOpened(request.file)
            } catch {
                return { kind: 'unreadable' }
            }
            if (reply.kind !== 'nxsp') return { kind: 'unreadable' }
            const opened = openedFile(reply.id)
            if (
                !opened?.read.history ||
                reply.disk?.fingerprint !== request.fingerprint ||
                reply.project?.revision?.id !== request.revisionId
            ) {
                dropOpened(reply.id)
                return opened?.read.history ? { kind: 'changed' } : { kind: 'unreadable' }
            }
            attachOpened(opened, request.sessionId, new Set())
            return { kind: 'resumed', id: opened.id, batches: opened.plan?.length ?? 0 }
        },

        /** One background batch: prepared, then its own transaction. */
        openBatch: async (
            { id, n, keep }: { id: string; n: number; keep?: true },
            scope?: CallScope,
        ): Promise<BatchOutcome | NotOpened> => {
            const progress: Progress = scope ?? {}
            const opened = openedFile(id)
            const batch = opened?.plan?.[n]
            const history = opened?.read.history
            const sessionId = opened?.sessionId
            if (!opened || !batch || !history || !sessionId) return { kind: 'notOpened' }
            if (keep) refuseUnlessStored(context.core.status)
            const storedChunks =
                batch.kind === 'chunks'
                    ? await context.core.read(
                          ['chunks'],
                          (tx) => readStoredChunks(tx, batch.hashes),
                          progress,
                      )
                    : new Set<string>()
            const prepared = await prepareBatch(
                history,
                sessionId,
                batch,
                storedChunks,
                waiterOf(progress),
            )
            if (prepared.kind === 'readError') return prepared
            return context.core.write(
                ['sessions', 'entries', 'nodes', 'chunks', 'meta'],
                (tx) => writeBatch(tx, sessionId, prepared, Date.now()),
                keep ? { durability: 'strict', ...progress } : progress,
            )
        },

        /**
         * Damage found by the import in the chain's own file: the chain unlinks, and
         * the rows whose states need the bad chunks become `kept: false`.
         */
        openUnlink: async (
            request: {
                id: string
                chainId: string
                docId: string
                hashes: string[]
                appVersion: string
            },
            scope?: CallScope,
        ) => {
            const opened = openedFile(request.id)
            const history = opened?.read.history
            const sessionId = opened?.sessionId
            if (!history || !sessionId) return
            const roots = [...rootsReaching(history, new Set(request.hashes))]
            return context.core.write(
                ['chains', 'entries', HANDLES],
                (tx) =>
                    writeUnlink(tx, {
                        sessionId,
                        chainId: request.chainId,
                        docId: request.docId,
                        hashes: request.hashes,
                        roots,
                        appVersion: request.appVersion,
                    }),
                { durability: 'strict', ...scope },
            )
        },

        /** Ends an import that can't go on: rows whose states never arrived become `kept: false`. */
        openAbandon: (sessionId: string, scope?: CallScope) => {
            dropOpenedFor(sessionId)
            return context.core.write(
                ['sessions', 'entries', 'nodes', 'chunks'],
                (tx) => writeAbandon(tx, sessionId),
                { durability: 'strict', ...scope },
            )
        },

        /** What a resumed import reads of its chain: the binding and the base revision. */
        openImportTarget: (chainId: string) =>
            context.core.read(['chains'], async (tx): Promise<ImportTarget | undefined> => {
                const chain = (await tx.get('chains', chainId)) as
                    Record<string, unknown> | undefined
                if (!chain) return
                // Never its handle: the page reads that through `handleOf`.
                const bound = chain.file as ImportTarget['file']
                const file = bound && { name: bound.name, disk: bound.disk }
                const revision = chain.revision as { id?: unknown } | undefined
                return {
                    ...(file ? { file } : {}),
                    ...(typeof revision?.id === 'string' ? { revisionId: revision.id } : {}),
                }
            }),

        /**
         * The chains of a document other than `exclude`, as the open's notice reads them: each
         * one's latest session, base revision, binding, whether its head differs from its file
         * event's state, and when it was last edited.
         */
        openEarlierChains: ({ docId, exclude }: { docId: string; exclude: string }) =>
            context.core.read(['chains', 'sessions', 'stackBlocks', HANDLES], (tx) =>
                readEarlierChains(tx, docId, exclude),
            ),

        /** Imports a session or chain depends on. Startup resumes all unfinished imports. */
        openPendingImports: (from?: string | { chainId: string }) =>
            context.core.read(['sessions', 'chains'], async (tx) => {
                const rows =
                    from === undefined
                        ? await tx.getAll('sessions', KeyRange.lowerBound(''))
                        : typeof from === 'string'
                          ? [await tx.get('sessions', from)]
                          : await tx.index('sessions', 'chainId').getAll(from.chainId)
                return (await importStatus(tx, rows)).pending
            }),
    }
}

export type OpenHandlers = ReturnType<typeof openHandlers>
