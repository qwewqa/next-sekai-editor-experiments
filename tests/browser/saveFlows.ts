import { expect, type Page } from '@playwright/test'
import type { FilePickerChoice } from '../../src/platform/filePicker'
import { installTestPlatform, waitForStartup } from './editorFixture'
import { en } from './messages'

// Helpers for the Save core's specs: a stored page under the platform override,
// edits through the history, OPFS files the override's pickers return, and storage rows.

type Row = Record<string, unknown>

export type Start = {
    fileSystemAccess?: boolean | 'opfs'
    /** Write to Chosen Files on the first load, where it is not Enabled. */
    filePicker?: FilePickerChoice
    /** Extra platform override fields, such as `activation`. */
    override?: Record<string, unknown>
    /** The storage worker's test flags, such as `forceQuota`. */
    storage?: Record<string, unknown>
}

/** Opens the editor with stored sessions, the override's pickers, and no preview or sidebar. */
export const start = async (
    page: Page,
    { fileSystemAccess = 'opfs', filePicker, override = {}, storage = {} }: Start = {},
) => {
    await page.addInitScript((storage) => {
        localStorage.setItem('nse.test.storage', JSON.stringify(storage))
        localStorage.setItem('sonolus-next-sekai-editor.showPreview', 'false')
        localStorage.setItem('sonolus-next-sekai-editor.showSidebar', 'false')
        localStorage.setItem(
            'nse.test.version',
            JSON.stringify({ appVersion: '0.6.0', atTag: true }),
        )
        localStorage.setItem('sonolus-next-sekai-editor.lastAppVersion', JSON.stringify('0.6.0'))
        localStorage.setItem('sonolus-next-sekai-editor.agreement', '{"terms":999,"privacy":999}')
    }, storage)
    await page.addInitScript(installTestPlatform, { fileSystemAccess, filePicker, ...override })
    await page.goto('/')
    await expect(page.locator('canvas.editor-chart')).toBeVisible()
    await waitForStartup(page)
}

/** An edit: a BPM change at a new beat, through the history as a tool's edit is. */
export const edit = (page: Page, beat: number) =>
    page.evaluate(async (beat) => {
        const { pushState, state } = await import('/src/history/index.ts')
        const { createTransaction } = await import('/src/state/transaction.ts')
        const { addBpm } = await import('/src/state/mutations/bpm.ts')
        const transaction = createTransaction(state.value)
        addBpm(transaction, { beat, bpm: 100 + beat })
        const { nativeOperation } = await import('/tests/helpers/historySteps.ts')
        pushState(
            nativeOperation(
                { id: 'nse.object.add', data: { subject: 'bpm', created: 1 } },
                'Added BPM change',
            ),
            transaction.commit([]),
        )
    }, beat)

/** Writes an OPFS file, as another program would. */
export const writeFile = (page: Page, name: string, bytes: number[] | Uint8Array) =>
    page.evaluate(
        async ({ name, base64 }) => {
            const root = await navigator.storage.getDirectory()
            const handle = await root.getFileHandle(name, { create: true })
            const writable = await handle.createWritable()
            await writable.write(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)))
            await writable.close()
        },
        { name, base64: Buffer.from(bytes).toString('base64') },
    )

/** An OPFS file's bytes, or undefined when there's none. */
export const readFile = async (page: Page, name: string) => {
    const base64 = await page.evaluate(async (name) => {
        const root = await navigator.storage.getDirectory()
        try {
            const file = await (await root.getFileHandle(name)).getFile()
            const url = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader()
                reader.onload = () => resolve(reader.result as string)
                reader.onerror = () => reject(reader.error)
                reader.readAsDataURL(file)
            })
            return url.slice(url.indexOf(',') + 1)
        } catch {
            return undefined
        }
    }, name)
    return base64 === undefined ? undefined : [...Buffer.from(base64, 'base64')]
}

export const removeFile = (page: Page, name: string) =>
    page.evaluate(async (name) => {
        const root = await navigator.storage.getDirectory()
        await root.removeEntry(name)
    }, name)

/**
 * The `project.json` of an OPFS `.nxsp`. A file a save is writing is not readable for a moment (a
 * NotReadableError), or not found for a moment as the write's swap file replaces it (a
 * NotFoundError), and a file a save picker returned is empty until the save's write closes, so a
 * read that finds any of these is tried again for up to 5 s.
 */
export const projectOf = (page: Page, name: string) =>
    page.evaluate(async (name) => {
        const root = await navigator.storage.getDirectory()
        const { ZipReader } = await import('/src/zip/reader.ts')
        const until = performance.now() + 5000
        for (;;) {
            let retry: unknown
            try {
                const file = await (await root.getFileHandle(name)).getFile()
                if (file.size === 0) retry = 'empty'
                else {
                    const reader = await ZipReader.open(file)
                    const entry = reader.get('project.json')!
                    const bytes = await reader.read(entry, { maxSize: 4_000_000 })
                    return JSON.parse(new TextDecoder().decode(bytes)) as Row
                }
            } catch (error) {
                if (!['NotReadableError', 'NotFoundError'].includes((error as Error).name))
                    throw error
                retry = error
            }
            if (performance.now() > until)
                throw new Error(
                    `${name} was still ${retry === 'empty' ? 'empty' : 'unreadable'} after 5 s`,
                    retry === 'empty' ? undefined : { cause: retry },
                )
            await new Promise((resolve) => setTimeout(resolve, 50))
        }
    }, name)

/** Queues what the override's next pickers return; null dismisses one. */
export const queuePicks = (page: Page, picks: (string | null)[]) =>
    page.evaluate((picks) => {
        localStorage.setItem('nse.test.picks', JSON.stringify(picks))
    }, picks)

/** Every picker call the override logged. */
export const pickerCalls = (page: Page) =>
    page.evaluate(() => JSON.parse(localStorage.getItem('nse.test.pickerCalls') ?? '[]') as Row[])

/**
 * Holds the open's import until `releaseImport`, however slow the page is: at batch `n` (the
 * first by default), or with `'resume'` at a resumed import's read of the file, before the worker
 * has opened it. A spec that never releases it reloads or closes the page with the import pending.
 */
export const holdImport = (page: Page, at: number | 'resume' = 0) =>
    page.evaluate(async (at) => {
        const { storageWorker } = await import('/src/local/start.ts')
        const worker = storageWorker!
        const call = worker.call.bind(worker)
        let release = () => {}
        const gate = new Promise<void>((resolve) => (release = resolve))
        ;(window as unknown as { releaseImport: () => void }).releaseImport = release
        worker.call = (async (method: string, ...rest: unknown[]) => {
            const held =
                at === 'resume'
                    ? method === 'openResume'
                    : method === 'openBatch' && (rest[0] as { n: number }).n === at
            if (held) await gate
            return (call as (...args: unknown[]) => unknown)(method, ...rest)
        }) as typeof worker.call
    }, at)

export const releaseImport = (page: Page) =>
    page.evaluate(() => (window as unknown as { releaseImport: () => void }).releaseImport())

/**
 * Reload during an open. Return a function to let startup past this session's import lock.
 * Hold the import at the file read (Undo) or first batch (Save). For an orphan, startup
 * finds the lock busy once, so only a later Save can resume it.
 */
export const reloadPendingImport = async (page: Page, at: 'resume' | 'batch' | 'orphan') => {
    const { sessionId, file } = await sessionOf(page)
    const { chainId } = await chainOf(page)
    const { handles } = await rows(page, ['handles'])
    const entry = handles!.find((row) => row.value.chainId === chainId)!
    const { testHandle } = entry.value.handle as { testHandle: string }
    type Gate = { continueImport: () => void }
    await page.addInitScript(
        ({ testHandle, name, sessionId, orphan }) => {
            // The override stores the token. The new page needs its own readable handle.
            const opfs = async () => (await navigator.storage.getDirectory()).getFileHandle(name)
            const handle = {
                kind: 'file',
                name,
                getFile: async () => (await opfs()).getFile(),
                queryPermission: () => Promise.resolve('granted'),
                isSameEntry: (other: { name?: string }) => Promise.resolve(other.name === name),
            }
            window.nseTestHandles = new Map([
                [testHandle, handle as unknown as FileSystemFileHandle],
            ])

            type Args = [string, LockOptions, LockGrantedCallback<unknown>]
            const locks = navigator.locks
            locks.request = new Proxy(locks.request, {
                apply(request, target: unknown, args: Args) {
                    const run = () => Reflect.apply(request, target, args)
                    if (args[0] !== 'nse-import:' + sessionId || !args[1].ifAvailable) return run()
                    locks.request = request
                    const gate = window as unknown as Gate
                    return new Promise<void>((release) => (gate.continueImport = release)).then(
                        () => (orphan ? args[2](null) : run()),
                    )
                },
            })
        },
        { testHandle, name: file!.name, sessionId, orphan: at === 'orphan' },
    )
    await page.reload()
    await waitForStartup(page)
    await holdImport(page, at === 'resume' ? 'resume' : 0)
    await page.waitForFunction(() => 'continueImport' in window, undefined, { timeout: 10_000 })
    const { sessions } = await rows(page, ['sessions'])
    expect((await sessionOf(page)).sessionId).toBe(sessionId)
    expect(sessions!.find(({ value }) => value.id === sessionId)?.value.importPending).toBe(true)
    expect(await importing(page)).toBe(false)
    return async () => {
        await page.evaluate(() => (window as unknown as Gate).continueImport())
        await expect.poll(() => importing(page)).toBe(at !== 'orphan')
    }
}

/** Whether this tab runs the open session's import. */
export const importing = (page: Page) =>
    page.evaluate(async () => {
        const { session } = await import('/src/history/session.ts')
        const { isImporting } = await import('/src/local/open/importLoop.ts')
        return isImporting(session.value.sessionId)
    })

export const rows = (page: Page, stores: string[]) =>
    page.evaluate(
        (stores) =>
            window.nseStorageTest!.worker.call('testRows', stores) as Promise<
                Record<string, { key: unknown; value: Row }[]>
            >,
        stores,
    )

export const sessionOf = (page: Page) =>
    page.evaluate(async () => {
        const { session } = await import('/src/history/session.ts')
        return session.value
    })

/** The chain record whose head is the open session. */
export const chainOf = async (page: Page) => {
    const { sessionId } = await sessionOf(page)
    const { chains } = await rows(page, ['chains'])
    return chains!.find((row) => row.value.head === sessionId)!.value
}

export const notice = (page: Page) => page.locator('.notification, .notification-pill')

/** The open Save dialog, by its title. */
export const saveDialog = (page: Page, title = en.commands.save.title) =>
    page.getByRole('dialog', { name: title, exact: true })

/** Fills the Save dialog's File Name and presses Save. */
export const submitSave = async (page: Page, name?: string, title?: string) => {
    const dialog = saveDialog(page, title)
    await expect(dialog).toBeVisible()
    if (name !== undefined) await dialog.getByRole('textbox').fill(name)
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
}

/** Presses p, Save's key, with the chart focused. */
export const pressSave = async (page: Page) => {
    await page
        .locator('canvas.editor-chart')
        .focus()
        .catch(() => undefined)
    await page.keyboard.press('p')
}

/** Waits for every pending flush, so storage holds what the tab does. */
export const flushed = (page: Page) =>
    page.evaluate(async () => {
        const flusher = window.nseFlushTest?.flusher
        await flusher?.flush({ strict: true })
    })

/** Pauses the next write at a named point (`savePoint`); `release` lets it go on. */
export const pauseAt = (page: Page, point: string) =>
    page.evaluate((point) => localStorage.setItem('nse.test.savePause', point), point)

/** Waits until a page's write reached a point. */
export const reached = (page: Page, point: string) =>
    expect.poll(() => page.evaluate(() => window.nseSaveTest?.reached ?? [])).toContain(point)

/** Stops pausing (the key is the context's), leaving a paused write waiting for `release`. */
export const unpause = (page: Page) =>
    page.evaluate(() => localStorage.removeItem('nse.test.savePause'))

export const release = (page: Page) =>
    page.evaluate(() => {
        localStorage.removeItem('nse.test.savePause')
        window.nseSaveTest?.release()
    })

/** Whether closing the page now would raise the browser's prompt (the handler held the event). */
export const prompts = (page: Page) =>
    page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(event)
        return event.defaultPrevented
    })

/** The chain record of a chain, by id. */
export const chainById = async (page: Page, chainId: unknown) => {
    const { chains } = await rows(page, ['chains'])
    return chains!.map((row) => row.value).find((row) => row.chainId === chainId)
}

export const undo = (page: Page) =>
    page.evaluate(async () => {
        const { undoState } = await import('/src/history/index.ts')
        undoState()
    })

/**
 * Edits, undoes and edits again, so one state leaves the stack: cleanup could take its row
 * (`thinUndone`).
 */
export const editPastUndo = async (page: Page, beat: number) => {
    await edit(page, beat)
    await edit(page, beat + 1)
    await undo(page)
    await edit(page, beat + 2)
}

/** Cleanup under pressure, as a test hook: an undone row (`editPastUndo`) made `kept: false`. */
export const thinUndone = async (page: Page) => {
    await flushed(page)
    const { entries } = await rows(page, ['entries'])
    const all = entries!
        .map((row) => row.value)
        .sort((a, b) =>
            a.sessionId === b.sessionId
                ? (a.seq as number) - (b.seq as number)
                : String(a.sessionId).localeCompare(String(b.sessionId)),
        )
    const undone = all.find(
        (row, i) =>
            row.kind === 'edit' &&
            all[i + 1]?.kind === 'undo' &&
            all[i + 1]?.sessionId === row.sessionId,
    )
    expect(undone).toBeDefined()
    return page.evaluate(
        (key) => window.nseStorageTest!.worker.call('testThin', key) as Promise<boolean>,
        { sessionId: undone!.sessionId as string, seq: undone!.seq as number },
    )
}

/**
 * Makes the storage worker's builds (`buildSave`) wait `ms` first, or fail when `ms` is `'fail'`,
 * or fail once and then run (`'failOnce'`), as a slow chart or a worker restart would;
 * `undefined` puts the worker's own call back.
 */
export const builds = (page: Page, ms: number | 'fail' | 'failOnce' | undefined) =>
    page.evaluate((ms) => {
        type Call = (method: string, ...rest: unknown[]) => Promise<unknown>
        const worker = window.nseStorageTest!.worker as unknown as { call: Call; ownCall?: Call }
        worker.ownCall ??= worker.call.bind(worker)
        const own = worker.ownCall
        let failures = ms === 'failOnce' ? 1 : ms === 'fail' ? Infinity : 0
        worker.call =
            ms === null
                ? own
                : (method, ...rest) => {
                      if (method !== 'buildSave') return own(method, ...rest)
                      if (failures > 0) {
                          failures--
                          return Promise.reject(new Error('The storage worker restarted'))
                      }
                      return typeof ms === 'number'
                          ? new Promise((resolve) => setTimeout(resolve, ms)).then(() =>
                                own(method, ...rest),
                            )
                          : own(method, ...rest)
                  }
    }, ms ?? null)

/** Whether the open session still holds a Save's reserved `seq` (edits after it wait). */
export const saveReserved = (page: Page) =>
    page.evaluate(
        () =>
            (window.nseFlushTest?.flusher as unknown as { session?: { reserved?: number } })
                ?.session?.reserved !== undefined,
    )

/**
 * Waits until the Save that wrote the file has stored its `save` entry. The file shows a write
 * before that, so call it once the file does, and before reading storage.
 */
export const saveStored = async (page: Page) => {
    await expect.poll(() => saveReserved(page)).toBe(false)
    await flushed(page)
}

/** The "Preparing…" dialog of a file, also once it says "Ready:" and waits for the press. */
export const preparingDialog = (page: Page, name = 'coconut.nxsp') =>
    page.getByRole('dialog').filter({
        hasText: new RegExp(`(Preparing|Ready:) ${name.replaceAll('.', '\\.')}`),
    })

/** What a platform that refuses picked files refuses, as Chrome for Android does. */
export type Refusal = {
    /** The name the picker gives the file, as when the user renames it; the suggestion by default. */
    as?: string
    /**
     * `getFile()` on the picked handle: always, once its write has closed, or while
     * `window.refuseReads` is true.
     */
    read?: 'always' | 'afterClose' | 'onFlag'
    /** One step of writing it. */
    write?: 'create' | 'write' | 'close'
}

/**
 * Before the page loads: `showSaveFilePicker` returns an emptied OPFS file of the suggested name,
 * its handle refusing what `refusal` names with the browser's `NotAllowedError`. Use with
 * `start(page, { fileSystemAccess: true })`. Reading the file through another handle
 * (`readFile`) still works. Each pick's name is added to `window.refusingPicks`.
 */
export const refusingPicker = (page: Page, refusal: Refusal) =>
    page.addInitScript((refusal: Refusal) => {
        const refused = () =>
            Promise.reject(
                new DOMException(
                    'The request is not allowed by the user agent or the platform in the current context.',
                    'NotAllowedError',
                ),
            )
        const picks: string[] = []
        Reflect.set(window, 'refusingPicks', picks)
        Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true,
            value: async (options: { suggestedName?: string }) => {
                const name = refusal.as ?? options.suggestedName ?? 'Untitled'
                picks.push(name)
                const root = await navigator.storage.getDirectory()
                const handle = await root.getFileHandle(name, { create: true })
                // The picker empties the file it returns.
                const emptying = await handle.createWritable()
                await emptying.close()
                let closed = false
                const getFile = handle.getFile.bind(handle)
                const createWritable = handle.createWritable.bind(handle)
                Object.defineProperty(handle, 'getFile', {
                    value: () =>
                        refusal.read === 'always' ||
                        (refusal.read === 'afterClose' && closed) ||
                        (refusal.read === 'onFlag' && Reflect.get(window, 'refuseReads') === true)
                            ? refused()
                            : getFile(),
                })
                Object.defineProperty(handle, 'createWritable', {
                    value: async (options?: FileSystemCreateWritableOptions) => {
                        if (refusal.write === 'create') return refused()
                        const writable = await createWritable(options)
                        const write = writable.write.bind(writable)
                        const close = writable.close.bind(writable)
                        Object.defineProperty(writable, 'write', {
                            value: (data: FileSystemWriteChunkType) =>
                                refusal.write === 'write' ? refused() : write(data),
                        })
                        Object.defineProperty(writable, 'close', {
                            value: async () => {
                                if (refusal.write === 'close') return refused()
                                await close()
                                closed = true
                            },
                        })
                        return writable
                    },
                })
                return handle
            },
        })
    }, refusal)

/** The names `refusingPicker`'s picker returned, in order. */
export const refusingPicks = (page: Page) =>
    page.evaluate(() => Reflect.get(window, 'refusingPicks') as string[])

/** A chain's pick marker in the `nse-pick` database, read without removing it; null when none. */
export const pickMarkerOf = (page: Page, chainId: string) =>
    page.evaluate(
        (chainId) =>
            new Promise<{ chainId: string; surface: string; at: number } | null>((resolve) => {
                const request = indexedDB.open('nse-pick', 1)
                request.onupgradeneeded = () => request.result.createObjectStore('pick')
                request.onsuccess = () => {
                    const read = request.result.transaction('pick').objectStore('pick').get(chainId)
                    read.onsuccess = () => {
                        resolve(
                            (read.result as { chainId: string; surface: string; at: number }) ??
                                null,
                        )
                        request.result.close()
                    }
                }
            }),
        chainId,
    )
