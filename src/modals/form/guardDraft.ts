import { computed, onBeforeUnmount, type Ref } from 'vue'
import { platform } from '../../platform'
import { holdsTyping } from './resync'

// Single-line fields commit on change. A reload or backdrop tap can come before blur.
const typing = (form: Element | null) => {
    const inputs = form?.querySelectorAll('input[type="text"], input[type="number"]') ?? []
    return [...inputs].some(holdsTyping)
}

export const draftHoldsTyping = (dialog: Element) =>
    typing(dialog.querySelector('[data-modal-draft]'))

/** Bind the returned attributes to the form. Escape still reaches the field first. */
export const guardDraft = (form: Ref<HTMLFormElement | null>, changed?: () => boolean) => {
    if (!changed) return {}
    onBeforeUnmount(platform.onCloseRequested(() => !changed() && !typing(form.value)))
    return computed(() => ({
        'data-modal-draft': '',
        'data-modal-busy': changed() || undefined,
    }))
}
