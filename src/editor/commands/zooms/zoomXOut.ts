import type { Command } from '..'
import { i18n } from '../../../i18n'
import { settings } from '../../../settings'
import ZoomXOutIcon from './ZoomXOutIcon.vue'

export const zoomXOut: Command = {
    title: () => i18n.value.commands.zooms.zoomXOut.title,
    icon: {
        is: ZoomXOutIcon,
    },

    readOnly: true,

    execute() {
        settings.width *= 1.1
    },
}
