import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	getMinecraftDirectoryPreferences,
	normalizeMinecraftDirectories,
	saveMinecraftDirectoryPreferences,
} from './minecraft-directories.ts'

function memoryStorage() {
	const entries = new Map<string, string>()
	return {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => entries.set(key, value),
		removeItem: (key: string) => entries.delete(key),
	}
}

test('configured directories accept legacy strings and keep the mode of the normalized entry', () => {
	assert.deepEqual(
		normalizeMinecraftDirectories([
			' /games/.minecraft/ ',
			'D:\\games\\.minecraft\\',
			{ path: '/games/.minecraft', mode: 'shared' },
			{ path: '/games/mods', mode: 'shared' },
			null,
		]),
		[
			{ path: '/games/.minecraft', mode: 'shared' },
			{ path: 'D:\\games\\.minecraft', mode: 'isolated' },
		],
	)
})

test('the default persists and falls back to the managed directory after removal', () => {
	const storage = memoryStorage()
	const directories = normalizeMinecraftDirectories(['/games/.minecraft', '/other/.minecraft'])
	const defaultPath = '/games/.minecraft'
	saveMinecraftDirectoryPreferences({ directories, defaultPath }, storage)
	assert.deepEqual(getMinecraftDirectoryPreferences(storage), { directories, defaultPath })

	storage.setItem('axolotl-minecraft-directories', JSON.stringify(directories.slice(1)))
	assert.deepEqual(getMinecraftDirectoryPreferences(storage), {
		directories: directories.slice(1),
		defaultPath: null,
	})

	saveMinecraftDirectoryPreferences({ directories, defaultPath: null }, storage)
	assert.deepEqual(getMinecraftDirectoryPreferences(storage), { directories, defaultPath: null })
})

test('unreadable directory preferences keep the managed directory as the default', () => {
	const storage = memoryStorage()
	storage.setItem('axolotl-minecraft-directories', 'not json')
	assert.deepEqual(getMinecraftDirectoryPreferences(storage), {
		directories: [],
		defaultPath: null,
	})
})
