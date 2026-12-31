<script setup lang="ts">
import { i18n } from '../../../i18n'
import PropertiesModal from '../../../modals/form/PropertiesModal.vue'
import OffsetField from '../../tools/offset/OffsetField.vue'
</script>

<template>
    <PropertiesModal :title="i18n.commands.offset.title">
        <OffsetField />
    </PropertiesModal>
</template>
