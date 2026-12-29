import { expect, test } from '@playwright/test'
import { openEditor } from './editorFixture'

// Shared state and cleanup the sibling sweep found (2026-10-20): a jump under Edits Here replaces
// nothing, and a switch's watcher goes with its card.

test('a jump under Edits Here does not replace the loaded run', async ({ page }) => {
    await openEditor(page)
    const moved = await page.evaluate(async () => {
        const source = await import('/src/editor/history/source.ts')
        const before = source.sourceGeneration.value
        const found = await source.jumpTo({ sessionId: 'none', seq: 1 }, 'here')
        return { found, moved: source.sourceGeneration.value !== before }
    })
    expect(moved).toEqual({ moved: false })
})

test("a switch's watcher goes with its Reopen card, however the card goes", async ({ page }) => {
    await openEditor(page)
    // The watchers on the session left: one for each switch that still offers Reopen.
    const subscribers = () =>
        page.evaluate(async () => {
            const { previousSession } = await import('/src/local/startup/events.ts')
            let count = 0
            const dep = (previousSession as unknown as { dep: { subs?: { prevSub?: unknown } } })
                .dep
            let link = dep.subs as { prevSub?: unknown } | undefined
            while (link) {
                count++
                link = link.prevSub as { prevSub?: unknown } | undefined
            }
            return count
        })
    const before = await subscribers()
    for (let n = 0; n < 3; n++)
        await page.evaluate(async () => {
            const events = await import('/src/local/startup/events.ts')
            const { notifyLeft } = await import('/src/editor/switch.ts')
            const { dismissNoticeCard } = await import('/src/editor/notification.ts')
            events.previousSession.value = {
                sessionId: crypto.randomUUID(),
                name: { name: { kind: 'name', text: 'Old' }, at: 0 },
            }
            notifyLeft(() => 'New level')
            await window.editorTest.nextTick()
            // The card goes without the session left changing.
            dismissNoticeCard()
            await window.editorTest.nextTick()
        })
    expect(await subscribers()).toBe(before)
})
