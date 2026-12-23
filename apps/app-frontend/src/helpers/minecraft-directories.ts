import type { ExternalMinecraftRoot, MinecraftDirectoryPreferences } from '@modrinth/ui'

const directoriesKey = 'axolotl-minecraft-directories'
const defaultDirectoryKey = 'axolotl-default-minecraft-directory'

export function normalizeMinecraftDirectoryPath(path: string): string {
	return path.trim().replace(/[\\/]+$/, '')
}

export function isMinecraftDirectoryPath(path: string): boolean {
	return normalizeMinecraftDirectoryPath(path).split(/[\\/]/).at(-1)?.toLowerCase() === '.minecraft'
}

export function normalizeMinecraftDirectories(entries: unknown): ExternalMinecraftRoot[] {
	const directories = new Map<string, ExternalMinecraftRoot>()
	if (!Array.isArray(entries)) return []
	for (const entry of entries) {
		const value = typeof entry === 'string' ? { path: entry } : entry
		if (typeof value?.path !== 'string' || !isMinecraftDirectoryPath(value.path)) continue
		const path = normalizeMinecraftDirectoryPath(value.path)
		directories.set(path, { path, mode: value.mode === 'shared' ? 'shared' : 'isolated' })
	}
	return [...directories.values()]
}

export function getMinecraftDirectoryPreferences(
	storage?: Pick<Storage, 'getItem'>,
): MinecraftDirectoryPreferences {
	try {
		const source = storage ?? localStorage
		const directories = normalizeMinecraftDirectories(
			JSON.parse(source.getItem(directoriesKey) ?? '[]'),
		)
		const storedDefault = normalizeMinecraftDirectoryPath(source.getItem(defaultDirectoryKey) ?? '')
		const defaultPath = directories.find((entry) => entry.path === storedDefault)?.path ?? null
		return { directories, defaultPath }
	} catch {
		return { directories: [], defaultPath: null }
	}
}

export function getDefaultMinecraftDirectory(): ExternalMinecraftRoot | null {
	const { directories, defaultPath } = getMinecraftDirectoryPreferences()
	return directories.find((entry) => entry.path === defaultPath) ?? null
}

export function saveMinecraftDirectoryPreferences(
	{ directories, defaultPath }: MinecraftDirectoryPreferences,
	storage: Pick<Storage, 'setItem' | 'removeItem'> = localStorage,
) {
	storage.setItem(directoriesKey, JSON.stringify(directories))
	if (defaultPath === null) {
		storage.removeItem(defaultDirectoryKey)
	} else {
		storage.setItem(defaultDirectoryKey, defaultPath)
	}
}
