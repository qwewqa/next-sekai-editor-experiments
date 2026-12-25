import { shallowReactive, type Component } from 'vue'
import { bgm } from './bgm'
import { bpm } from './bpm'
import { brush } from './brush'
import { checkProject } from './checkProject'
import { combineNotes } from './combineNotes'
import { openContextMenu } from './contextMenu'
import { copy } from './copy'
import { cut } from './cut'
import { deleteSelection } from './deleteSelection'
import { deleteSessions } from './deleteSessions'
import { deselect } from './deselect'
import { detectBpm } from './detectBpm'
import { division } from './divisions'
import { divisionCustom, laneDivisionCustom } from './divisions/custom'
import { editorLayout } from './editorLayout'
import { editsHere } from './editsHere'
import { elevation } from './elevation'
import { eraser } from './eraser'
import { event } from './events'
import { cameraEvent } from './events/camera'
import { stageMaskEvent } from './events/stage/mask'
import { stagePivotEvent } from './events/stage/pivot'
import { stageStyleEvent } from './events/stage/style'
import { stageTransformEvent } from './events/stage/transform'
import { exportLevel } from './exportLevel'
import { exportVideo } from './exportVideo'
import { flip } from './flip'
import { flipVertical } from './flipVertical'
import { fullscreen } from './fullscreen'
import { generateSlideNotes } from './generateSlideNotes'
import { groupAll } from './groups/groupAll'
import { groupNext } from './groups/groupNext'
import { groupPrev } from './groups/groupPrev'
import { help } from './help'
import { history } from './history'
import { jumpDown } from './jumps/jumpDown'
import { jumpUp } from './jumps/jumpUp'
import { laneLimitCustom, laneLimitNone, laneLimitSix } from './laneLimits'
import { levelInfo } from './levelInfo'
import { makeVertical } from './makeVertical'
import { manageGroups } from './manageGroups'
import { manageStages } from './manageStages'
import { minimap } from './minimap'
import { nameBuiltInCommands } from './names'
import { createNote, note } from './note'
import { decreaseNoteSize } from './noteSizes/decrease'
import { increaseNoteSize } from './noteSizes/increase'
import { offset } from './offset'
import { open } from './open'
import { paste } from './paste'
import { play } from './play'
import { previewAssets } from './previewAssets'
import { redo } from './redo'
import { reset } from './reset'
import { save } from './save'
import { saveAs } from './saveAs'
import { scaleBeat, scaleElevation, scaleWidth } from './scaleSelection'
import { scrollDown } from './scrolls/scrollDown'
import { scrollLeft } from './scrolls/scrollLeft'
import { scrollPageDown } from './scrolls/scrollPageDown'
import { scrollPageUp } from './scrolls/scrollPageUp'
import { scrollRight } from './scrolls/scrollRight'
import { scrollUp } from './scrolls/scrollUp'
import { select } from './select'
import { settings } from './settings'
import { showChange } from './showChange'
import { createSlide, slide } from './slide'
import { snapping } from './snapping'
import { laneSnapping } from './snapping/lane'
import { speedDown } from './speeds/speedDown'
import { speedUp } from './speeds/speedUp'
import { splitHold } from './splitHold'
import { stageAll } from './stages/stageAll'
import { stageNext } from './stages/stageNext'
import { stagePrev } from './stages/stagePrev'
import { statistics } from './statistics'
import { stop } from './stop'
import { timeScale } from './timeScale'
import { toggleBgmVolume } from './toggleVolume/bgm'
import { toggleSfxVolume } from './toggleVolume/sfx'
import { undo } from './undo'
import { utilities } from './utilities'
import { bpmVisibility } from './visibilities/bpm'
import { cameraEventVisibility } from './visibilities/cameraEvent'
import { cycleVisibilities } from './visibilities/cycle'
import { noteVisibility } from './visibilities/note'
import { stageMaskEventVisibility } from './visibilities/stageMaskEvent'
import { stagePivotEventVisibility } from './visibilities/stagePivotEvent'
import { stageStyleEventVisibility } from './visibilities/stageStyleEvent'
import { stageTransformEventVisibility } from './visibilities/stageTransformEvent'
import { timeScaleVisibility } from './visibilities/timeScale'
import { zoomXIn } from './zooms/zoomXIn'
import { zoomXOut } from './zooms/zoomXOut'
import { zoomYIn } from './zooms/zoomYIn'
import { zoomYOut } from './zooms/zoomYOut'

export type Command = {
    title: () => string
    icon: {
        is: Component
        props?: object
    }

    execute: () => void | Promise<void>
    /** Allowed while peeking, which refuses every other command. */
    readOnly?: true
    /** Runs while peeking and ends the peek itself once it proceeds: Open, New, Undo, Redo. */
    leavesPeek?: true
    /** Picking it from a toolbar flyout leaves the group's face as it is. */
    keepsFace?: true
}

const builtInCommands = {
    open,
    save,
    saveAs,
    exportLevel,
    exportVideo,
    reset,
    properties: levelInfo,
    statistics,
    checkProject,
    utilities,

    play,
    stop,
    speedUp,
    speedDown,
    toggleBgmVolume,
    toggleSfxVolume,
    bgm,
    offset,
    previewAssets,

    select,
    deselect,
    eraser,
    brush,
    flip,
    flipVertical,
    splitHold,
    combineNotes,
    makeVertical,
    scaleBeat,
    scaleElevation,
    scaleWidth,
    elevation,
    editorLayout,
    cut,
    copy,
    paste,
    deleteSelection,
    undo,
    redo,
    history,
    showChange,
    editsHere,
    deleteSessions,
    increaseNoteSize,
    decreaseNoteSize,

    note,
    note0: createNote(0),
    note1: createNote(1),
    note2: createNote(2),
    note3: createNote(3),

    slide,
    slide0: createSlide(0),
    slide1: createSlide(1),
    slide2: createSlide(2),
    slide3: createSlide(3),
    slide4: createSlide(4),
    generateSlideNotes,

    bpm,
    detectBpm,
    timeScale,

    manageGroups,
    groupPrev,
    groupNext,
    groupAll,

    event,
    cameraEvent,
    stageMaskEvent,
    stagePivotEvent,
    stageStyleEvent,
    stageTransformEvent,

    manageStages,
    stagePrev,
    stageNext,
    stageAll,

    scrollLeft,
    scrollRight,
    scrollUp,
    scrollDown,
    scrollPageUp,
    scrollPageDown,
    jumpUp,
    jumpDown,
    minimap,

    cycleVisibilities,
    noteVisibility,
    bpmVisibility,
    timeScaleVisibility,
    cameraEventVisibility,
    stageMaskEventVisibility,
    stagePivotEventVisibility,
    stageStyleEventVisibility,
    stageTransformEventVisibility,

    division1: division(1),
    division2: division(2),
    division3: division(3),
    division4: division(4),
    division6: division(6),
    division8: division(8),
    division12: division(12),
    division16: division(16),
    divisionCustom,
    snapping,
    laneDivision1: division(1, 'lane'),
    laneDivision2: division(2, 'lane'),
    laneDivision3: division(3, 'lane'),
    laneDivision4: division(4, 'lane'),
    laneDivision6: division(6, 'lane'),
    laneDivision8: division(8, 'lane'),
    laneDivision12: division(12, 'lane'),
    laneDivision16: division(16, 'lane'),
    laneDivisionCustom,
    laneLimitNone,
    laneLimitSix,
    laneLimitCustom,
    laneSnapping,

    zoomXIn,
    zoomXOut,
    zoomYIn,
    zoomYOut,

    help,
    settings,
    fullscreen,
    openContextMenu,
}

export type CommandName = keyof typeof builtInCommands

nameBuiltInCommands(builtInCommands)

// Reactive, so commands registered after startup appear wherever commands are listed.
const registry = shallowReactive<Record<string, Command>>(builtInCommands)

export const commands = registry as Record<CommandName, Command>

export const registerCommand = (name: string, command: Command) => {
    registry[name] = command
}

export const isCommandName = (name: string): name is CommandName => name in registry
