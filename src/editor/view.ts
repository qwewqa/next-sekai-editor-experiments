import { computed, ref, shallowReactive, watch } from 'vue'
import { times } from '.'
import type { GroupId } from '../chart/groups'
import type { StageId } from '../chart/stages'
import { bpms } from '../history/bpms'
import { onResetState } from '../history/resetHooks'
import { isBlockingModalOpen } from '../modals'
import { settings } from '../settings'
import type { Entity } from '../state/entities'
import { beatToTime, timeToBeat } from '../state/integrals/bpms'
import { cleanBeat, isGlobalGrid, snapBeat } from '../state/integrals/grid'
import { clockNow, keepClockWhile, time } from '../time'
import { computedArray } from '../utils/array'
import { align, clamp, lerp, unlerp } from '../utils/math'
import { optional } from '../utils/optional'
import { requestAudioPreview } from './audioPreview'
import { committedBarGrid, committedGrid } from './beatGrid'
import { getComposedLayout } from './composedView'
import type { Modifiers } from './controls/gestures/pointer'
import { integrateScrollInertia } from './inertia'
import { editorNavigation, getControlBounds, type EditorNavigation } from './navigation'
import type { ScopeOverride } from './scope'
import { snappedOffset } from './snapping'

export type Selection = {
    laneMin: number
    laneMax: number
    timeMin: number
    timeMax: number
}

export type EditorLayout = 'basic' | 'composed'

export const view = shallowReactive({
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    layout: 'basic' as EditorLayout,
    time: 0,
    hoverTime: 0,
    isHoverHidden: true,
    cursorTime: 0,
    // Where a touch tap placed the cursor or found an entity, shown while the hover is hidden.
    touchMarker: optional<{ kind: 'cursor' | 'entity'; beat: number }>(),
    // The chart's last pointer input; keys leave it.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    input: (matchMedia('(hover: none)').matches ? 'touch' : 'mouse') as 'mouse' | 'touch',

    lane: 0,

    x: 0,
    y: 0,
    w: 0,
    h: 0,

    noteSize: 3,
    division: 4,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    snapping: 'absolute' as 'absolute' | 'relative',
    laneDivision: 1,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    laneSnapping: 'absolute' as 'absolute' | 'relative',

    groupId: optional<GroupId>(),
    stageId: optional<StageId>(),
    // Saved All-view visibility choices; isolation never modifies them. See scope.ts.
    groupVisibility: new Map() as ReadonlyMap<GroupId, ScopeOverride>,
    stageVisibility: new Map() as ReadonlyMap<StageId, ScopeOverride>,

    visibilities: {
        bpm: true,
        timeScale: true,

        cameraEventJoint: true,
        cameraEventConnection: true,

        stageMaskEventJoint: true,
        stageMaskEventConnection: true,

        stagePivotEventJoint: true,
        stagePivotEventConnection: true,

        stageStyleEventJoint: true,
        stageStyleEventConnection: true,

        stageTransformEventJoint: true,
        stageTransformEventConnection: true,

        note: true,
        connector: true,
    },

    pointer: {
        x: 0,
        y: 0,
        modifiers: { ctrl: false, shift: false },
    },
    selection: optional<Selection>(),
    entities: {
        hovered: new Array<Entity>(),
        creating: new Array<Entity>(),
    },

    lastActive: 0,

    scrollingX: optional<
        | {
              type: 'inertia'
              value: number
          }
        | {
              type: 'ease'
              from: {
                  time: number
                  viewLane: number
              }
              to: {
                  time: number
                  viewLane: number
              }
          }
    >(),
    scrollingY: optional<
        | {
              type: 'inertia'
              value: number
          }
        | {
              type: 'ease'
              from: {
                  time: number
                  viewTime: number
              }
              to: {
                  time: number
                  viewTime: number
              }
          }
    >(),
    // Another pane's eased scroll, in its own units; the chart's own scrolls leave it.
    scrollingPane: optional<{
        navigation: EditorNavigation
        from: {
            time: number
            value: number
        }
        to: {
            time: number
            value: number
        }
    }>(),
})

// Under reduced motion, eased scrolls jump to their end unless smooth scrolling is chosen.
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
const isInstant = () => reducedMotion.matches && !settings.mouseSmoothScrolling

keepClockWhile(() => !!view.scrollingX || !!view.scrollingY || !!view.scrollingPane)

watch(time, ({ now, delta }) => {
    if (view.scrollingX) {
        switch (view.scrollingX.type) {
            case 'inertia': {
                if (!view.scrollingX.value) {
                    view.scrollingX = undefined
                    break
                }

                const motion = integrateScrollInertia(view.scrollingX.value, delta)
                scrollViewXBy(motion.distance)
                view.scrollingX.value = motion.velocity
                break
            }
            case 'ease': {
                if (now >= view.scrollingX.to.time || isInstant()) {
                    view.lane = view.scrollingX.to.viewLane
                    view.scrollingX = undefined
                    break
                }

                view.lane = lerp(
                    view.scrollingX.from.viewLane,
                    view.scrollingX.to.viewLane,
                    1 - (1 - unlerp(view.scrollingX.from.time, view.scrollingX.to.time, now)) ** 2,
                )
                break
            }
        }
    }

    if (view.scrollingY) {
        switch (view.scrollingY.type) {
            case 'inertia': {
                if (!view.scrollingY.value) {
                    view.scrollingY = undefined
                    break
                }

                const motion = integrateScrollInertia(view.scrollingY.value, delta)
                scrollViewYBy(motion.distance)
                view.scrollingY.value = motion.velocity
                break
            }
            case 'ease': {
                if (now >= view.scrollingY.to.time || isInstant()) {
                    view.time = view.scrollingY.to.viewTime
                    view.scrollingY = undefined
                    break
                }

                view.time = lerp(
                    view.scrollingY.from.viewTime,
                    view.scrollingY.to.viewTime,
                    1 - (1 - unlerp(view.scrollingY.from.time, view.scrollingY.to.time, now)) ** 2,
                )
                break
            }
        }
    }

    if (view.scrollingPane) {
        // A pane switch clears it, as it does every scroll.
        const { navigation, from, to } = view.scrollingPane
        if (now >= to.time || isInstant()) {
            view.scrollingPane = undefined
            navigation.setScrollY?.(to.value)
        } else
            navigation.setScrollY?.(
                lerp(from.value, to.value, 1 - (1 - unlerp(from.time, to.time, now)) ** 2),
            )
    }
})

export const hoveredEntities = computedArray(() => view.entities.hovered)

// Sample the clock on input and at expiry. Subtracting the timestamps first can
// round differently and leave the view active after the timer stops.
const activityNow = ref(performance.now() / 1000)
const activityTimeLeft = () => view.lastActive + 0.5 - activityNow.value
let activityTimer: ReturnType<typeof setTimeout> | undefined
const checkActivity = () => {
    activityNow.value = performance.now() / 1000
    const left = activityTimeLeft()
    activityTimer =
        left > 0 && Number.isFinite(left) ? setTimeout(checkActivity, left * 1000) : undefined
}
checkActivity()

export const isViewRecentlyActive = computed(
    () => !isBlockingModalOpen.value && activityTimeLeft() > 0,
)

export const viewBox = computed(() => {
    const w = settings.width
    const h = (view.h / view.w) * w

    const l = -0.5 * w + view.lane
    const r = 0.5 * w + view.lane

    const y = -(view.time * settings.pps) / view.h
    const t = (y - 0.5) * h
    const b = (y + 0.5) * h

    const ups = -(settings.pps / view.h) * h

    return {
        w,
        h,

        l,
        r,

        y,
        t,
        b,

        ups,
    }
})

export const ups = computed(() => viewBox.value.ups)

// Composed also reaches the displayed chart, which stages can move past Max Scroll X.
const scrollReach = () => {
    const limit = settings.maxScrollX
    const extent = getComposedLayout()?.displayedExtent()
    if (!extent) return { min: -limit, max: limit }
    const half = settings.width / 2
    return { min: Math.min(-limit, extent.min + half), max: Math.max(limit, extent.max - half) }
}

const scrollLanes = (lane: number) => {
    const { min, max } = scrollReach()
    // A view left outside by an edit or zoom scrolls back without a jump.
    return { min: Math.min(min, lane), max: Math.max(max, lane) }
}

/** Whether the view can scroll sideways from where it is. */
export const canScrollViewX = () => {
    const { min, max } = scrollLanes(view.lane)
    return max > min
}

// A zero step keeps the lane without computing the reach, even past Basic's Max Scroll X.
const scrolledLane = (lane: number, delta: number) => {
    if (delta === 0) return lane
    const lanes = scrollLanes(lane)
    return clamp(lane + delta, lanes.min, lanes.max)
}

/** Returns a view scrolled past Basic's range, as Composed allows, into it. */
export const clampViewLane = () => {
    if (getComposedLayout() || Math.abs(view.lane) <= settings.maxScrollX) return
    view.scrollingX = undefined
    view.lane = clamp(view.lane, -settings.maxScrollX, settings.maxScrollX)
}

/** Brings the view, and any eased sideways scroll, within a reach that has just shrunk. */
export const clampViewToReach = () => {
    const { min, max } = scrollReach()
    // An ease aimed past the reach stops where it is; a new target would bend its curve back.
    const target = view.scrollingX?.type === 'ease' ? view.scrollingX.to.viewLane : undefined
    if (target !== undefined && (target < min || target > max)) view.scrollingX = undefined
    if (view.lane >= min && view.lane <= max) return
    view.scrollingX = undefined
    view.lane = clamp(view.lane, min, max)
}

// A new chart starts at beat one. Reopened sessions restore their saved view afterwards.
onResetState(() => {
    view.scrollingX = undefined
    view.scrollingY = undefined
    view.lane = 0
    view.time = 0
    view.cursorTime = 0
    view.isHoverHidden = true
    view.touchMarker = undefined
})

export const scrollViewXBy = (dx: number, smooth = false) => {
    updateViewLastActive()
    const laneScale =
        editorNavigation.value?.getScaleX?.() ?? getControlBounds(view).w / settings.width

    if (smooth) {
        const base = view.scrollingX?.type === 'ease' ? view.scrollingX.to.viewLane : view.lane
        const start = clockNow()
        view.scrollingX = {
            type: 'ease',
            from: {
                time: start,
                viewLane: view.lane,
            },
            to: {
                time: start + 0.25,
                viewLane: scrolledLane(base, dx / laneScale),
            },
        }
    } else {
        view.lane = scrolledLane(view.lane, dx / laneScale)
    }
}

export const scrollViewYBy = (dy: number, smooth = false) => {
    updateViewLastActive()

    const navigation = editorNavigation.value
    if (navigation) {
        const ease = view.scrollingPane
        if (smooth && navigation.getScrollY && navigation.setScrollY) {
            const value = navigation.getScrollY()
            // Set now, so a refit before its first step can't drop it.
            navigation.setScrollY(value)
            const start = clockNow()
            view.scrollingPane = {
                navigation,
                from: { time: start, value },
                to: {
                    time: start + 0.25,
                    value: (ease?.to.value ?? value) + dy / navigation.getScaleY(),
                },
            }
            return
        }
        // A direct scroll moves a running ease with it.
        if (ease) {
            const shift = dy / navigation.getScaleY()
            ease.from.value += shift
            ease.to.value += shift
        }
        navigation.scrollY(dy)
        return
    }

    if (smooth) {
        const start = clockNow()
        view.scrollingY = {
            type: 'ease',
            from: {
                time: start,
                viewTime: view.time,
            },
            to: {
                time: start + 0.25,
                viewTime: Math.max(
                    0,
                    (view.scrollingY?.type === 'ease' ? view.scrollingY.to.viewTime : view.time) +
                        dy / settings.pps,
                ),
            },
        }
    } else {
        view.time = Math.max(0, view.time + dy / settings.pps)
    }
}

export const setViewHover = (y: number) => {
    if (editorNavigation.value) return
    view.hoverTime = Math.max(0, yToTime(y))
    view.isHoverHidden = false
}

export const hideViewHover = () => {
    view.isHoverHidden = true
}

// Mouse input clears the touch marker, which only touch sets.
export const setViewInput = (input: 'mouse' | 'touch') => {
    view.input = input
    if (input === 'mouse') view.touchMarker = undefined
}

// Drags refocus every frame; an unchanged marker is left as it is.
const markTouch = (kind: 'cursor' | 'entity', beat: number) => {
    if (view.input !== 'touch' || editorNavigation.value) return
    if (view.touchMarker?.kind === kind && view.touchMarker.beat === beat) return
    view.touchMarker = { kind, beat }
}

/** Marks an entity's beat for touch, without a focus's audio preview or pan. */
export const markTouchBeat = (beat: number) => {
    markTouch('entity', beat)
}

export const focusViewAtBeat = (beat: number) => {
    focusView(beatToTime(bpms.value, beat))
    markTouch('cursor', beat)
}

/** A tap on the chart: focuses the beat and plays the BGM there. */
export const placeCursorAtBeat = (beat: number) => {
    focusViewAtBeat(beat)
    requestAudioPreview(view.cursorTime)
}

export const focusView = (t: number, allowDirectJump = true) => {
    view.cursorTime = t

    panView(t, allowDirectJump)
}

export const focusEntityAtBeat = (beat: number) => {
    const time = beatToTime(bpms.value, beat)
    requestAudioPreview(time)
    panView(time)
    markTouch('entity', beat)
}

// Set while a drag's edge pan scrolls the view vertically, which it then owns.
let isEdgePanningY = false

/** Runs a drag update; in a frame its edge pan scrolled vertically, focuses don't pan. */
export const withEdgePanY = (isPanning: boolean, update: () => void) => {
    isEdgePanningY = isPanning
    try {
        update()
    } finally {
        isEdgePanningY = false
    }
}

const panView = (t: number, allowDirectJump = true) => {
    updateViewLastActive()

    if (isEdgePanningY || (t >= times.value.min && t <= times.value.max)) return

    // Long focus jumps skip unseen intermediate scenes; nearby navigation keeps
    // its ease. Use the full viewport, including its area before chart time zero.
    const viewportSpan = view.h / settings.pps
    if (
        allowDirectJump &&
        Number.isFinite(t) &&
        Number.isFinite(view.time) &&
        Number.isFinite(viewportSpan) &&
        viewportSpan > 0 &&
        Math.abs(t - view.time) > 2 * viewportSpan
    ) {
        view.scrollingY = undefined
        view.time = t
        return
    }

    const start = clockNow()
    view.scrollingY = {
        type: 'ease',
        from: {
            time: start,
            viewTime: view.time,
        },
        to: {
            time: start + 0.25,
            viewTime: t,
        },
    }
}

export const updateViewPointer = (pointer?: { x: number; y: number; modifiers?: Modifiers }) => {
    if (!pointer) return

    view.pointer = {
        x: pointer.x,
        y: pointer.y,
        modifiers: pointer.modifiers ?? view.pointer.modifiers,
    }

    updateViewLastActive()
}

export const updateViewLastActive = () => {
    view.lastActive = activityNow.value = performance.now() / 1000
    activityTimer ??= setTimeout(checkActivity, 500)
}

export const xToLane = (x: number) => ((x - view.x) / view.w - 0.5) * settings.width + view.lane

export const alignLane = (lane: number) => align(lane, view.laneDivision)

export const xToValidLane = (x: number) => alignLane(xToLane(x))

export const yToTime = (y: number) => (0.5 * view.h - y + view.y) / settings.pps + view.time

export const yToBeat = (y: number) => timeToBeat(bpms.value, Math.max(0, yToTime(y)))

// What moves where a still pointer snaps, for the watches that re-run it.
export const snappingSources = [
    () => view.division,
    () => committedGrid.value,
    () => view.snapping,
    () => view.laneDivision,
    () => view.laneSnapping,
] as const

export const yToValidBeat = (y: number) => snapBeat(committedGrid.value, yToBeat(y), view.division)

// Further below beat 0 than snapping reaches; yToValidBeat clamps such presses to 0.
export const isBelowSnapping = (y: number) => {
    const first = bpms.value[0]
    return !!first && align(yToTime(y) / first.s, view.division) < 0
}

export const yToBeatOffset = (y: number, beat: number) =>
    view.snapping === 'absolute'
        ? snapBeat(committedGrid.value, yToBeat(y), view.division) - beat
        : align(yToBeat(y) - beat, view.division)

/**
 * Relative snapping steps by the pointer's movement since its press.
 * Absolute snapping moves the grabbed beat by that much and snaps it.
 */
export const yToMoveBeatOffset = (y: number, beat: number, pressBeat: number) => {
    const pointer = yToBeat(y)
    const grid = committedGrid.value
    if (view.snapping === 'absolute' && !isGlobalGrid(grid, view.division)) {
        // The last step before a bar can be short. From a line, snap across it
        // once halfway there. Allow 10 px of drift on a sideways drag.
        if (Math.abs(pointer - pressBeat) * view.division < 0.5) {
            const dy = (yToTime(y) - beatToTime(bpms.value, pressBeat)) * settings.pps
            if (Math.abs(dy) < 10 || snapBeat(grid, beat, view.division) !== beat) return 0
        }
        return snapBeat(grid, beat + pointer - pressBeat, view.division) - beat
    }
    return snappedOffset(
        pressBeat,
        pointer,
        beat,
        view.division,
        view.snapping,
        pointer - pressBeat,
    )
}

// A moved or pasted beat, without float noise on a small fraction, the grid, or the chart's bars
// as other content may sit there in the Beat display; unmoved, it stays exact.
export const toMovedBeat = (beat: number, offset: number) => {
    if (offset === 0) return beat
    const grid = committedGrid.value
    const bars = committedBarGrid.value
    return cleanBeat(grid === bars ? [grid] : [grid, bars], beat + offset, view.division)
}

export const snapYToBeat = (y: number, beat: number, pressBeat: number) =>
    Math.max(0, toMovedBeat(beat, yToMoveBeatOffset(y, beat, pressBeat)))
