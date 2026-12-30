import { realClearTimeout, realSetTimeout, withFakeClock } from './clock'
import { check, type Facts } from './invariants'
import { activation, createWorld, flow, settle, type Setup, type World } from './world'

const { exportByPicker } = await import('../../../src/editor/commands/exportLevel/flow')
const { FileError } = await import('../../../src/platform')

/**
 * `opened`, `chart` and `partial` are the file the session was opened from: level data, a chart
 * that is not level data, and level data with parts left out (Save accepts all three).
 */
const FILES = {
    own: 'own.nxsp',
    other: 'other.nxsp',
    unknown: 'unknown.nxsp',
    fresh: 'fresh.nxsp',
    target: 'target.nsld',
    opened: 'opened.nsld',
    chart: 'opened.nsld',
    partial: 'opened.nsld',
    dismiss: 'cancel',
}

type PickName = keyof typeof FILES
const allPicks = Object.keys(FILES) as PickName[]

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type PathDef = {
    id: string
    family: 'save' | 'export' | 'download'
    setup: Setup
    picks: PickName[]
    /** The user answers a Save dialog before picking a file. */
    dialog: boolean
    /** Opens a save picker. */
    picker: boolean
    /** What the user answers before the picker: the conflict or not-found choice. */
    answer?: (w: World) => void
    /** Starts the flow; resolves when it ends. */
    run: (w: World) => Promise<unknown>
}

const exportContext = (w: World) => {
    const controller = new AbortController()
    w.exportAbort = controller
    return {
        ui: w.exportUi,
        build: () => w.exportBuild(),
        suggestedName: 'LevelData.nsld',
        types: [],
        leave: () => undefined,
        ready: () => w.exportReady(),
        signal: controller.signal,
        committed: () => {
            w.committed = true
        },
    }
}

const exportFlow = (w: World) => exportByPicker(exportContext(w))

export const PATHS: PathDef[] = [
    {
        id: 'save-first',
        family: 'save',
        setup: { own: 'unbound' },
        picks: allPicks.filter((pick) => pick !== 'own'),
        dialog: true,
        picker: true,
        run: () => flow.save(),
    },
    {
        id: 'save-as',
        family: 'save',
        setup: { own: 'bound' },
        picks: allPicks,
        dialog: true,
        picker: true,
        run: () => flow.saveAs(),
    },
    {
        id: 'save-as/reloaded',
        family: 'save',
        setup: { own: 'bound', held: false },
        picks: ['own', 'other', 'partial', 'opened', 'dismiss'],
        dialog: true,
        picker: true,
        run: () => flow.saveAs(),
    },
    {
        id: 'save-as/ahead',
        family: 'save',
        // The own file changed on disk since the binding: Save As replaces it with a new document.
        setup: { own: 'bound', ownDisk: 'ahead' },
        picks: ['own', 'other', 'opened', 'dismiss'],
        dialog: true,
        picker: true,
        run: () => flow.saveAs(),
    },
    {
        id: 'separate',
        family: 'save',
        setup: { own: 'bound', ownDisk: 'ahead' },
        picks: allPicks,
        // The conflict dialog's choice, not a Save dialog, starts it.
        dialog: false,
        picker: true,
        answer: (w) => {
            w.answers.conflict.push('separate')
        },
        run: () => flow.save(),
    },
    {
        id: 'notfound-saveas',
        family: 'save',
        setup: { own: 'missing' },
        picks: ['own', 'other', 'unknown', 'fresh', 'dismiss', 'opened'],
        dialog: true,
        picker: true,
        answer: (w) => {
            w.answers.notFound.push('saveAs')
        },
        run: () => flow.save(),
    },
    {
        id: 'save-to-file',
        family: 'save',
        setup: { own: 'bound' },
        picks: allPicks,
        dialog: true,
        picker: true,
        run: () => flow.saveToFile('session-other'),
    },
    {
        id: 'write-back',
        family: 'save',
        setup: { own: 'bound' },
        picks: ['own'],
        dialog: false,
        picker: false,
        run: () => flow.save(),
    },
    {
        id: 'download',
        family: 'download',
        setup: { platform: 'download', own: 'unbound' },
        picks: ['dismiss'],
        dialog: true,
        picker: false,
        run: () => flow.save(),
    },
    {
        id: 'download-again',
        family: 'download',
        setup: { platform: 'download', own: 'bound' },
        picks: ['dismiss'],
        dialog: false,
        picker: false,
        run: () => flow.save(),
    },
    {
        id: 'export',
        family: 'export',
        setup: { own: 'bound' },
        picks: allPicks,
        dialog: false,
        picker: true,
        run: exportFlow,
    },
    {
        id: 'export/reloaded',
        family: 'export',
        setup: { own: 'bound', held: false },
        picks: ['own', 'other', 'partial', 'chart', 'dismiss'],
        dialog: false,
        picker: true,
        run: exportFlow,
    },
    {
        id: 'export/ahead',
        family: 'export',
        setup: { own: 'bound', ownDisk: 'ahead' },
        picks: ['own', 'chart', 'dismiss'],
        dialog: false,
        picker: true,
        run: exportFlow,
    },
]

type Armed = {
    /** Background work the cell joins before it ends. */
    driver?: Promise<unknown>
    facts?: Partial<Facts>
    /** Undoes what the fault set up outside the world, before the invariants are checked. */
    cleanup?: () => void
    /** The fault must have taken effect, else the cell proved nothing (a harness fault). */
    effective?: () => boolean
}

type FaultDef = {
    id: string
    applies: (path: PathDef, pick: PickName) => boolean
    setup?: Partial<Setup>
    arm: (w: World, path: PathDef, pick: PickName) => Armed | void
}

const picksFile = (path: PathDef, pick: PickName) => path.picker && pick !== 'dismiss'
const writesFile = (path: PathDef, pick: PickName) =>
    path.family !== 'download' && pick !== 'dismiss'
const waitsForImport = (path: PathDef, pick: PickName) => !path.picker || pick !== 'dismiss'
/** Save builds again under the picked name. Export builds once. */
const rebuilds = (path: PathDef, pick: PickName) => path.family === 'save' && picksFile(path, pick)
/** A picker of the Save family that reserves: Export and Recent Sessions' Save… reserve nothing of their own. */
const reserves = (path: PathDef) =>
    path.picker && path.family === 'save' && path.id !== 'save-to-file'

const refuse = (w: World, n: (call: number) => boolean, refused: string) =>
    w.behaviour.set('buildSave', (call) => (n(call) ? { refuse: refused } : undefined))
const throwOn = (w: World, n: (call: number) => boolean) =>
    w.behaviour.set('buildSave', (call) => (n(call) ? 'throw' : undefined))

/** Waits for our lock request to queue, then runs `during`, then lets the other tab go. */
const holdThen = (
    w: World,
    mode: 'exclusive' | 'shared',
    during: () => void | Promise<void>,
): Armed => {
    const holder = w.otherTab(mode)
    let contended = false
    const driver = (async () => {
        await holder.got
        await w
            .until(
                () => w.manager.snapshot().pending.some((p) => p.clientId === w.ours.name),
                'our lock request',
            )
            .then(() => {
                contended = true
            })
            .catch(() => undefined)
        await during()
        holder.release()
        await holder.done
    })()
    return { driver, effective: () => contended }
}

/** Waits for a "Preparing…" dialog to be open, which a slow step opens on a one-second timer. */
const dialogOpen = (w: World) =>
    w.until(() => w.preparing.some((entry) => entry.open), 'Preparing…').catch(() => undefined)

/** A fault at a point of the platform's write: once, or on every write. */
const failWrite = (
    w: World,
    at: 'checked' | 'beforeClose' | 'closed',
    error: () => Error,
    sticky: boolean,
) => {
    let fired = false
    w.mock.fault = (point) => {
        if (point !== at || (fired && !sticky)) return
        fired = true
        throw error()
    }
}

/** The name the last picker opening returned. */
const pickedName = (w: World) => w.openings.at(-1)?.name

export const FAULTS: FaultDef[] = [
    {
        id: 'none',
        applies: () => true,
        arm: () => undefined,
    },
    {
        id: 'dialog-cancelled',
        applies: (path, pick) => path.dialog && pick === 'dismiss',
        arm: (w) => {
            w.answers.saveDialog.length = 0
            w.answers.saveDialog.push(undefined)
            return { facts: { cancelled: true } }
        },
    },
    {
        id: 'owners-unread',
        applies: picksFile,
        arm: (w) => {
            w.behaviour.set('listHandleOwners', () => 'throw')
        },
    },
    {
        id: 'build-refused',
        applies: (_path, pick) => ['own', 'dismiss'].includes(pick),
        arm: (w) => refuse(w, (n) => n === 1, 'needsNewer'),
    },
    {
        id: 'build-refused-importing',
        applies: (_path, pick) => pick === 'dismiss',
        arm: (w) => refuse(w, (n) => n === 1, 'importing'),
    },
    {
        id: 'build-fails',
        applies: (_path, pick) => ['own', 'dismiss'].includes(pick),
        arm: (w) => throwOn(w, (n) => n === 1),
    },
    {
        id: 'rebuild-refused',
        applies: rebuilds,
        arm: (w) => refuse(w, (n) => n === 2, 'plan'),
    },
    {
        id: 'rebuild-fails',
        applies: rebuilds,
        arm: (w) => throwOn(w, (n) => n >= 2),
    },
    {
        id: 'rebuild-fails-once',
        applies: rebuilds,
        arm: (w) => throwOn(w, (n) => n === 2),
    },
    {
        id: 'write-check-conflict',
        applies: writesFile,
        arm: (w) =>
            failWrite(
                w,
                'checked',
                () => new FileError('conflict', 'changed on disk', undefined, 'check'),
                false,
            ),
    },
    {
        id: 'write-denied',
        applies: writesFile,
        arm: (w) => failWrite(w, 'checked', () => new FileError('denied', 'Not allowed'), true),
    },
    {
        id: 'write-io',
        applies: writesFile,
        arm: (w) =>
            failWrite(w, 'beforeClose', () => new FileError('io', 'The write failed'), false),
    },
    {
        id: 'write-io-sticky',
        applies: writesFile,
        arm: (w) =>
            failWrite(w, 'beforeClose', () => new FileError('io', 'The write failed'), true),
    },
    {
        id: 'write-no-space',
        applies: writesFile,
        arm: (w) => failWrite(w, 'beforeClose', () => new FileError('no-space', 'No space'), true),
    },
    {
        id: 'write-readback',
        applies: writesFile,
        arm: (w) =>
            failWrite(
                w,
                'closed',
                () => new FileError('io', 'The read-back failed', undefined, 'readBack'),
                false,
            ),
    },
    {
        id: 'lock-held',
        applies: writesFile,
        arm: (w) => holdThen(w, 'exclusive', () => undefined),
    },
    {
        id: 'lock-held-write',
        applies: picksFile,
        arm: (w) =>
            holdThen(w, 'exclusive', () => {
                const name = pickedName(w)
                if (name)
                    w.mock.writeFile(name, new Blob(['bytes another tab or a sync client wrote']))
            }),
    },
    {
        id: 'lock-shared-held',
        applies: picksFile,
        arm: (w) => holdThen(w, 'shared', () => undefined),
    },
    {
        id: 'reservation-held',
        applies: (path, pick) =>
            (reserves(path) || ['export', 'write-back', 'download-again'].includes(path.id)) &&
            path.id !== 'save-first' &&
            ['own', 'dismiss'].includes(pick),
        arm: (w, path) => {
            const session = w.session
            const held = { session, seq: 99, wall: 0 }
            const cleanup = () => {
                session.reserved = undefined
            }
            if (['separate', 'notfound-saveas'].includes(path.id)) {
                // These begin as a write-back, which takes its own reservation first and never
                // waits: the other flow takes the session's right after it.
                const take = w.flusher.reserveSave
                let calls = 0
                w.flusher.reserveSave = () => {
                    if (++calls === 2) session.reserved = held
                    return take()
                }
            } else session.reserved = held
            // A path that reserves outside a hold waits for it, in "Preparing…": the other flow
            // ends its reservation once that dialog shows, and the Save goes on. The write-back
            // reserves inside its hold and does not wait, and Export takes no reservation.
            if (path.id === 'export' || path.id === 'write-back') return { cleanup }
            const driver = (async () => {
                await dialogOpen(w)
                cleanup()
            })()
            return { driver, cleanup, effective: () => w.preparing.length > 0 }
        },
    },
    {
        id: 'commit-forks',
        applies: (path) =>
            reserves(path) || ['write-back', 'download-again', 'download'].includes(path.id),
        arm: (w, path) => {
            // What a continuation's first commit can do: another session is open afterwards.
            const fork = { ...w.session, id: 'session-fork' } as typeof w.session
            // A Save that starts as a write-back commits once before the picker flow commits.
            const at = ['separate', 'notfound-saveas'].includes(path.id) ? 2 : 1
            let commits = 0
            w.flusher.flush = () => {
                if (++commits === at) w.flusher.session = fork
                return Promise.resolve()
            }
            // Nothing is written; the Save dialog for the session now open shows (and is
            // cancelled): a second one on a path that began with its own dialog.
            const own = path.dialog ? 1 : 0
            return {
                facts: { cancelled: true },
                effective: () =>
                    w.dialogs.filter((dialog) => dialog.kind === 'saveDialog').length > own,
            }
        },
    },
    {
        id: 'revoke-fails',
        applies: (path, pick) => path.picker && ['other', 'unknown', 'own', 'fresh'].includes(pick),
        arm: (w, path, pick) => {
            let calls = 0
            w.on('worker:revokeOwner', () => {
                calls++
            })
            w.behaviour.set('revokeOwner', () => 'throw')
            // The picks with an owner the path revokes: another chain's file, and the chain's own
            // for a path that is not a Save of it.
            const revokes =
                path.id === 'save-to-file' || path.family === 'export'
                    ? ['own', 'other']
                    : ['other']
            return {
                effective: () => calls > 0 || !revokes.includes(pick),
                get facts() {
                    // A revocation that was tried and failed leaves the stale record for I9.
                    return calls > 0 ? { staleOwnership: true } : {}
                },
            }
        },
    },
    {
        id: 'worker-record-fails',
        applies: (path) => path.id === 'write-back' || path.id === 'save-as',
        arm: (w) => {
            w.behaviour.set('readChainRecord', () => 'throw')
        },
    },
    {
        id: 'activation-lapsed-build',
        applies: rebuilds,
        arm: (w) => {
            w.on('worker:buildSave', (n) => {
                if (n === 1) activation.active = false
            })
            return { effective: () => w.log.some((line) => line.startsWith('ready:')) }
        },
    },
    {
        id: 'activation-lapsed-export-build',
        applies: (path, pick) => path.family === 'export' && pick !== 'dismiss',
        arm: (w) => {
            w.exportBuildHook = () => {
                activation.active = false
            }
        },
    },
    {
        id: 'activation-lapsed-cancel',
        applies: rebuilds,
        arm: (w) => {
            w.readyByHand()
            w.on('worker:buildSave', (n) => {
                if (n === 1) activation.active = false
            })
            w.on('ui:ready', () => {
                w.cancelled = w.cancel() || w.cancelled
            })
            return {
                effective: () => w.cancelled,
                get facts() {
                    return { cancelled: w.cancelled }
                },
            }
        },
    },
    {
        id: 'import-running',
        applies: waitsForImport,
        arm: (w) => {
            const imp = w.startImport()
            const driver = (async () => {
                await dialogOpen(w)
                await sleep(30)
                imp.finish()
                await imp.run
            })()
            return { driver, effective: () => w.preparing.length > 0 }
        },
    },
    {
        id: 'import-running-cancel',
        applies: waitsForImport,
        arm: (w) => {
            const imp = w.startImport()
            const driver = (async () => {
                await dialogOpen(w)
                await sleep(10)
                w.cancelled = w.cancel()
                await sleep(20)
                imp.finish()
                await imp.run
            })()
            return {
                driver,
                effective: () => w.cancelled,
                get facts() {
                    return { cancelled: w.cancelled }
                },
            }
        },
    },
    {
        id: 'activation-lapsed-import',
        applies: picksFile,
        arm: (w) => {
            const imp = w.startImport()
            const driver = (async () => {
                await dialogOpen(w)
                await sleep(30)
                activation.active = false
                imp.finish()
                await imp.run
            })()
            return { driver, effective: () => w.log.some((line) => line.startsWith('ready:')) }
        },
    },
    {
        id: 'import-other-running',
        applies: picksFile,
        arm: (w) => {
            const imp = w.startOtherImport()
            const driver = (async () => {
                await dialogOpen(w)
                await sleep(30)
                imp.finish()
                await imp.run
            })()
            return { driver, effective: () => w.preparing.length > 0 }
        },
    },
    {
        id: 'import-pending-never-starts',
        applies: (path, pick) =>
            pick === 'own' && ['save-as', 'export', 'write-back'].includes(path.id),
        arm: (w) => {
            w.pendingImports.add(w.session.id)
        },
    },
    {
        id: 'cancel-build',
        applies: (path, pick) => ['own', 'dismiss'].includes(pick) && path.family !== 'export',
        arm: (w) => {
            w.on('worker:buildSave', async (n) => {
                if (n !== 1) return
                // The dialog opens a second into the build, on its own timer.
                await dialogOpen(w)
                w.cancelled = w.cancel()
            })
            return {
                effective: () => w.cancelled,
                get facts() {
                    return { cancelled: w.cancelled && !w.committedWrite() }
                },
            }
        },
    },
    {
        id: 'cancel-build-done',
        applies: (path, pick) => ['own', 'dismiss'].includes(pick) && path.family !== 'export',
        arm: (w) => {
            w.on('worker:buildSave', async (n) => {
                if (n === 1) await dialogOpen(w)
            })
            w.on('worker:buildSave:after', (n) => {
                if (n === 1) w.cancelled = w.cancel()
            })
            return {
                effective: () => w.cancelled,
                get facts() {
                    return { cancelled: w.cancelled && !w.committedWrite() }
                },
            }
        },
    },
    {
        id: 'export-cancel',
        applies: (path, pick) => path.family === 'export' && ['own', 'dismiss'].includes(pick),
        arm: (w) => {
            w.exportBuildHook = () => {
                w.cancelled = true
                w.exportAbort?.abort()
            }
            return {
                effective: () => w.cancelled,
                get facts() {
                    return { cancelled: w.cancelled, unwritten: true }
                },
            }
        },
    },
    {
        id: 'export-cancel-after-pick',
        applies: (path, pick) => path.family === 'export' && pick !== 'dismiss',
        arm: (w) => {
            const driver = w.atPoint('picked', () => {
                w.cancelled = true
                w.exportAbort?.abort()
            })
            return { driver, effective: () => w.cancelled, facts: { written: true } }
        },
    },
    {
        id: 'permission-denied',
        applies: (path) => path.id === 'write-back',
        arm: (w) => {
            w.tune.writePermission = 'denied'
        },
    },
]

// ----------------------------------------------------------------------------------------
// Running a cell.

const HANG_MS = 60_000

/** Exits known not to have written: no marker may stay for them (I7). */
const UNWRITTEN = new Set([
    'none',
    'dialog-cancelled',
    'owners-unread',
    'build-refused',
    'build-refused-importing',
    'build-fails',
    'rebuild-refused',
    'rebuild-fails',
    'cancel-build',
    'cancel-build-done',
    'import-running-cancel',
    'import-pending-never-starts',
    'activation-lapsed-cancel',
    'write-denied',
    'permission-denied',
])

const runCellCore = async (path: PathDef, pick: PickName, fault: FaultDef) => {
    const setup: Setup = { ...path.setup, ...fault.setup }
    if (pick === 'opened' || pick === 'chart' || pick === 'partial')
        setup.opened =
            pick === 'chart' ? 'notProject' : pick === 'partial' ? 'partial' : 'levelData'
    const w = await createWorld(setup)
    if (path.picker) w.pick(FILES[pick])
    if (path.dialog)
        w.answers.saveDialog.push({
            action: 'save',
            fileName: 'out.nxsp',
            history: true,
            bgm: true,
        })
    path.answer?.(w)
    const armed = fault.arm(w, path, pick) ?? {}
    const timeout = Symbol('hang')
    let hung = false
    const flowRun = path.run(w).catch((error: unknown) => {
        w.errors.push(error)
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
        flowRun,
        new Promise<symbol>((resolve) => {
            timer = realSetTimeout(() => resolve(timeout), HANG_MS)
        }),
    ])
    realClearTimeout(timer)
    if (result === timeout) {
        hung = true
        w.cancel()
        w.press()
    }
    if (armed.driver) {
        await Promise.race([
            armed.driver.catch(() => undefined),
            new Promise<void>((resolve) => {
                timer = realSetTimeout(resolve, 3000)
            }),
        ])
        realClearTimeout(timer)
    }
    await settle()
    const facts: Facts = {
        unwritten: UNWRITTEN.has(fault.id),
        ...(armed.facts ?? {}),
    }
    armed.cleanup?.()
    const violations = await check(w, facts)
    if (armed.effective && !armed.effective())
        violations.push({ invariant: 'harness', detail: `${fault.id} did not take effect` })
    if (fault.id === 'none' && w.mock.saveTargets.length)
        violations.push({ invariant: 'harness', detail: 'a queued pick was never used' })
    if (hung)
        violations.push({ invariant: 'hang', detail: `the flow had not ended after ${HANG_MS} ms` })
    return {
        violations,
        writes: w.writes.map((write) => write.name),
    }
}

export const runCell = (path: PathDef, pick: PickName, fault: FaultDef) =>
    withFakeClock((clock) => clock.driveUntil(runCellCore(path, pick, fault)))

export function* cells() {
    for (const path of PATHS)
        for (const pick of path.picks)
            for (const fault of FAULTS) if (fault.applies(path, pick)) yield { path, pick, fault }
}
