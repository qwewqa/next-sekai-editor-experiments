import type { Locator, Page } from '@playwright/test'

export type Seed = [name: string, folder?: string][]

/**
 * Loads the notes fixture with these groups, in folders by name. The first two
 * groups own the fixture's notes. Folders sit at their first member, or at the
 * end when empty.
 */
export const seedGroups = (page: Page, groups: Seed, emptyFolders: string[] = []) =>
    page.evaluate(
        ({ groups, emptyFolders }) => {
            const { history, view, fixtures, settings } = window.editorTest
            const chart = structuredClone(fixtures.notes)
            chart.isDynamicStages = true
            const folderIds = new Map<string, number>()
            const folderOf = (name: string) => {
                let id = folderIds.get(name)
                if (id === undefined) folderIds.set(name, (id = 9000 + folderIds.size))
                return id
            }
            chart.groups = new Map(
                groups.map(([name, folder], i) => [
                    (i < 2 ? i + 1 : 1000 + i) as never,
                    folder === undefined ? { name } : { name, folderId: folderOf(folder) as never },
                ]),
            )
            for (const name of emptyFolders) folderOf(name)
            chart.groupFolders = new Map(
                [...folderIds].map(([name, id]) => [
                    id as never,
                    { name, index: emptyFolders.includes(name) ? Infinity : 0 },
                ]),
            )
            history.resetState(false, chart, 0, { sourceName: 'folders.json' })
            view.groupId = undefined
            view.stageId = undefined
            view.groupVisibility = new Map()
            view.stageVisibility = new Map()
            settings.showGroups = true
        },
        { groups, emptyFolders },
    )

/** The groups as a compact tree: `name` or `[Folder: a b]`. */
export const tree = (page: Page) =>
    page.evaluate(() => {
        const { groups, groupFolders } = window.editorTest.history.state.value
        const parts: string[] = []
        let open: number | undefined
        const close = () => {
            if (open !== undefined) parts[parts.length - 1] += ']'
            open = undefined
        }
        const emptyAt = new Map<number, string[]>()
        const used = new Set([...groups.values()].flatMap(({ folderId }) => folderId ?? []))
        for (const [id, folder] of groupFolders)
            if (!used.has(id))
                emptyAt.set(folder.index, [...(emptyAt.get(folder.index) ?? []), folder.name])
        let index = 0
        for (const { name, folderId } of groups.values()) {
            for (const empty of emptyAt.get(index) ?? []) {
                close()
                parts.push(`[${empty}:]`)
            }
            index++
            if (folderId !== open) {
                close()
                if (folderId !== undefined) {
                    parts.push(`[${groupFolders.get(folderId)?.name}: ${name}`)
                    open = folderId
                    continue
                }
            } else if (folderId !== undefined) {
                parts[parts.length - 1] += ` ${name}`
                continue
            }
            parts.push(name)
        }
        close()
        for (const [at, names] of emptyAt)
            if (at >= index) for (const n of names) parts.push(`[${n}:]`)
        return parts.join(' ')
    })

export const panel = (page: Page) => page.locator('#workspace-panel-groups')

export const nameButton = (scope: Locator, name: string) =>
    scope.locator('.manager-name').filter({
        has: scope.page().locator('.manager-label', { hasText: new RegExp(`^${name}$`) }),
    })

export const undo = (page: Page) => page.evaluate(() => window.editorTest.history.undoState())
