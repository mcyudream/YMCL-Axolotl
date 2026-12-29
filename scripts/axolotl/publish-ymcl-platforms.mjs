import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

export const updatePlatforms = [{ origin: 'https://www.yudream.online', secret: 'YUDREAM_API_KEY' }]

const pluginPath = '/api/plugins/ymcl-content'
const expectedTargets = ['windows-x86_64']
const uploadTimeoutSeconds = 5 * 60
const retryableReadErrors = new Set([
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_SOCKET',
	'ECONNRESET',
	'ETIMEDOUT',
])
const retryableUploadErrors = new Set([7, 18, 28, 35, 52, 55, 56, 92, 'ECONNRESET', 'ETIMEDOUT'])
const retryableUploadStatuses = new Set([408, 413, 429, 500, 502, 503, 504, 554])

function failureDetails(error, secrets = []) {
	const seen = new Set()
	const details = []
	function visit(value) {
		if (!value || seen.has(value) || seen.size >= 8) return
		seen.add(value)
		let message = `${value.name ?? 'Error'}${value.code ? ` [${value.code}]` : ''}: ${value.message ?? String(value)}`
		for (const secret of secrets.filter(Boolean)) message = message.replaceAll(secret, '[redacted]')
		details.push(message)
		visit(value.cause)
		for (const nested of value.errors ?? []) visit(nested)
	}
	visit(error)
	return details.join(' <- ')
}

export async function prepareRelease(catalog, release, tag, signaturesDirectory) {
	const version = tag.replace(/^v/, '')
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
		throw new Error('Invalid release version')
	if (
		catalog.version !== version ||
		release.tag_name !== tag ||
		release.draft ||
		!release.published_at
	) {
		throw new Error('A published GitHub release and matching artifact catalog are required')
	}
	if (!Array.isArray(catalog.artifacts) || !catalog.artifacts.length)
		throw new Error('No release artifacts')
	const repository = process.env.GITHUB_REPOSITORY ?? 'mcyudream/YMCL-Axolotl'
	const assetsPrefix = `https://github.com/${repository}/releases/download/${tag}/`
	const targets = new Set()
	const filenames = new Set()
	const artifacts = await Promise.all(
		catalog.artifacts.map(async (artifact) => {
			if (!['windows', 'windows-x86_64'].includes(artifact.platform))
				throw new Error('Only Windows release artifacts are currently supported')
			if (
				!artifact.filename ||
				basename(artifact.filename) !== artifact.filename ||
				filenames.has(artifact.filename)
			) {
				throw new Error('Unsafe or duplicate release filename')
			}
			filenames.add(artifact.filename)
			if (
				!/^[a-f0-9]{64}$/i.test(artifact.sha256) ||
				!Number.isSafeInteger(artifact.size) ||
				artifact.size <= 0
			) {
				throw new Error(`Invalid digest or size for ${artifact.filename}`)
			}
			if (artifact.downloadUrl !== `${assetsPrefix}${artifact.filename}`) {
				throw new Error(`Unexpected release download origin for ${artifact.filename}`)
			}
			let signature = null
			if (artifact.signatureFilename) {
				if (artifact.signatureFilename !== `${artifact.filename}.sig`)
					throw new Error('Invalid signature filename')
				signature = (
					await readFile(join(signaturesDirectory, artifact.signatureFilename), 'utf8')
				).trim()
				if (!/^[A-Za-z0-9+/=]+$/.test(signature))
					throw new Error(`Invalid signature for ${artifact.filename}`)
			}
			if (artifact.kind === 'updater') {
				if (!signature) throw new Error(`Missing updater signature for ${artifact.filename}`)
				for (const target of artifact.targetPlatforms ?? []) {
					if (!expectedTargets.includes(target))
						throw new Error(`Unsupported updater target ${target}`)
					if (targets.has(target)) throw new Error(`Duplicate updater target ${target}`)
					targets.add(target)
				}
			}
			return { ...artifact, signature }
		}),
	)
	for (const target of expectedTargets) {
		if (!targets.has(target)) throw new Error(`Missing updater target ${target}`)
	}
	const publishedAt = Date.parse(release.published_at)
	if (!Number.isFinite(publishedAt)) throw new Error('Invalid release publication date')
	return {
		version,
		channel: version.includes('-') ? 'beta' : 'release',
		title: `YMCL ${version}`,
		notes: release.body ?? '',
		publishedAt: String(publishedAt),
		forceUpdate: false,
		externalUrl: release.html_url,
		artifacts,
	}
}

function matchesArtifact(actual, expected) {
	return (
		actual?.filename === expected.filename &&
		actual.sha256 === expected.sha256 &&
		(actual.size === expected.size || actual.size === String(expected.size)) &&
		actual.kind === expected.kind &&
		actual.platform === expected.platform &&
		actual.architecture === expected.architecture &&
		(actual.variant ?? '') === (expected.variant ?? '') &&
		(actual.signature ?? null) === (expected.signature ?? null) &&
		JSON.stringify(actual.targetPlatforms ?? []) === JSON.stringify(expected.targetPlatforms ?? [])
	)
}

function canUseVerifiedReleaseUrl(error) {
	const pending = [error]
	const seen = new Set()
	while (pending.length) {
		const current = pending.pop()
		if (!current || seen.has(current)) continue
		seen.add(current)
		if (retryableUploadErrors.has(current.code) || retryableUploadStatuses.has(current.status))
			return true
		pending.push(current.cause, ...(current.errors ?? []))
	}
	return false
}

export async function downloadArtifact(artifact, directory, fetcher = fetch) {
	const started = Date.now()
	const source = new URL(artifact.downloadUrl).hostname
	const sourceName = source === 'github.com' ? 'GitHub' : source
	console.log(`[${sourceName}] Downloading ${artifact.filename} (${artifact.size} bytes)`)
	try {
		const response = await fetcher(artifact.downloadUrl, {
			signal: AbortSignal.timeout(10 * 60_000),
			...(source === 'gh-proxy.com'
				? { redirect: 'error', headers: { Accept: 'application/json' } }
				: {}),
		})
		if (!response.ok || !response.body)
			throw new Error(`Download failed for ${artifact.filename}: HTTP ${response.status}`)
		const destination = join(directory, artifact.filename)
		const hash = createHash('sha256')
		let bytes = 0
		await pipeline(
			Readable.fromWeb(response.body),
			new Transform({
				transform(chunk, _encoding, callback) {
					bytes += chunk.length
					if (bytes > artifact.size)
						return callback(new Error(`Oversized artifact ${artifact.filename}`))
					hash.update(chunk)
					callback(null, chunk)
				},
			}),
			createWriteStream(destination),
		)
		if (bytes !== artifact.size || hash.digest('hex') !== artifact.sha256) {
			throw new Error(`Digest or size mismatch for ${artifact.filename}`)
		}
		console.log(
			`[${sourceName}] Verified SHA-256 and size of ${artifact.filename} in ${Date.now() - started}ms`,
		)
		return destination
	} catch (error) {
		throw new Error(
			`${sourceName} download ${artifact.filename} failed after ${Date.now() - started}ms: ${failureDetails(error)}`,
		)
	}
}

export async function uploadMultipart(url, apiKey, body, file) {
	if (/[\r\n]/.test(apiKey)) throw new Error('Invalid upload credential')
	const quote = (value) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
	const args = [
		'--silent',
		'--show-error',
		'--http1.1',
		'--connect-timeout',
		'30',
		'--max-time',
		String(uploadTimeoutSeconds),
		'--header',
		'@-',
		'--write-out',
		'\n%{http_code}',
	]
	for (const [name, value] of body) {
		if (name === 'file') {
			args.push('--form', `file=@${quote(file)};filename=${quote(value.name)}`)
		} else {
			args.push('--form-string', `${name}=${value}`)
		}
	}
	args.push('--url', url)
	const attempts = 3
	for (let attempt = 1; attempt <= attempts; attempt++) {
		let response
		try {
			const output = await new Promise((resolve, reject) => {
				const child = execFile(
					'curl',
					args,
					{ timeout: (uploadTimeoutSeconds + 10) * 1000, maxBuffer: 2 * 1024 * 1024 },
					(error, stdout) => (error ? reject(error) : resolve(stdout)),
				)
				child.stdin.on('error', () => {})
				child.stdin.end(`Accept: application/json\nX-API-Key: ${apiKey}\n`)
			})
			const boundary = output.lastIndexOf('\n')
			const status = Number(output.slice(boundary + 1))
			response = new Response([204, 205, 304].includes(status) ? null : output.slice(0, boundary), {
				status,
			})
			if (![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === attempts)
				return response
		} catch (error) {
			if (!retryableUploadErrors.has(error.code) || attempt === attempts) throw error
		}
		console.log(
			`[${new URL(url).hostname}] Upload interrupted${response ? ` (HTTP ${response.status})` : ''}; retrying (${attempt}/${attempts - 1})`,
		)
		await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
	}
}

export async function publishPlatform(platform, apiKey, release, artifactFile, fetcher = fetch) {
	const { origin, secret } = platform
	if (!updatePlatforms.some((site) => site.origin === origin))
		throw new Error('Unknown publish origin')
	if (!apiKey?.trim()) throw new Error(`${origin}: missing ${secret}`)
	const admin = `${pluginPath}/admin/update/releases`
	const releasePath = `${admin}/${encodeURIComponent(release.version)}`
	const updaters = release.artifacts.filter((artifact) => artifact.kind === 'updater')
	const legacyUpdaterUrl =
		'https://github.com/mcyudream/YMCL-Axolotl/releases/download/v2.3.2/YMCL_2.3.2_x64-setup.nsis.zip'
	const recoveryUrl = (artifact) =>
		release.version === '2.3.2' && artifact.kind === 'updater' && artifact.downloadUrl === legacyUpdaterUrl
			? `https://gh-proxy.com/${legacyUpdaterUrl}`
			: undefined
	const repairedUrls = new Map()
	const hostedFileUrl = (filename) =>
		`${origin}${pluginPath}/v1/update/files/${encodeURIComponent(release.version)}/${encodeURIComponent(filename)}`
	const isHostedUpdater = (artifact) =>
		artifact.hostedLocally &&
		artifact.fileKey &&
		(!artifact.downloadUrl || artifact.downloadUrl === hostedFileUrl(artifact.filename))

	async function request(path, requestOptions = {}, remainingReadRetries = 2) {
		const { method = 'GET', body, file, publicRequest = false, optional = false } = requestOptions
		const multipart = body instanceof FormData
		const started = Date.now()
		const context = `${origin}: ${method} ${path}`
		console.log(`[${new URL(origin).hostname}] ${method} ${path}`)
		try {
			const options = {
				method,
				headers: {
					Accept: 'application/json',
					...(!publicRequest ? { 'X-API-Key': apiKey } : {}),
					...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
				},
				...(body ? { body: multipart ? body : JSON.stringify(body) } : {}),
				signal: AbortSignal.timeout(file ? uploadTimeoutSeconds * 1000 : 30_000),
				redirect: 'error',
			}
			const response =
				multipart && file && fetcher === fetch
					? await uploadMultipart(`${origin}${path}`, apiKey, body, file)
					: await fetcher(`${origin}${path}`, options)
			console.log(
				`[${new URL(origin).hostname}] HTTP ${response.status} in ${Date.now() - started}ms`,
			)
			if (optional && response.status === 404) return null
			if (!response.ok || response.status === 204) {
				throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
			}
			const data = await response.json()
			if (data.code !== undefined && data.code !== 200 && data.code !== 0) {
				throw new Error('API rejected request')
			}
			return data.data ?? data
		} catch (error) {
			const code = error.cause?.code ?? error.code
			if (method === 'GET' && remainingReadRetries > 0 && retryableReadErrors.has(code)) {
				console.warn(`${context} failed with ${code}; retrying`)
				await new Promise((resolve) => setTimeout(resolve, 1000))
				return request(path, requestOptions, remainingReadRetries - 1)
			}
			throw new Error(
				`${context} failed after ${Date.now() - started}ms: ${failureDetails(error, [apiKey])}`,
				{ cause: error },
			)
		}
	}

	async function uploadArtifact(artifact, id = artifact.filename, registerFile = false) {
		const file = await artifactFile(artifact)
		const { kind, variant, platform, architecture, filename, signature } = artifact
		const metadata = { id, kind, variant, platform, architecture, filename, signature }
		const targetPlatforms = artifact.targetPlatforms ?? []
		let path = `${releasePath}/artifacts`
		let body
		if (registerFile) {
			body = {
				...metadata,
				targetPlatforms,
				mode: 'file',
				data: (await readFile(file)).toString('base64'),
			}
		} else {
			path += '/upload'
			body = new FormData()
			body.append('file', await openAsBlob(file), filename)
			for (const [name, value] of Object.entries(metadata)) {
				if (value) body.append(name, value)
			}
			body.append('targetPlatforms', targetPlatforms.join(','))
		}
		let updated
		try {
			updated = await request(path, { method: 'POST', body, file })
		} catch (error) {
			if (artifact.kind === 'updater' || !canUseVerifiedReleaseUrl(error)) throw error
			return null
		}
		if (
			!updated.artifacts?.some(
				(actual) =>
					matchesArtifact(actual, artifact) &&
					(artifact.kind === 'updater' ? isHostedUpdater(actual) : actual.hostedLocally),
			)
		) {
			throw new Error(`${origin}: uploaded artifact integrity check failed for ${artifact.filename}`)
		}
		console.log(`[${new URL(origin).hostname}] Uploaded ${artifact.filename}`)
		return updated
	}

	async function registerReleaseUrl(artifact, id = artifact.filename) {
		const registered = await request(`${releasePath}/artifacts`, {
			method: 'POST',
			body: { ...artifact, id, mode: 'url' },
		})
		if (
			!registered.artifacts?.some(
				(actual) =>
					matchesArtifact(actual, artifact) && actual.downloadUrl === artifact.downloadUrl,
			)
		)
			throw new Error(`${origin}: ${artifact.kind} download URL or metadata mismatch`)
		return registered
	}

	const existing = await request(releasePath, { optional: true })
	if (existing?.enabled) {
		if (
			existing.yanked ||
			existing.notes !== release.notes ||
			existing.artifacts?.length !== release.artifacts.length ||
			!release.artifacts.every((expected) =>
				existing.artifacts.some(
					(actual) =>
						matchesArtifact(actual, expected) &&
						(!['portable', 'updater'].includes(expected.kind) ||
							(expected.kind === 'updater' ? isHostedUpdater(actual) : actual.hostedLocally) ||
							actual.downloadUrl === expected.downloadUrl ||
							(actual.downloadUrl && actual.downloadUrl === recoveryUrl(expected))),
				),
			)
		) {
			throw new Error(`${origin}: refusing to overwrite an already published version`)
		}
		for (const artifact of updaters) {
			const current = existing.artifacts.find((actual) => matchesArtifact(actual, artifact))
			if (isHostedUpdater(current)) continue
			const url = recoveryUrl(artifact)
			const id = current.id ?? artifact.filename
			if (url) {
				const mirrored = { ...artifact, downloadUrl: url }
				await artifactFile(mirrored)
				if (current.downloadUrl !== url) await registerReleaseUrl(mirrored, id)
				repairedUrls.set(artifact.filename, url)
			} else {
				await uploadArtifact(artifact, id, true)
			}
		}
	} else {
		const { artifacts: expectedArtifacts, ...metadata } = release
		let staged = await request(admin, { method: 'POST', body: { ...metadata, enabled: false } })
		let useReleaseUrls = false
		const uploadOrder = [
			...updaters,
			...expectedArtifacts.filter((artifact) => artifact.kind !== 'updater'),
		]
		for (const artifact of uploadOrder) {
			const updater = artifact.kind === 'updater'
			const previous = staged.artifacts?.some(
				(actual) =>
					matchesArtifact(actual, artifact) &&
					(updater
						? isHostedUpdater(actual)
						: actual.hostedLocally || actual.downloadUrl === artifact.downloadUrl),
			)
			if (previous) continue
			if (!updater && (artifact.kind === 'portable' || useReleaseUrls)) {
				staged = await registerReleaseUrl(artifact)
				continue
			}
			const uploaded = await uploadArtifact(artifact)
			if (uploaded) {
				staged = uploaded
				continue
			}
			console.warn(
				`[${new URL(origin).hostname}] Using GitHub installer downloads after the upload failed`,
			)
			useReleaseUrls = true
			staged = await registerReleaseUrl(artifact)
		}
		const artifacts = expectedArtifacts.map((expected) => {
			const actual = staged.artifacts.find((candidate) => matchesArtifact(candidate, expected))
			if (
				expected.kind !== 'updater' &&
				!actual?.fileKey &&
				actual?.downloadUrl === expected.downloadUrl
			)
				return actual
			if (!actual?.fileKey || (expected.kind === 'updater' && !isHostedUpdater(actual)))
				throw new Error(`${origin}: artifact is not hosted locally: ${expected.filename}`)
			return {
				...actual,
				downloadUrl: hostedFileUrl(expected.filename),
			}
		})
		await request(admin, { method: 'POST', body: { ...metadata, artifacts, enabled: true } })
	}
	const manifest = await request(`${pluginPath}/v1/update/manifest?channel=${release.channel}`, {
		publicRequest: true,
	})
	if (manifest.version !== release.version)
		throw new Error(`${origin}: public manifest version mismatch`)
	for (const artifact of updaters) {
		const expectedUrl = repairedUrls.get(artifact.filename) ?? hostedFileUrl(artifact.filename)
		for (const target of artifact.targetPlatforms) {
			const actual = manifest.platforms?.[target]
			if (actual?.signature !== artifact.signature || actual.url !== expectedUrl) {
				throw new Error(
					`${origin}: public updater signature or download URL mismatch for ${target}`,
				)
			}
		}
	}
	console.log(`[${new URL(origin).hostname}] Published and verified ${release.version}`)
}

export async function publishPlatforms(release, environment = process.env, fetcher = fetch) {
	const platforms = updatePlatforms
	const directory = await mkdtemp(join(tmpdir(), 'ymcl-release-upload-'))
	const downloads = new Map()
	const artifactFile = (artifact) => {
		if (!downloads.has(artifact.filename))
			downloads.set(artifact.filename, downloadArtifact(artifact, directory, fetcher))
		return downloads.get(artifact.filename)
	}
	try {
		const results = await Promise.allSettled(
			platforms.map((platform) =>
				publishPlatform(platform, environment[platform.secret], release, artifactFile, fetcher),
			),
		)
		const errors = results.flatMap((result, index) =>
			result.status === 'rejected'
				? [
						`${platforms[index].origin}: ${failureDetails(
							result.reason,
							updatePlatforms.map((platform) => environment[platform.secret]),
						)}`,
					]
				: [],
		)
		if (errors.length) throw new Error(errors.join('\n'))
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [catalogPath, releasePath, signaturesDirectory, tag] = process.argv.slice(2)
	if (!catalogPath || !releasePath || !signaturesDirectory || !tag) {
		throw new Error(
			'Usage: publish-ymcl-platforms.mjs <catalog.json> <release.json> <signatures-directory> <version-tag>',
		)
	}
	const release = await prepareRelease(
		JSON.parse(await readFile(catalogPath, 'utf8')),
		JSON.parse(await readFile(releasePath, 'utf8')),
		tag,
		signaturesDirectory,
	)
	await publishPlatforms(release)
}
