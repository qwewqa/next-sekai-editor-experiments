export type PopupRect = {
    readonly left: number
    readonly right: number
    readonly top: number
    readonly bottom: number
}

export type PopupSize = {
    readonly width: number
    readonly height: number
}

export type PopupViewport = {
    readonly width: number
    readonly height: number
    readonly offsetLeft?: number
    readonly offsetTop?: number
}

export type PopupPlacement = {
    readonly left: number
    readonly top: number
    readonly maxHeight?: number
}

export type PlacePopupOptions = {
    /** Opens beside the anchor toward this side, aligned to its top, when room allows. */
    readonly beside?: 'left' | 'right'
    /** Horizontal alignment relative to the anchor when opening above or below (default `'end'`). */
    readonly align?: 'start' | 'end'
    readonly margin?: number
    readonly gap?: number
    readonly minScrollHeight?: number
}

export const DEFAULT_POPUP_MARGIN = 8
export const DEFAULT_POPUP_GAP = 4
export const DEFAULT_POPUP_MIN_SCROLL_HEIGHT = 160

/** Reads the visible viewport geometry, accounting for visualViewport offsets on mobile. */
export const getPopupViewport = (): PopupViewport => {
    const vv = window.visualViewport
    if (vv) {
        return {
            width: Math.min(document.documentElement.clientWidth, vv.width),
            height: vv.height,
            offsetLeft: vv.offsetLeft,
            offsetTop: vv.offsetTop,
        }
    }
    return {
        width: document.documentElement.clientWidth,
        height: window.innerHeight,
        offsetLeft: 0,
        offsetTop: 0,
    }
}

/**
 * Places a fixed popup relative to `anchor`, keeping it inside `viewport` with `margin`,
 * flipping above or below as needed, and returning `maxHeight` when vertical scrolling is required.
 */
export const placePopup = (
    anchor: PopupRect,
    size: PopupSize,
    viewport: PopupViewport,
    options: PlacePopupOptions = {},
): PopupPlacement => {
    const margin = options.margin ?? DEFAULT_POPUP_MARGIN
    const gap = options.gap ?? DEFAULT_POPUP_GAP
    const minScrollHeight = options.minScrollHeight ?? DEFAULT_POPUP_MIN_SCROLL_HEIGHT
    const align = options.align ?? 'end'
    const offsetLeft = viewport.offsetLeft ?? 0
    const offsetTop = viewport.offsetTop ?? 0

    const minX = offsetLeft + margin
    const maxX = offsetLeft + viewport.width - margin
    const minY = offsetTop + margin
    const maxY = offsetTop + viewport.height - margin

    const besideLeft =
        options.beside === 'right'
            ? anchor.right + gap
            : options.beside === 'left'
              ? anchor.left - gap - size.width
              : undefined

    if (besideLeft !== undefined && besideLeft >= minX && besideLeft + size.width <= maxX) {
        const room = Math.max(0, maxY - minY)
        return {
            left: besideLeft,
            top: Math.max(minY, Math.min(anchor.top, maxY - size.height)),
            maxHeight: size.height > room ? room : undefined,
        }
    }

    const below = maxY - anchor.bottom - gap
    const above = anchor.top - gap - minY

    let top: number
    let maxHeight: number | undefined
    if (size.height <= below) {
        top = anchor.bottom + gap
    } else if (size.height <= above) {
        top = anchor.top - gap - size.height
    } else if (Math.max(below, above) >= Math.min(size.height, minScrollHeight)) {
        // Neither side fits the whole popup: use the roomier side and scroll.
        maxHeight = Math.max(below, above)
        top = below >= above ? anchor.bottom + gap : minY
    } else {
        // Very short screens: cover the anchor rather than squeeze the popup.
        maxHeight = Math.max(0, maxY - minY)
        top = Math.max(minY, Math.min(anchor.bottom + gap, maxY - size.height))
    }

    const preferredLeft = align === 'start' ? anchor.left : anchor.right - size.width
    return {
        left: Math.max(minX, Math.min(preferredLeft, maxX - size.width)),
        top,
        maxHeight,
    }
}
