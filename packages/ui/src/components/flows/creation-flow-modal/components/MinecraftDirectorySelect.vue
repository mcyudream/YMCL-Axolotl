<script setup lang="ts">
import { computed } from 'vue'

import { defineMessages, useVIntl } from '#ui/composables/i18n'

import Combobox from '../../../base/Combobox.vue'
import type { ExternalMinecraftRoot } from '../minecraft-directory'

const props = defineProps<{
	directories: readonly ExternalMinecraftRoot[]
	label?: string
	hideLabel?: boolean
	disabled?: boolean
	isolatedOnly?: boolean
}>()
const path = defineModel<string | null>({ required: true })
const { formatMessage } = useVIntl()

const messages = defineMessages({
	label: {
		id: 'creation-flow.modal.custom-setup.game-dir.label',
		defaultMessage: 'Game directory',
	},
	managed: {
		id: 'creation-flow.modal.custom-setup.game-dir.managed',
		defaultMessage: 'Axolotl directory',
	},
	sharedNote: {
		id: 'creation-flow.game-dir.shared-note',
		defaultMessage: 'Instances using this shared directory use the same mods, configs, and saves.',
	},
	isolatedOnlyNote: {
		id: 'creation-flow.game-dir.isolated-only-note',
		defaultMessage: 'Synced modpacks require a managed or version-isolated directory.',
	},
})

const directories = computed(() =>
	props.isolatedOnly
		? props.directories.filter((entry) => entry.mode === 'isolated')
		: props.directories,
)
const selectedDirectory = computed(() =>
	directories.value.find((entry) => entry.path === path.value),
)
const selectedPath = computed({
	get: () => selectedDirectory.value?.path ?? null,
	set: (value: string | null) => (path.value = value),
})
const options = computed(() => [
	{ value: null, label: formatMessage(messages.managed) },
	...directories.value.map((entry) => ({ value: entry.path, label: entry.path })),
])
const label = computed(() => props.label ?? formatMessage(messages.label))
</script>

<template>
	<div class="flex w-full min-w-0 flex-col gap-2">
		<span v-if="!hideLabel" class="text-contrast font-semibold">{{ label }}</span>
		<Combobox
			v-model="selectedPath"
			:options="options"
			:aria-label="label"
			:title="selectedPath ?? undefined"
			:disabled="disabled"
		/>
		<p v-if="selectedDirectory?.mode === 'shared'" class="text-secondary m-0 text-sm">
			{{ formatMessage(messages.sharedNote) }}
		</p>
		<p
			v-else-if="isolatedOnly && directories.length !== props.directories.length"
			class="text-secondary m-0 text-sm"
		>
			{{ formatMessage(messages.isolatedOnlyNote) }}
		</p>
	</div>
</template>
