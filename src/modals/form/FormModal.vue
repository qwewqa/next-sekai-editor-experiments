<script setup lang="ts">
import { provide, useSlots, useTemplateRef } from 'vue'
import { i18n } from '../../i18n'
import BaseModal from '../BaseModal.vue'
import { stackLongValuesKey } from './fieldLayout'
import { guardDraft } from './guardDraft'

// Long values go below their label, as in Settings.
provide(stackLongValuesKey, true)

const slots = useSlots()

const props = defineProps<{
    title: string
    submitOnClose?: boolean
    hasChanges?: () => boolean
}>()

const form = useTemplateRef<HTMLFormElement>('form')
const guard = guardDraft(form, props.hasChanges)

const emit = defineEmits<{
    submit: [source: 'confirm' | 'close']
    close: []
}>()

const submit = (source: 'confirm' | 'close') => {
    if (source === 'close' && !form.value?.reportValidity()) return
    // A button can be activated without moving focus. Number fields commit on change.
    form.value?.querySelector<HTMLInputElement>('input:focus')?.blur()
    emit('submit', source)
}
</script>

<template>
    <BaseModal :title @close="submitOnClose ? submit('close') : $emit('close')">
        <form
            ref="form"
            v-bind="guard"
            @modalcancel="$emit('close')"
            @submit.prevent="submit('confirm')"
        >
            <div class="flex flex-col gap-3">
                <slot />
            </div>

            <!-- With extra actions, a phone stacks them as the choice dialogs do: Confirm on top. -->
            <div
                class="mt-4 flex flex-wrap justify-end gap-2"
                :class="
                    slots.actions ? 'max-[480px]:flex-col-reverse max-[480px]:*:w-full' : undefined
                "
            >
                <slot name="actions" />
                <input
                    class="btn btn-primary h-9 max-w-full min-w-24 truncate rounded-full px-4"
                    type="submit"
                    :value="i18n.modals.form.confirm"
                />
            </div>
        </form>
    </BaseModal>
</template>
