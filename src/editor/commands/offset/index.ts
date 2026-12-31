import type { Command } from '..'
import { i18n } from '../../../i18n'
import { notify } from '../../notification'
import { isSidebarVisible, revealPropertiesSection } from '../../sidebars'
import { showToolModal } from '../../toolModals'
import { switchToolTo, toolName } from '../../tools'
import OffsetIcon from './OffsetIcon.vue'
import OffsetPropertiesModal from './OffsetPropertiesModal.vue'

export const offset: Command = {
    title: () => i18n.value.commands.offset.title,
    icon: {
        is: OffsetIcon,
    },

    execute() {
        const active = toolName.value === 'offset'
        switchToolTo('offset')
        if (isSidebarVisible.value) {
            revealPropertiesSection('tool')
            notify(() => i18n.value.commands.offset.switched)
        } else if (active) {
            void showToolModal(OffsetPropertiesModal, {})
        } else {
            notify(() => i18n.value.commands.offset.enter)
        }
    },
}
