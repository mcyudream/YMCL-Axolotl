export interface ExternalMinecraftRoot {
	path: string
	mode: 'isolated' | 'shared'
}

export interface MinecraftDirectoryPreferences {
	directories: ExternalMinecraftRoot[]
	defaultPath: string | null
}
