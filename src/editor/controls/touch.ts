import { isPlaying } from '../../player'
import { settings } from '../../settings'
import { clamp } from '../../utils/math'
import { beginAudioPreviewInteraction } from '../audioPreview'
import { openContextMenu } from '../contextMenu'
import { stopPlayer } from '../player'
import { tool } from '../tools'
import { hideViewHover, setViewInput, updateViewPointer, view } from '../view'
import { gesture } from './gestures/gesture'
import { drag, isDragging } from './gestures/recognizers/drag'
import { pan } from './gestures/recognizers/pan'
import { tap } from './gestures/recognizers/tap'
import { threeTap } from './gestures/recognizers/threeTap'
import { twoTap } from './gestures/recognizers/twoTap'
import { zoomX } from './gestures/recognizers/zoomX'
import { zoomY } from './gestures/recognizers/zoomY'
import { endMouseHover, hasMouseControls } from './mouse'
import { clearPageSelection } from './pageSelection'

// The pane each touch started in.
const panes = new Map<number, Element>()
// Outside its pane, a touch reaches the tool at the pane's edge, as a mouse press does.
const holdInPane = (id: number, x: number, y: number) => {
    const rect = panes.get(id)?.getBoundingClientRect()
    return rect
        ? { x: clamp(x, rect.left, rect.right), y: clamp(y, rect.top, rect.bottom) }
        : { x, y }
}

// Whether playback ran when the gesture's first touch stopped it.
let wasPlaying = false
const touchGesture = gesture(
    zoomY(),
    zoomX(),
    pan(),
    drag(true, holdInPane),
    tap(250, holdInPane),
    twoTap(),
    threeTap(() => wasPlaying),
)

export const hasTouchControls = () => touchGesture.pointerCount > 0

// Holding one finger still opens the context menu, like a mouse right click.
// Movement beyond the slop is left to the drag and pan recognizers.
const longPressDelay = 500
const longPressSlop = 10
let longPress:
    { id: number; sx: number; sy: number; x: number; y: number; timer: number } | undefined

const cancelLongPress = () => {
    if (longPress) clearTimeout(longPress.timer)
    longPress = undefined
}

const startLongPress = (id: number, x: number, y: number) => {
    cancelLongPress()
    if (!settings.touchLongPressContextMenu || tool.value.secondaryTool === false) return

    longPress = {
        id,
        sx: x,
        sy: y,
        x,
        y,
        timer: window.setTimeout(() => {
            // A mouse drag holds the tool.
            if (!longPress || touchGesture.pointerCount !== 1 || isDragging.value) return
            const { x, y } = longPress
            longPress = undefined
            touchGesture.cancel()
            openContextMenu(x, y)
        }, longPressDelay),
    }
}

export const cancelTouchControls = () => {
    cancelLongPress()
    touchGesture.cancel()
}

// Runs after the gesture: its tap or last drag update shows the marker.
const endTouchHover = () => {
    if (!touchGesture.pointerCount && !isDragging.value) hideViewHover()
}

const toPs = (event: TouchEvent) =>
    [...event.changedTouches].map((touch) => ({
        id: touch.identifier,
        x: touch.clientX,
        y: touch.clientY,
        modifiers: {
            ctrl: event.ctrlKey || event.metaKey,
            shift: event.shiftKey,
        },
    }))

const updateTouchPointer = (p: ReturnType<typeof toPs>[number] | undefined) => {
    if (p) updateViewPointer({ ...p, ...holdInPane(p.id, p.x, p.y) })
}

const touchstart = (event: TouchEvent) => {
    clearPageSelection()
    const ps = toPs(event)
    if (event.currentTarget instanceof Element)
        for (const { id } of ps) panes.set(id, event.currentTarget)
    updateTouchPointer(ps[0])

    view.scrollingY = undefined
    view.scrollingX = undefined
    view.scrollingPane = undefined
    if (!touchGesture.pointerCount) wasPlaying = isPlaying.value
    stopPlayer(false)
    if (!touchGesture.pointerCount) beginAudioPreviewInteraction()
    // A mouse drag keeps its marker.
    if (!isDragging.value) hideViewHover()
    // A mouse press keeps the mouse's input until its release.
    if (!hasMouseControls()) {
        setViewInput('touch')
        endMouseHover()
    }

    const [first] = ps
    if (first && !touchGesture.pointerCount) tool.value.press?.(first.x, first.y)
    // A delayed handler must not turn a short tap into a hold.
    touchGesture.start(ps, event.timeStamp)

    if (first && ps.length === 1 && touchGesture.pointerCount === 1)
        startLongPress(first.id, first.x, first.y)
    else cancelLongPress()

    event.preventDefault()
}

const touchmove = (event: TouchEvent) => {
    const ps = toPs(event)
    updateTouchPointer(ps[0])

    const moved = longPress && ps.find(({ id }) => id === longPress?.id)
    if (longPress && moved) {
        longPress.x = moved.x
        longPress.y = moved.y
        if (Math.hypot(moved.x - longPress.sx, moved.y - longPress.sy) > longPressSlop)
            cancelLongPress()
    }

    touchGesture.move(ps, event.timeStamp)

    event.preventDefault()
}

const touchend = (event: TouchEvent) => {
    const ps = toPs(event)
    updateTouchPointer(ps[0])

    cancelLongPress()
    touchGesture.end(ps, event.timeStamp)
    for (const { id } of ps) panes.delete(id)
    endTouchHover()

    event.preventDefault()
}

const touchcancel = (event: TouchEvent) => {
    const ps = toPs(event)
    updateTouchPointer(ps[0])

    cancelLongPress()
    touchGesture.cancel()
    for (const { id } of ps) panes.delete(id)
    endTouchHover()

    event.preventDefault()
}

export const touchControlListeners = {
    touchstart,
    touchmove,
    touchend,
    touchcancel,
}
