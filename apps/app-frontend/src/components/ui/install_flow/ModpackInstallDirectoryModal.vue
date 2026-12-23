<template>
	<NewModal
		ref="modal"
		:header="formatMessage(messages.header)"
		width="min(31rem, calc(100vw - 4rem))"
		:before-hide="() => !isBusy"
		:on-hide="beginClosing"
		:on-after-hide="finishSelection"
		scrollable
	>
		<div class="flex min-w-0 flex-col gap-4">
			<div class="text-contrast break-all font-semibold">
				{{ name }}
			</div>
			<template v-if="showWarning">
				<Admonition
					type="warning"
					:header="formatMessage(messages.warningTitle)"
					:body="formatMessage(messages.warningBody)"
				/>
				<div>
					<p class="mt-0 leading-tight">{{ formatMessage(messages.body) }}</p>
					<p class="text-orange mb-0 font-semibold leading-tight">
						{{ formatMessage(messages.malwareStatement) }}
					</p>
				</div>
				<Checkbox
					v-model="dontShowAgain"
					:label="formatMessage(messages.dontShowAgain)"
					:disabled="isBusy"
				/>
			</template>
			<MinecraftDirectorySelect
				v-if="showDirectoryPicker"
				v-model="minecraftDirectoryPath"
				:directories="minecraftDirectories"
				:disabled="isBusy"
				:isolated-only="isolatedOnly"
			/>
		</div>
		<template #actions>
			<div class="flex justify-end gap-2">
				<ButtonStyled type="outlined">
					<button :disabled="isBusy" @click="modal?.hide()">
						<XIcon />
						{{ formatMessage(commonMessages.cancelButton) }}
					</button>
				</ButtonStyled>
				<ButtonStyled :color="showWarning ? 'orange' : 'brand'">
					<button :disabled="isBusy" @click="proceed">
						<SpinnerIcon v-if="isProceeding" class="animate-spin" />
						<CircleArrowRightIcon v-else />
						{{ formatMessage(showWarning ? messages.installAnyway : commonMessages.installButton) }}
					</button>
				</ButtonStyled>
			</div>
		</template>
	</NewModal>
</template>

<script setup lang="ts">
import { CircleArrowRightIcon, SpinnerIcon, XIcon } from '@modrinth/assets'
import {
	Admonition,
	ButtonStyled,
	Checkbox,
	commonMessages,
	defineMessages,
	type ExternalMinecraftRoot,
	injectNotificationManager,
	MinecraftDirectorySelect,
	NewModal,
	useVIntl,
} from '@modrinth/ui'
import { computed, onBeforeUnmount, ref, useTemplateRef } from 'vue'

import { getMinecraftDirectoryPreferences } from '@/helpers/minecraft-directories'
import { get as getSettings, set as setSettings } from '@/helpers/settings'
import { useTheming } from '@/store/state'
import type { FeatureFlag } from '@/store/theme.ts'

const { formatMessage } = useVIntl()
const { handleError } = injectNotificationManager()
const themeStore = useTheming()
const skipUnknownPackWarningFeatureFlag = 'skip_unknown_pack_warning' as FeatureFlag

const dontShowAgain = ref(false)
const modal = useTemplateRef<InstanceType<typeof NewModal>>('modal')
let resolveSelection: ((directory: ExternalMinecraftRoot | null | undefined) => void) | undefined
let confirmedDirectory: ExternalMinecraftRoot | null | undefined
const isProceeding = ref(false)
const isClosing = ref(false)
const isBusy = computed(() => isProceeding.value || isClosing.value)
const name = ref('')
const showWarning = ref(false)
const showDirectoryPicker = ref(false)
const isolatedOnly = ref(false)
const minecraftDirectories = ref<ExternalMinecraftRoot[]>([])
const minecraftDirectoryPath = ref<string | null>(null)

const messages = defineMessages({
	header: {
		id: 'unknown-pack-warning-modal.header',
		defaultMessage: 'Confirm installation',
	},
	warningTitle: {
		id: 'unknown-pack-warning-modal.warning.title',
		defaultMessage: 'Unknown file warning',
	},
	warningBody: {
		id: 'unknown-pack-warning-modal.warning.body',
		defaultMessage: `We couldn't find this file on Modrinth. We strongly recommend only installing files from sources you trust.`,
	},
	body: {
		id: 'unknown-pack-warning-modal.body',
		defaultMessage: `A file is only reviewed if it’s uploaded to Modrinth, regardless of its file format (including .mrpack).`,
	},
	malwareStatement: {
		id: 'unknown-pack-warning-modal.malware-statement',
		defaultMessage: `Malware is often distributed through modpack files by sharing them on platforms like Discord.`,
	},
	dontShowAgain: {
		id: 'unknown-pack-warning-modal.dont-show-again',
		defaultMessage: `Don't show this warning again`,
	},
	installAnyway: {
		id: 'unknown-pack-warning-modal.install-anyway',
		defaultMessage: `Install anyway`,
	},
})

async function selectDirectory(options: {
	name: string
	unknownFile?: boolean
	chooseDirectory?: boolean
	isolatedOnly?: boolean
}) {
	if (resolveSelection) return undefined

	const preferences = getMinecraftDirectoryPreferences()
	const defaultDirectory =
		preferences.directories.find(
			(entry) =>
				entry.path === preferences.defaultPath &&
				(!options.isolatedOnly || entry.mode === 'isolated'),
		) ?? null
	const warn =
		options.unknownFile === true && !themeStore.getFeatureFlag(skipUnknownPackWarningFeatureFlag)
	const pick = options.chooseDirectory !== false && preferences.directories.length > 0
	if (!warn && !pick) {
		return defaultDirectory
	}
	if (!modal.value) return undefined

	name.value = options.name
	dontShowAgain.value = false
	showWarning.value = warn
	showDirectoryPicker.value = pick
	isolatedOnly.value = options.isolatedOnly === true
	minecraftDirectories.value = preferences.directories
	minecraftDirectoryPath.value = defaultDirectory?.path ?? null
	return await new Promise<ExternalMinecraftRoot | null | undefined>((resolve) => {
		resolveSelection = resolve
		modal.value?.show()
	})
}

function beginClosing() {
	isClosing.value = true
}

function finishSelection() {
	const resolve = resolveSelection
	const directory = confirmedDirectory
	resolveSelection = undefined
	confirmedDirectory = undefined
	isClosing.value = false
	resolve?.(directory)
}

async function proceed() {
	const resolve = resolveSelection
	if (!resolve || isBusy.value) return
	isProceeding.value = true
	try {
		if (showWarning.value && dontShowAgain.value) {
			const settings = await getSettings()
			settings.feature_flags[skipUnknownPackWarningFeatureFlag] = true
			await setSettings(settings)
			themeStore.featureFlags[skipUnknownPackWarningFeatureFlag] = true
		}
	} catch (error) {
		handleError(error)
		return
	} finally {
		isProceeding.value = false
	}
	if (resolveSelection !== resolve) return
	confirmedDirectory =
		minecraftDirectories.value.find(
			(entry) =>
				entry.path === minecraftDirectoryPath.value &&
				(!isolatedOnly.value || entry.mode === 'isolated'),
		) ?? null
	await modal.value?.hide()
}

onBeforeUnmount(() => {
	confirmedDirectory = undefined
	finishSelection()
})
defineExpose({ selectDirectory })
</script>
