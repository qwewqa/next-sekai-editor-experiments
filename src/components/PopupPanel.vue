<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef } from 'vue'
import { vScrollEdges } from '../directives/scrollEdges'
import { holdsChord } from '../editor/controls/heldKeys'
import { workspaceDockAttribute } from '../editor/workspace'
import { swallowPress } from '../utils/swallowPress'
import { getPopupViewport, placePopup, type PopupPlacement } from './placePopup'

const props = withDefaults(
    defineProps<{
        anchor: HTMLElement
        label: string
        role?: 'dialog' | 'group'
        align?: 'start' | 'end'
        beside?: 'left' | 'right'
        /** Extra classes on the popup surface, e.g. width caps on desktop. */
        panelClass?: string
        /** Selector within the panel for the control to focus and scroll into view on open. */
        initialFocus?: string
    }>(),
    {
        role: 'dialog',
        align: 'end',
        beside: undefined,
        panelClass: '',
        initialFocus: undefined,
    },
)

const emit = defineEmits<{
    close: [restoreFocus: boolean, outsidePointer?: boolean]
}>()

const panel = useTemplateRef<HTMLDivElement>('panel')
const scroller = useTemplateRef<HTMLDivElement>('scroller')

// A modal dialog renders in the top layer, so a popup opened from inside one
// must render inside it too to appear above it.
const container = computed(() => props.anchor.closest('dialog') ?? 'body')

const placement = ref<PopupPlacement>()
let anchorAt: { left: number; top: number } | undefined

const place = () => {
    const element = panel.value
    if (!element || !props.anchor.isConnected) return
    const anchor = props.anchor.getBoundingClientRect()
    anchorAt = { left: anchor.left, top: anchor.top }
    const width = element.offsetWidth
    const height = scroller.value?.scrollHeight ?? element.scrollHeight
    placement.value = placePopup(anchor, { width, height }, getPopupViewport(), {
        beside: props.beside,
        align: props.align,
    })
}

const focusableSelector =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

const focusables = (): HTMLElement[] => {
    const root = panel.value
    if (!root) return []
    const out: HTMLElement[] = []
    for (const el of root.querySelectorAll<HTMLElement>(focusableSelector)) {
        if (el.getClientRects().length > 0 && !el.closest('[inert]')) out.push(el)
    }
    return out
}

const firstFocusable = (): HTMLElement | undefined => focusables()[0]

const onDismiss = () => {
    emit('close', !!panel.value?.contains(document.activeElement))
}

const onOutside = (event: PointerEvent) => {
    const target = event.target
    if (!(target instanceof Node)) return
    if (
        panel.value?.contains(target) ||
        (props.anchor instanceof HTMLButtonElement && props.anchor.contains(target))
    ) {
        return
    }
    swallowPress(event)
    emit('close', true, true)
}

const onScroll = (event: Event) => {
    if (event.target instanceof Node && panel.value?.contains(event.target)) return
    const anchor = props.anchor.getBoundingClientRect()
    if (
        anchorAt &&
        Math.abs(anchor.left - anchorAt.left) < 1 &&
        Math.abs(anchor.top - anchorAt.top) < 1
    ) {
        return
    }
    emit('close', false)
}

const onKeydown = (event: KeyboardEvent) => {
    if (holdsChord(event)) {
        event.preventDefault()
        return
    }
    if (event.key === 'Escape') {
        event.preventDefault()
        emit('close', true)
    } else if (event.key === 'Tab') {
        // Close once Tab leaves the popup's focusable edges so focus returns to the anchor first
        // instead of escaping behind the open popup.
        const list = focusables()
        const current = list.findIndex((el) => el === document.activeElement)
        const leaving =
            list.length === 0 ||
            (event.shiftKey ? current <= 0 : current === -1 || current === list.length - 1)
        if (leaving) emit('close', true)
    }
}

let active = true
const isActive = () => active

onMounted(async () => {
    await nextTick()
    if (!isActive()) return
    place()
    await nextTick()
    if (!isActive()) return
    const preferred = props.initialFocus
        ? panel.value?.querySelector<HTMLElement>(props.initialFocus)
        : undefined
    const target = preferred ?? firstFocusable() ?? panel.value
    target?.focus({ preventScroll: !preferred })
    window.addEventListener('pointerdown', onOutside, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onDismiss)
    window.addEventListener('blur', onDismiss)
    window.visualViewport?.addEventListener('resize', place)
})

onUnmounted(() => {
    active = false
    window.removeEventListener('pointerdown', onOutside, true)
    window.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('resize', onDismiss)
    window.removeEventListener('blur', onDismiss)
    window.visualViewport?.removeEventListener('resize', place)
})

defineExpose({
    reposition: place,
})
</script>

<template>
    <Teleport :to="container">
        <div
            class="fixed inset-0 z-40 bg-black/30 sm:hidden"
            aria-hidden="true"
            @mousedown.prevent
        />
        <div
            ref="panel"
            :[workspaceDockAttribute]="'popup'"
            :role
            tabindex="-1"
            :aria-label="label"
            class="popup-surface popup-sheet fixed z-50"
            :class="[panelClass, { invisible: !placement }]"
            :style="{
                left: `${placement?.left ?? 0}px`,
                top: `${placement?.top ?? 0}px`,
                maxHeight: placement?.maxHeight === undefined ? '' : `${placement.maxHeight}px`,
            }"
            @keydown.stop="onKeydown"
            @contextmenu.prevent
        >
            <div ref="scroller" v-scroll-edges class="popup-scroller">
                <slot />
            </div>
        </div>
    </Teleport>
</template>
