// Pass to locator.evaluate. Separators between rows can be outside the visible area.
export const visibleLines = (el: Element): string[] => {
    const text = new Map<number, string>()
    const box = el.getBoundingClientRect()
    const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const glyph = document.createRange()
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        const value = node.textContent ?? ''
        for (let i = 0; i < value.length; i++) {
            glyph.setStart(node, i)
            glyph.setEnd(node, i + 1)
            const { top, right } = glyph.getBoundingClientRect()
            if (right <= box.left || top >= box.bottom) continue
            const y = Math.round(top)
            text.set(y, (text.get(y) ?? '') + value[i])
        }
    }
    return Array.from(text.values(), (line) => line.trim()).filter(Boolean)
}
