<script setup lang="ts">
import { computed, ref, useTemplateRef, watch, watchEffect, type Ref } from 'vue'
import { isDynamicStages } from '../history/dynamicStages.ts'
import { decodeOperation } from '../history/operations'
import { isPlaying } from '../player'
import { headStep, isPristine, isPeeking, liveState, slotLoading } from '../history'
import { folderPathParts, templateParts, type NamePart } from '../chart/folders'
import { groupFolders, groups } from '../history/groups'
import { stageFolders, stages } from '../history/stages'
import { i18n } from '../i18n'
import { detection } from '../platform/detect'
import { settings } from '../settings'
import { interpolateRaw } from '../utils/interpolate'
import { vFocusRescue } from '../directives/focusRescue'
import { findIntegral } from '../state/integrals'
import { formatBpm } from '../utils/format'
import LevelEditorCanvas from './canvas/LevelEditorCanvas.vue'
import { commands } from './commands'
import OpenIcon from './commands/open/OpenIcon.vue'
import TimingIcon from './commands/timing/TimingIcon.vue'
import { runCommand } from './commands/runCommand'
import ManageGroupsIcon from './commands/manageGroups/ManageGroupsIcon.vue'
import ManageStagesIcon from './commands/manageStages/ManageStagesIcon.vue'
import ElevationEditor from './elevation/ElevationEditor.vue'
import { isElevationEditorOpen, isElevationSideBySide } from './elevation/state'
import AutoscrollMarker from './AutoscrollMarker.vue'
import LevelEditorContextMenu from './LevelEditorContextMenu.vue'
import { activateEditorNavigation, useControlLifecycle } from './controls'
import { useFocusControl } from './controls/focus'
import { useKeyboardControl } from './controls/keyboard'
import './peek'
import MinimapColumn from './minimap/MinimapColumn.vue'
import LevelEditorNotification from './LevelEditorNotification.vue'
import PeekBar from './history/PeekBar.vue'
import ChangeBand from './history/ChangeBand.vue'
import FileChip from './file/FileChip.vue'
import { notStored } from './file/notStored'
import { workNotInFile } from './file/state'
import NotStoredBar from './NotStoredBar.vue'
import StatusLabel from './StatusLabel.vue'
import StatusScope from './StatusScope.vue'
import { groupScope, stageScope } from './scope'
import LevelEditorToolbar from './toolbar/LevelEditorToolbar.vue'
import EditorToolModalHost from './EditorToolModalHost.vue'
import { hasToolModal } from './toolModals'
import { switchToolTo, tool, toolName, type ToolName } from './tools'
import { brushProperties } from './tools/brush'
import { useRootFontSize } from './useRootFontSize'
import { view } from './view'
import { timingChartTime } from '.'
import { workspaceLayout } from './workspace'
import ResizeHandle from './workspace/ResizeHandle.vue'
import { formatCount } from '../utils/size'

useFocusControl()
useKeyboardControl()
useControlLifecycle()

const container: Ref<HTMLDivElement | null> = useTemplateRef('container')
const host = useTemplateRef<HTMLDivElement>('host')
const hostWidth = ref(0)
const rem = useRootFontSize()
const compactStatus = computed(() => hostWidth.value < 48 * rem.value)
const iconStatus = computed(() => hostWidth.value < 20 * rem.value)
const bpmLabel = computed(() => {
    const { s } = findIntegral(liveState.value.bpms, 'y', timingChartTime.value)
    return `${formatBpm(60 / s)} ${i18n.value.modals.form.bpm.label}`
})

const isNewChart = computed(() => {
    const step = headStep.value
    if (!isPristine.value || isPeeking.value || step?.kind !== 'init') return false
    const decoded = decodeOperation(step.operation)
    return (
        decoded.status === 'known' &&
        decoded.operation.id === 'nse.origin' &&
        decoded.operation.data.origin === 'new'
    )
})
const statusItems = ['tool', 'label', 'warning', 'group', 'stage', 'division'] as const
watch(host, (element, _, cleanup) => {
    if (!element) return
    const update = () => {
        hostWidth.value = element.clientWidth
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    update()
    cleanup(() => {
        observer.disconnect()
    })
})
watchEffect(() => {
    isElevationSideBySide.value =
        settings.elevationEditorSideBySide === 'allow' ||
        (settings.elevationEditorSideBySide === 'auto' && hostWidth.value >= 800)
})

const splitMinimum = computed(() =>
    Math.min(50, Math.max(20, (201 / Math.max(1, hostWidth.value)) * 100)),
)
const splitWidth = computed(() =>
    Math.max(splitMinimum.value, Math.min(100 - splitMinimum.value, settings.elevationEditorWidth)),
)
const setSplitWidth = (width: number) => {
    settings.elevationEditorWidth = Math.max(
        splitMinimum.value,
        Math.min(100 - splitMinimum.value, width),
    )
}
// The elevation pane is on the right, so moving the divider right (a positive
// pixel delta) narrows it. The setting is a percentage of the editor width.
const pixelsToPercent = (pixels: number) => (pixels / Math.max(1, hostWidth.value)) * 100
let resizing: { original: number; origin: number } | undefined
const onResizeStart = () => {
    resizing = { original: settings.elevationEditorWidth, origin: splitWidth.value }
}
const onResizeMove = (delta: number) => {
    if (resizing) setSplitWidth(resizing.origin - pixelsToPercent(delta))
}
const onResizeEnd = () => {
    resizing = undefined
}
const onResizeCancel = () => {
    if (resizing) settings.elevationEditorWidth = resizing.original
    resizing = undefined
}

// iOS and iPadOS have no leave prompt, so the bar is their strong sign while work is only here.
const showNotStoredBar = computed(
    () => detection().os === 'ios' && notStored.value !== undefined && workNotInFile.value,
)
// The bar sits above the chart. The chart is centred on `view.time`, so when the bar's height
// changes, the time moves with it and the chart holds still under the eye.
let barHeight = 0
const measureBar = () =>
    host.value?.querySelector('[data-not-stored-bar]')?.getBoundingClientRect().height ?? 0

const updateBounds = () => {
    if (!container.value) return

    const bar = measureBar()
    if (bar !== barHeight) {
        view.time = Math.max(0, view.time - (bar - barHeight) / (2 * settings.pps))
        barHeight = bar
    }
    const rect = container.value.getBoundingClientRect()
    view.x = rect.x
    view.y = rect.y
    view.w = rect.width
    view.h = rect.height
}

watch(container, (element, _, onCleanup) => {
    if (!element) return

    const observer = new ResizeObserver(updateBounds)
    observer.observe(element)
    // A chart pane that was not shown while the bar changed has nothing to hold still.
    barHeight = measureBar()
    updateBounds()

    window.addEventListener('resize', updateBounds)
    window.addEventListener('scroll', updateBounds, { capture: true, passive: true })
    window.visualViewport?.addEventListener('resize', updateBounds)
    window.visualViewport?.addEventListener('scroll', updateBounds)

    onCleanup(() => {
        observer.disconnect()
        window.removeEventListener('resize', updateBounds)
        window.removeEventListener('scroll', updateBounds, true)
        window.visualViewport?.removeEventListener('resize', updateBounds)
        window.visualViewport?.removeEventListener('scroll', updateBounds)
    })
})

// Panel layout changes and the minimap's side can move the editor without changing its dimensions.
watch([workspaceLayout, () => settings.minimapSide], updateBounds, { flush: 'post' })

/**
 * Clears a focus or a brush target that Now's chart no longer has, as when its group is deleted.
 * A peek of an older step never clears one. Id 0 is a real group or stage.
 */
const clearMissing = <T,>(
    ids: () => ReadonlyMap<T, unknown> | undefined,
    id: () => T | undefined,
    clear: () => void,
) =>
    watch([ids, id], ([map, value]) => {
        if (value !== undefined && !map?.has(value)) clear()
    })
clearMissing(
    () => liveState.value.groups,
    () => view.groupId,
    () => (view.groupId = undefined),
)
clearMissing(
    () => liveState.value.groups,
    () => brushProperties.value.groupId,
    () => (brushProperties.value.groupId = undefined),
)
// Stages count only while Now's chart has dynamic stages.
const liveStages = () => (liveState.value.isDynamicStages ? liveState.value.stages : undefined)
clearMissing(
    liveStages,
    () => view.stageId,
    () => (view.stageId = undefined),
)
clearMissing(
    liveStages,
    () => brushProperties.value.stageId,
    () => (brushProperties.value.stageId = undefined),
)

// Event tools need dynamic stages, which undo can turn off; their events would not save. Now's
// chart decides: a peek of an older step never switches the tool.
const eventTools = new Set<ToolName>([
    'cameraEvent',
    'stageMaskEvent',
    'stagePivotEvent',
    'stageStyleEvent',
    'stageTransformEvent',
])
watch(
    () => liveState.value.isDynamicStages,
    (value) => {
        if (!value && eventTools.has(toolName.value)) switchToolTo('select')
    },
)

const onPanelCommand = (
    event: MouseEvent,
    command: 'manageGroups' | 'manageStages' | 'timing' | 'open',
) => {
    void runCommand(commands[command], 'panel')
    // Pointer clicks return keyboard shortcuts to the editor.
    if (event.detail > 0) (event.currentTarget as HTMLElement).blur()
}

// The target leads with its folder, e.g. "Verse › Lead Group", so it reads as
// inside it; the folder shortens before the name.
const group = computed((): NamePart[] =>
    view.groupId === undefined
        ? [{ text: i18n.value.statusBar.group.all, role: 'name' }]
        : templateParts(i18n.value.statusBar.group.one, [
              folderPathParts(
                  groups.value,
                  groupFolders.value,
                  view.groupId,
                  i18n.value.workspace.folders.path,
              ),
          ]),
)

const stage = computed((): NamePart[] =>
    view.stageId === undefined
        ? [{ text: i18n.value.statusBar.stage.all, role: 'name' }]
        : templateParts(i18n.value.statusBar.stage.one, [
              folderPathParts(
                  stages.value,
                  stageFolders.value,
                  view.stageId,
                  i18n.value.workspace.folders.path,
              ),
          ]),
)

const groupPath = computed(() =>
    view.groupId === undefined
        ? group.value
        : folderPathParts(
              groups.value,
              groupFolders.value,
              view.groupId,
              i18n.value.workspace.folders.path,
          ),
)
const stagePath = computed(() =>
    view.stageId === undefined
        ? stage.value
        : folderPathParts(
              stages.value,
              stageFolders.value,
              view.stageId,
              i18n.value.workspace.folders.path,
          ),
)

// Shown separately from the authoring target, and only while something is hidden.
const shownCount = (shown: number, total: number, message: string) => {
    if (shown >= total) return
    return {
        short: `${formatCount(shown)}/${formatCount(total)}`,
        label: interpolateRaw(message, formatCount(shown), formatCount(total)),
    }
}
const groupCount = computed(() =>
    shownCount(
        groupScope.shownCount.value,
        groupScope.totalCount.value,
        i18n.value.statusBar.group.shown,
    ),
)
const stageCount = computed(() =>
    shownCount(
        stageScope.shownCount.value,
        stageScope.totalCount.value,
        i18n.value.statusBar.stage.shown,
    ),
)
</script>

<template>
    <!-- An own stacking context keeps editor overlays below docks and their popups. -->
    <!-- A move waiting about 150 ms for its undo slot shows the busy cursor. -->
    <div ref="host" class="isolate flex flex-col" :class="{ 'slot-busy': slotLoading }">
        <NotStoredBar v-if="showNotStoredBar" />
        <div class="relative flex min-h-0 grow overflow-hidden select-none">
            <MinimapColumn v-if="!isElevationEditorOpen || isElevationSideBySide" side="left" />
            <div
                v-if="!isElevationEditorOpen || isElevationSideBySide"
                ref="container"
                v-focus-rescue
                class="chart-pane relative min-w-0 flex-1 overflow-hidden [outline:none]"
                tabindex="-1"
                @pointerenter="activateEditorNavigation()"
                @focusin="activateEditorNavigation()"
                @pointerdown="container?.focus()"
            >
                <template v-if="view.w && view.h">
                    <LevelEditorCanvas />
                </template>
                <PeekBar />
                <ChangeBand />
                <LevelEditorNotification pane="main">
                    <template
                        v-if="isNewChart && toolName === 'select' && view.time === 0 && !isPlaying"
                        #default="{ clearance }"
                    >
                        <div
                            class="start-space flex w-full shrink-0 items-center justify-center"
                            :style="{ height: `calc(50% - ${clearance / 2}px - 0.75rem)` }"
                        >
                            <button
                                type="button"
                                class="start-open btn btn-secondary pointer-events-auto min-h-9 max-w-full items-center gap-2 rounded-full px-4 py-1 text-sm leading-tight text-balance"
                                @click="onPanelCommand($event, 'open')"
                            >
                                <OpenIcon class="size-4 shrink-0 fill-current" />
                                {{ i18n.commands.open.start }}
                            </button>
                        </div>
                    </template>
                </LevelEditorNotification>
                <LevelEditorToolbar v-if="!hasToolModal('main')" pane="main" />
                <EditorToolModalHost pane="main" />
            </div>
            <MinimapColumn v-if="!isElevationEditorOpen || isElevationSideBySide" side="right" />
            <div
                v-if="isElevationEditorOpen && isElevationSideBySide"
                class="relative z-10 w-px flex-none bg-white/10"
            >
                <ResizeHandle
                    axis="x"
                    :label="i18n.elevation.resize"
                    :value="splitWidth"
                    :min="splitMinimum"
                    :max="100 - splitMinimum"
                    @start="onResizeStart"
                    @move="onResizeMove"
                    @end="onResizeEnd"
                    @cancel="onResizeCancel"
                    @step="setSplitWidth(splitWidth - pixelsToPercent($event))"
                    @set="setSplitWidth"
                    @reset="settings.elevationEditorWidth = 50"
                />
            </div>
            <div
                v-if="isElevationEditorOpen"
                class="relative min-w-0 flex-1 overflow-hidden"
                :style="isElevationSideBySide ? { flex: `0 0 ${splitWidth}%` } : undefined"
            >
                <ElevationEditor />
            </div>
            <LevelEditorContextMenu />
            <AutoscrollMarker />
        </div>
        <!-- Status height stays fixed when warnings arrive. -->
        <div
            class="status-bar surface-chrome z-10 flex shrink-0 flex-nowrap bg-preview text-xs whitespace-nowrap text-white/80"
            :class="[compactStatus ? 'status-bar-compact gap-x-1 px-1' : 'gap-x-4 px-2']"
            data-status-bar
        >
            <template v-for="item in statusItems" :key="item">
                <StatusLabel v-if="item === 'label'" :compact="compactStatus" />
                <FileChip v-else-if="item === 'warning'" :compact="compactStatus" />
                <span
                    v-else-if="item === 'tool' && !compactStatus"
                    class="min-w-12 grow self-center truncate"
                    data-status-tool
                    >{{ tool.title() }}</span
                >
                <StatusScope
                    v-else-if="item === 'group' || (item === 'stage' && isDynamicStages)"
                    :compact="compactStatus"
                    :parts="item === 'group' ? group : stage"
                    :path="item === 'group' ? groupPath : stagePath"
                    :icon="item === 'group' ? ManageGroupsIcon : ManageStagesIcon"
                    :icons-only="iconStatus"
                    :count="item === 'group' ? groupCount : stageCount"
                    :class="
                        compactStatus
                            ? iconStatus
                                ? 'w-8 flex-none'
                                : 'min-w-22 flex-1 basis-22'
                            : 'max-w-[40%] min-w-0'
                    "
                    :title="
                        item === 'group'
                            ? i18n.commands.manageGroups.title
                            : i18n.commands.manageStages.title
                    "
                    @click="
                        onPanelCommand($event, item === 'group' ? 'manageGroups' : 'manageStages')
                    "
                />
                <span
                    v-else-if="item === 'division' && !compactStatus"
                    class="shrink-0 self-center"
                    data-status-division
                    >1/{{ view.division }}</span
                >
            </template>
            <button
                v-if="!isPeeking"
                type="button"
                class="ghost focus-out ghost-chrome flex min-w-8 shrink-0 items-center justify-center gap-1 tabular-nums"
                :title="i18n.commands.timing.title"
                :aria-label="`${bpmLabel} · ${i18n.commands.timing.title}`"
                @click="onPanelCommand($event, 'timing')"
            >
                <TimingIcon />
                <span v-if="hostWidth >= 30 * rem">{{ bpmLabel }}</span>
            </button>
        </div>
    </div>
</template>

<style scoped>
.start-space {
    container-type: size;
}
.start-open {
    display: none;
}
@container (width >= 10rem) and (height >= 2.75rem) {
    .start-open {
        display: flex;
    }
}

.slot-busy,
.slot-busy :deep(*) {
    cursor: progress !important;
}

.status-bar {
    --status-row-height: 24px;
    height: var(--status-row-height);
}

.status-bar-compact {
    --status-row-height: 32px;
}
</style>
