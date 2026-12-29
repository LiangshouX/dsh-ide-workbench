/**
 * Profile-scoped Managed LSP Toolchain Installer & Offline Importer (Phase 8).
 *
 * Installs missing language servers (`clangd`, `rust-analyzer`, `jdtls`, `gopls`)
 * into `<profileBase>/dsh-codeintel/toolchains/<serverKey>/current/` so they:
 *   1. survive `dsh-ide-codeintel` plugin upgrades (outside `node_modules`);
 *   2. require no global PATH modification or administrator privileges;
 *   3. automatically fall back across domestic mirrors (TUNA / USTC / goproxy.cn /
 *      configurable GitHub mirror prefix) and support air-gapped local file import;
 *   4. enforce strict host-side whitelisting (no arbitrary URLs or shell strings),
 *      size caps, atomic staging -> `current` swap, and instant cancellation.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { createReadStream } from 'node:fs'
import { discoverJdks, jdtlsLayoutOf } from './java-runtime.js'
import { profileBase } from './settings-store.js'
import { ApiError } from './wire.js'

/** Hard download size cap (300 MiB) to guard against runaway streams. */
export const MAX_TOOLCHAIN_DOWNLOAD_BYTES = 300 * 1024 * 1024

/** Per-mirror connect/header timeout before trying the next mirror (ms). */
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000

const LANGUAGE_TO_TOOLCHAIN_KEY = Object.freeze({
  c: 'cpp',
  cpp: 'cpp',
  rust: 'rust',
  java: 'java',
  go: 'go',
})

/**
 * Whitelisted managed language server catalog.
 */
export const MANAGED_TOOLCHAIN_SPECS = Object.freeze({
  cpp: Object.freeze({
    key: 'cpp',
    command: 'clangd',
    displayName: 'clangd (C/C++)',
    version: '19.1.2',
    approxSizeMB: 28,
    strategy: 'download',
  }),
  rust: Object.freeze({
    key: 'rust',
    command: 'rust-analyzer',
    displayName: 'rust-analyzer (Rust)',
    version: '2025-02-24',
    approxSizeMB: 25,
    strategy: 'rustup-or-download',
  }),
  java: Object.freeze({
    key: 'java',
    command: 'jdtls',
    displayName: 'Eclipse JDT.LS (Java)',
    version: '1.43.0',
    approxSizeMB: 55,
    strategy: 'download',
  }),
  go: Object.freeze({
    key: 'go',
    command: 'gopls',
    displayName: 'gopls (Go)',
    version: 'latest',
    approxSizeMB: 18,
    strategy: 'go-install',
  }),
})

/**
 * Canonical managed toolchain key for a language id, or `null` if not managed.
 * @param {unknown} languageId
 * @returns {'cpp'|'rust'|'java'|'go'|null}
 */
export function managedKeyOf(languageId) {
  if (typeof languageId !== 'string') return null
  const normalized = languageId.trim().toLowerCase()
  return Object.hasOwn(LANGUAGE_TO_TOOLCHAIN_KEY, normalized)
    ? LANGUAGE_TO_TOOLCHAIN_KEY[normalized]
    : null
}

/**
 * Root directory holding all managed language server installations.
 * @param {string} [customProfileDir]
 * @returns {string}
 */
export function toolchainsRootDir(customProfileDir) {
  const base = typeof customProfileDir === 'string' && customProfileDir.trim() !== ''
    ? customProfileDir.trim()
    : profileBase()
  return join(base, 'dsh-codeintel', 'toolchains')
}

function binaryFileName(baseName, platform = process.platform) {
  return platform === 'win32' ? `${baseName}.exe` : baseName
}

/**
 * Validate an optional GitHub download mirror prefix from settings.
 * Allows `https://...` and local loopback `http://127.0.0.1...` / `http://localhost...` (for intranet mirrors & tests).
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeMirrorPrefix(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return trimmed.replace(/\/+$/, '')
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return trimmed.replace(/\/+$/, '')
    }
  } catch {
    return ''
  }
  return ''
}

function githubUrls(officialUrl, mirrorPrefix = '') {
  const urls = []
  const cleanMirror = sanitizeMirrorPrefix(mirrorPrefix)
  if (cleanMirror !== '') {
    urls.push(`${cleanMirror}/${officialUrl}`)
  }
  urls.push(officialUrl)
  const fallbackMirror = `https://ghfast.top/${officialUrl}`
  if (!urls.includes(fallbackMirror)) {
    urls.push(fallbackMirror)
  }
  return urls
}

/**
 * Build the download plan (`{ urls, archiveKind, fileName }`) for a downloadable toolchain.
 * @param {'cpp'|'rust'|'java'} key
 * @param {{ platform?: string, arch?: string, mirrorPrefix?: string }} [options]
 */
export function resolveDownloadPlan(key, options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const mirrorPrefix = options.mirrorPrefix ?? ''

  if (key === 'cpp') {
    const ver = MANAGED_TOOLCHAIN_SPECS.cpp.version
    let osTag = null
    if (platform === 'win32') osTag = 'windows'
    else if (platform === 'darwin') osTag = 'mac'
    else if (platform === 'linux' && arch === 'x64') osTag = 'linux'
    if (osTag === null) {
      throw new ApiError('unsupported-platform', `No prebuilt clangd archive for ${platform}/${arch}`, 400)
    }
    const fileName = `clangd-${osTag}-${ver}.zip`
    const official = `https://github.com/clangd/clangd/releases/download/${ver}/${fileName}`
    return {
      version: ver,
      fileName,
      archiveKind: 'zip',
      urls: githubUrls(official, mirrorPrefix),
    }
  }

  if (key === 'rust') {
    let target = null
    let archiveKind = 'gz'
    let ext = '.gz'
    if (platform === 'win32' && arch === 'x64') {
      target = 'x86_64-pc-windows-msvc'
      archiveKind = 'zip'
      ext = '.zip'
    } else if (platform === 'win32' && arch === 'arm64') {
      target = 'aarch64-pc-windows-msvc'
      archiveKind = 'zip'
      ext = '.zip'
    } else if (platform === 'linux' && arch === 'x64') {
      target = 'x86_64-unknown-linux-gnu'
    } else if (platform === 'linux' && arch === 'arm64') {
      target = 'aarch64-unknown-linux-gnu'
    } else if (platform === 'darwin' && arch === 'arm64') {
      target = 'aarch64-apple-darwin'
    } else if (platform === 'darwin' && arch === 'x64') {
      target = 'x86_64-apple-darwin'
    }
    if (target === null) {
      throw new ApiError('unsupported-platform', `No prebuilt rust-analyzer binary for ${platform}/${arch}`, 400)
    }
    const fileName = `rust-analyzer-${target}${ext}`
    const official = `https://github.com/rust-lang/rust-analyzer/releases/latest/download/${fileName}`
    return {
      version: MANAGED_TOOLCHAIN_SPECS.rust.version,
      fileName,
      archiveKind,
      urls: githubUrls(official, mirrorPrefix),
    }
  }

  if (key === 'java') {
    const ver = MANAGED_TOOLCHAIN_SPECS.java.version
    const fileName = 'jdt-language-server-1.43.0-202412191447.tar.gz'
    return {
      version: ver,
      fileName,
      archiveKind: 'targz',
      urls: [
        `https://mirrors.tuna.tsinghua.edu.cn/eclipse/jdtls/milestones/${ver}/${fileName}`,
        `https://mirrors.ustc.edu.cn/eclipse/jdtls/milestones/${ver}/${fileName}`,
        `https://download.eclipse.org/jdtls/milestones/${ver}/${fileName}`,
      ],
    }
  }

  throw new ApiError('bad-request', `Language "${key}" does not use direct archive download`, 400)
}

/**
 * Probe an executable on PATH or common SDK locations (without shell).
 * @param {string} name bare binary name (`go`, `rustup`, etc.)
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, extraDirs?: string[] }} [options]
 * @returns {string | null}
 */
export function probeSystemExecutable(name, options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const sep = platform === 'win32' ? ';' : ':'
  const exts = platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
  const dirs = [
    ...(typeof env.PATH === 'string' ? env.PATH.split(sep) : []),
    ...(Array.isArray(options.extraDirs) ? options.extraDirs : []),
  ]
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch {
        /* ignore inaccessible directory */
      }
    }
  }
  return null
}

export function findGoExecutable(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const extraDirs = []
  if (typeof env.GOROOT === 'string' && env.GOROOT.trim() !== '') {
    extraDirs.push(join(env.GOROOT.trim(), 'bin'))
  }
  if (platform === 'win32') {
    extraDirs.push('C:\\Program Files\\Go\\bin', join(homedir(), 'sdk', 'go', 'bin'))
  } else {
    extraDirs.push('/usr/local/go/bin', '/opt/homebrew/bin', join(homedir(), 'go', 'bin'))
  }
  return probeSystemExecutable('go', { platform, env, extraDirs })
}

export function findRustupExecutable(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const cargoHome = typeof env.CARGO_HOME === 'string' && env.CARGO_HOME.trim() !== ''
    ? env.CARGO_HOME.trim()
    : join(homedir(), '.cargo')
  return probeSystemExecutable('rustup', {
    platform,
    env,
    extraDirs: [join(cargoHome, 'bin')],
  })
}

/**
 * Recursively search `rootDir` (up to `maxDepth`) for a file matching `targetName`.
 * @param {string} rootDir
 * @param {string} targetName
 * @param {number} [maxDepth]
 * @returns {string | null}
 */
function findFileRecursiveSync(rootDir, targetName, maxDepth = 4) {
  const wantedLower = targetName.toLowerCase()
  const walk = (dir, depth) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        const match = process.platform === 'win32'
          ? entry.name.toLowerCase() === wantedLower
          : entry.name === targetName
        if (match) return join(dir, entry.name)
      }
    }
    if (depth >= maxDepth) return null
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const hit = walk(join(dir, entry.name), depth + 1)
        if (hit !== null) return hit
      }
    }
    return null
  }
  return walk(rootDir, 0)
}

/**
 * Synchronously resolve an installed managed toolchain on disk, if present and intact.
 *
 * @param {string} languageId
 * @param {{ profileDir?: string, platform?: string }} [options]
 * @returns {{ key: string, version: string, source: 'managed', entryPath: string, rootDir: string } | null}
 */
export function resolveManagedToolchain(languageId, options = {}) {
  const key = managedKeyOf(languageId)
  if (key === null) return null
  const platform = options.platform ?? process.platform
  const root = toolchainsRootDir(options.profileDir)
  const serverDir = join(root, key)
  const currentDir = join(serverDir, 'current')
  if (!existsSync(currentDir)) return null

  let version = MANAGED_TOOLCHAIN_SPECS[key].version
  let manifest = null
  const manifestPath = join(serverDir, 'manifest.json')
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest?.version === 'string' && manifest.version !== '') {
        version = manifest.version
      }
    } catch {
      manifest = null
    }
  }

  if (key === 'java') {
    const layout = jdtlsLayoutOf(currentDir, { platform })
    if (layout === null) return null
    return {
      key,
      version,
      source: 'managed',
      entryPath: layout.launcherJar,
      rootDir: currentDir,
    }
  }

  if (typeof manifest?.entryRelPath === 'string' && manifest.entryRelPath !== '') {
    const candidate = join(currentDir, manifest.entryRelPath)
    if (existsSync(candidate)) {
      return { key, version, source: 'managed', entryPath: candidate, rootDir: currentDir }
    }
  }

  const binName = binaryFileName(MANAGED_TOOLCHAIN_SPECS[key].command, platform)
  const found = findFileRecursiveSync(currentDir, binName, 4)
  if (found === null) return null
  return { key, version, source: 'managed', entryPath: found, rootDir: currentDir }
}

/**
 * Compute UI-ready managed toolchain capability & status metadata for one language row in `lsp.servers`.
 *
 * @param {string} languageId
 * @param {{ lsp?: object, ideaPath?: string, profileDir?: string, platform?: string, env?: NodeJS.ProcessEnv, findGo?: Function }} [options]
 */
export function toolchainMetadataOf(languageId, options = {}) {
  const key = managedKeyOf(languageId)
  if (key === null) {
    return {
      installable: false,
      managed: false,
      managedVersion: null,
      strategy: null,
      approxSizeMB: null,
      prerequisiteOk: true,
      prerequisiteHint: null,
    }
  }
  const spec = MANAGED_TOOLCHAIN_SPECS[key]
  const installed = resolveManagedToolchain(key, {
    profileDir: options.profileDir,
    platform: options.platform,
  })
  let prerequisiteOk = true
  let prerequisiteHint = null

  if (key === 'go') {
    const goFinder = options.findGo ?? findGoExecutable
    const goBin = goFinder({ platform: options.platform, env: options.env })
    if (goBin === null) {
      prerequisiteOk = false
      prerequisiteHint = 'Requires Go SDK ("go") installed on this machine (https://go.dev/dl/).'
    }
  } else if (key === 'java') {
    const jdks = discoverJdks({
      lsp: options.lsp,
      ideaPath: options.ideaPath ?? '',
      platform: options.platform,
      env: options.env,
    })
    const best = jdks.selected ?? jdks.candidates?.[0] ?? null
    if (!best || (Number.isFinite(best.version) && best.version < 21)) {
      prerequisiteOk = false
      prerequisiteHint = 'JDT.LS can be downloaded now, and requires JDK 21+ (or IntelliJ IDEA JBR) to run.'
    }
  }

  return {
    installable: true,
    managed: installed !== null,
    managedVersion: installed?.version ?? null,
    strategy: spec.strategy,
    approxSizeMB: spec.approxSizeMB,
    prerequisiteOk,
    prerequisiteHint,
  }
}

function runExecFile(cmd, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(cmd, args, { windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        const detail = typeof stderr === 'string' && stderr.trim() !== '' ? stderr.trim() : error.message
        rejectPromise(new Error(detail))
        return
      }
      resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    if (options.signal) {
      const onAbort = () => {
        try { child.kill() } catch { /* ignore */ }
      }
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function classifyArchiveKind(filePath) {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'targz'
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.gz')) return 'gz'
  return 'raw'
}

/**
 * Extract an archive (`zip`, `targz`, `gz`) into `destDir` without a shell.
 */
async function extractArchive(archivePath, archiveKind, destDir, expectedBinaryBase, execRunner, signal, platform = process.platform) {
  await mkdir(destDir, { recursive: true })
  if (archiveKind === 'gz') {
    const outBin = join(destDir, binaryFileName(expectedBinaryBase, platform))
    await pipeline(
      createReadStream(archivePath),
      createGunzip(),
      createWriteStream(outBin),
      signal ? { signal } : undefined,
    )
    if (platform !== 'win32') {
      await chmod(outBin, 0o755)
    }
    return
  }

  if (archiveKind === 'targz') {
    await execRunner('tar', ['-xzf', archivePath, '-C', destDir], { signal })
    return
  }

  if (archiveKind === 'zip') {
    // Windows 10/11 (bsdtar) and macOS (bsdtar) extract .zip via `tar -xf`.
    // On Linux with GNU tar, fall back to `unzip` or `python3 -m zipfile`.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      await execRunner('tar', ['-xf', archivePath, '-C', destDir], { signal })
      return
    }
    try {
      await execRunner('unzip', ['-q', '-o', archivePath, '-d', destDir], { signal })
      return
    } catch {
      try {
        await execRunner('python3', ['-m', 'zipfile', '-e', archivePath, destDir], { signal })
        return
      } catch {
        await execRunner('tar', ['-xf', archivePath, '-C', destDir], { signal })
        return
      }
    }
  }

  throw new ApiError('bad-request', `Unsupported archive format: ${basename(archivePath)}`, 400)
}

/**
 * Normalize and verify an unpacked staging payload before swapping it into `current/`.
 */
async function verifyAndNormalizeStagedDir(key, unpackedDir, platform = process.platform) {
  if (key === 'java') {
    let layout = jdtlsLayoutOf(unpackedDir, { platform })
    if (layout === null) {
      // Check if the archive wrapped jdtls inside a single top-level subfolder.
      const entries = await readdir(unpackedDir, { withFileTypes: true })
      const dirs = entries.filter(e => e.isDirectory())
      if (dirs.length === 1) {
        const subDir = join(unpackedDir, dirs[0].name)
        const subLayout = jdtlsLayoutOf(subDir, { platform })
        if (subLayout !== null) {
          return { rootToInstall: subDir, entryRelPath: 'plugins' }
        }
      }
      throw new ApiError(
        'invalid-archive',
        'Archive does not contain a valid Eclipse JDT.LS layout (missing plugins/org.eclipse.equinox.launcher*.jar or platform config_* folder)',
        400,
      )
    }
    return { rootToInstall: unpackedDir, entryRelPath: 'plugins' }
  }

  const binName = binaryFileName(MANAGED_TOOLCHAIN_SPECS[key].command, platform)
  const found = findFileRecursiveSync(unpackedDir, binName, 4)
  if (found === null) {
    throw new ApiError(
      'invalid-archive',
      `Archive does not contain expected executable "${binName}"`,
      400,
    )
  }
  if (platform !== 'win32') {
    await chmod(found, 0o755)
  }
  const rel = found.slice(unpackedDir.length).replace(/^[\\/]+/, '')
  return { rootToInstall: unpackedDir, entryRelPath: rel }
}

/**
 * Stateful manager for asynchronous LSP toolchain downloads, cancellations,
 * local imports, and uninstallations.
 */
export class ToolchainInstaller {
  /**
   * @param {{
   *   profileDir?: string | (() => string),
   *   getSettings?: () => Promise<any>,
   *   onChanged?: (key: string) => Promise<void> | void,
   *   fetchImpl?: typeof fetch,
   *   execFileImpl?: Function,
   *   findGoImpl?: Function,
   *   findRustupImpl?: Function,
   *   platform?: string,
   *   arch?: string,
   *   connectTimeoutMs?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.#profileDirOpt = options.profileDir ?? null
    this.#getSettings = typeof options.getSettings === 'function' ? options.getSettings : async () => ({})
    this.#onChanged = typeof options.onChanged === 'function' ? options.onChanged : null
    this.#fetch = options.fetchImpl ?? globalThis.fetch
    this.#execFile = options.execFileImpl ?? runExecFile
    this.#findGo = options.findGoImpl ?? findGoExecutable
    this.#findRustup = options.findRustupImpl ?? findRustupExecutable
    this.#platform = options.platform ?? process.platform
    this.#arch = options.arch ?? process.arch
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    /** @type {Map<string, any>} */
    this.#jobs = new Map()
  }

  #profileDirOpt
  #getSettings
  #onChanged
  #fetch
  #execFile
  #findGo
  #findRustup
  #platform
  #arch
  #connectTimeoutMs
  #jobs

  #profileDir() {
    if (typeof this.#profileDirOpt === 'function') return this.#profileDirOpt()
    if (typeof this.#profileDirOpt === 'string' && this.#profileDirOpt !== '') return this.#profileDirOpt
    return profileBase()
  }

  /**
   * Return public status snapshots of all active/recent install jobs.
   */
  status() {
    const jobs = {}
    for (const [key, job] of this.#jobs.entries()) {
      jobs[key] = this.#publicJob(job)
    }
    return { jobs }
  }

  #publicJob(job) {
    return {
      jobId: job.jobId,
      languageId: job.key,
      command: job.command,
      status: job.status, // 'running' | 'completed' | 'failed' | 'cancelled'
      phase: job.phase,   // 'probing' | 'downloading' | 'extracting' | 'building' | 'verifying' | 'done'
      percent: job.percent,
      downloadedBytes: job.downloadedBytes,
      totalBytes: job.totalBytes,
      sourceUrl: job.sourceUrl,
      message: job.message,
      error: job.error,
      updatedAt: job.updatedAt,
    }
  }

  /**
   * Start (or join an already-running) asynchronous installation for `languageId`.
   * @param {{ languageId: string }} payload
   */
  async startInstall(payload) {
    const key = managedKeyOf(payload?.languageId)
    if (key === null) {
      throw new ApiError('bad-request', `Unsupported managed toolchain language: "${payload?.languageId ?? ''}"`, 400)
    }
    const existing = this.#jobs.get(key)
    if (existing && existing.status === 'running') {
      return { job: this.#publicJob(existing) }
    }

    // Immediate pre-flight check for `go` so missing Go SDK fails fast with a clear message.
    if (key === 'go') {
      const goBin = this.#findGo({ platform: this.#platform })
      if (goBin === null) {
        throw new ApiError(
          'prerequisite-missing',
          'Go SDK ("go") was not found on this machine. Please install Go from https://go.dev/dl/ first.',
          409,
        )
      }
    }

    const spec = MANAGED_TOOLCHAIN_SPECS[key]
    const controller = new AbortController()
    const job = {
      jobId: randomUUID(),
      key,
      command: spec.command,
      status: 'running',
      phase: 'probing',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      sourceUrl: '',
      message: `Preparing ${spec.displayName}…`,
      error: null,
      updatedAt: Date.now(),
      controller,
      promise: null,
    }
    this.#jobs.set(key, job)

    job.promise = this.#runInstallJob(job).catch(() => {})
    return { job: this.#publicJob(job) }
  }

  /**
   * Wait for the in-flight job of `languageId` (handy for tests and CLI callers).
   * @param {string} languageId
   */
  async waitForJob(languageId) {
    const key = managedKeyOf(languageId)
    const job = key ? this.#jobs.get(key) : null
    if (!job) return null
    if (job.promise) await job.promise
    return this.#publicJob(job)
  }

  /**
   * Cancel an in-flight installation job.
   * @param {{ languageId: string }} payload
   */
  cancelInstall(payload) {
    const key = managedKeyOf(payload?.languageId)
    if (key === null) throw new ApiError('bad-request', 'Unknown language server', 400)
    const job = this.#jobs.get(key)
    if (!job || job.status !== 'running') {
      return { cancelled: false, job: job ? this.#publicJob(job) : null }
    }
    job.status = 'cancelled'
    job.message = 'Installation cancelled'
    job.updatedAt = Date.now()
    job.controller.abort()
    return { cancelled: true, job: this.#publicJob(job) }
  }

  /**
   * Import a local archive (`.zip`, `.tar.gz`, `.tgz`, `.gz`) or pre-extracted
   * executable / `jdtls` directory from disk into the managed toolchain store.
   *
   * @param {{ languageId: string, sourcePath: string }} payload
   */
  async importLocal(payload) {
    const key = managedKeyOf(payload?.languageId)
    if (key === null) {
      throw new ApiError('bad-request', `Unsupported managed toolchain language: "${payload?.languageId ?? ''}"`, 400)
    }
    const rawSource = typeof payload?.sourcePath === 'string' ? payload.sourcePath.trim() : ''
    if (rawSource === '' || rawSource.includes('\0')) {
      throw new ApiError('bad-request', 'Please provide a valid local file or folder path', 400)
    }
    if (/^(?:\\\\|\/\/)/.test(rawSource)) {
      throw new ApiError('forbidden', 'Remote UNC network paths are not permitted for local toolchain import', 403)
    }

    const resolvedSource = resolve(rawSource)
    let sourceInfo
    try {
      sourceInfo = await stat(resolvedSource)
    } catch {
      throw new ApiError('not-found', `Local path does not exist: ${resolvedSource}`, 404)
    }

    const root = toolchainsRootDir(this.#profileDir())
    const stageBase = join(root, '.staging', `import-${key}-${randomUUID()}`)
    const unpackedDir = join(stageBase, 'unpacked')
    await mkdir(unpackedDir, { recursive: true })

    try {
      const spec = MANAGED_TOOLCHAIN_SPECS[key]
      if (sourceInfo.isDirectory()) {
        await cp(resolvedSource, unpackedDir, { recursive: true })
      } else {
        const archiveKind = classifyArchiveKind(resolvedSource)
        if (archiveKind === 'raw') {
          if (key === 'java') {
            throw new ApiError('bad-request', 'JDT.LS import requires a .tar.gz/.zip archive or an extracted jdtls directory', 400)
          }
          const destBin = join(unpackedDir, binaryFileName(spec.command, this.#platform))
          await copyFile(resolvedSource, destBin)
          if (this.#platform !== 'win32') await chmod(destBin, 0o755)
        } else {
          await extractArchive(resolvedSource, archiveKind, unpackedDir, spec.command, this.#execFile, undefined, this.#platform)
        }
      }

      const verified = await verifyAndNormalizeStagedDir(key, unpackedDir, this.#platform)
      const installed = await this.#commitStagingToCurrent(key, verified.rootToInstall, {
        version: 'local',
        origin: 'imported',
        entryRelPath: verified.entryRelPath,
      })

      this.#jobs.set(key, {
        jobId: randomUUID(),
        key,
        command: spec.command,
        status: 'completed',
        phase: 'done',
        percent: 100,
        downloadedBytes: 0,
        totalBytes: 0,
        sourceUrl: 'local',
        message: `Imported ${spec.displayName}`,
        error: null,
        updatedAt: Date.now(),
        controller: new AbortController(),
        promise: null,
      })

      await this.#onChanged?.(key)
      return { installed }
    } finally {
      await rm(stageBase, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Remove a managed toolchain installation to reclaim disk space.
   * @param {{ languageId: string }} payload
   */
  async uninstall(payload) {
    const key = managedKeyOf(payload?.languageId)
    if (key === null) {
      throw new ApiError('bad-request', `Unsupported managed toolchain language: "${payload?.languageId ?? ''}"`, 400)
    }
    const existing = this.#jobs.get(key)
    if (existing && existing.status === 'running') {
      existing.controller.abort()
    }
    this.#jobs.delete(key)
    const serverDir = join(toolchainsRootDir(this.#profileDir()), key)
    const hadInstall = existsSync(serverDir)
    await rm(serverDir, { recursive: true, force: true })
    await this.#onChanged?.(key)
    return { removed: hadInstall, languageId: key }
  }

  async #commitStagingToCurrent(key, sourceDir, meta) {
    const root = toolchainsRootDir(this.#profileDir())
    const serverDir = join(root, key)
    const currentDir = join(serverDir, 'current')
    const oldBackupDir = join(serverDir, `old-${randomUUID()}`)
    await mkdir(serverDir, { recursive: true })

    if (existsSync(currentDir)) {
      await rename(currentDir, oldBackupDir).catch(async () => {
        await rm(currentDir, { recursive: true, force: true })
      })
    }
    try {
      await rename(sourceDir, currentDir)
    } catch {
      // Cross-device fallback if staging and profile ever span mount points.
      await cp(sourceDir, currentDir, { recursive: true })
      await rm(sourceDir, { recursive: true, force: true }).catch(() => {})
    }
    await rm(oldBackupDir, { recursive: true, force: true }).catch(() => {})

    const manifest = {
      key,
      command: MANAGED_TOOLCHAIN_SPECS[key].command,
      version: meta.version,
      origin: meta.origin,
      entryRelPath: meta.entryRelPath,
      installedAt: Date.now(),
    }
    await writeFile(join(serverDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const resolved = resolveManagedToolchain(key, { profileDir: this.#profileDir(), platform: this.#platform })
    if (resolved === null) {
      throw new ApiError('install-failed', `Installed ${key} toolchain failed post-install verification`, 500)
    }
    return resolved
  }

  async #runInstallJob(job) {
    const { key, controller } = job
    const signal = controller.signal
    const spec = MANAGED_TOOLCHAIN_SPECS[key]
    const root = toolchainsRootDir(this.#profileDir())
    const stageBase = join(root, '.staging', `${key}-${job.jobId}`)
    const unpackedDir = join(stageBase, 'unpacked')

    const update = (patch) => {
      if (job.status === 'cancelled') return
      Object.assign(job, patch, { updatedAt: Date.now() })
    }

    try {
      await mkdir(unpackedDir, { recursive: true })

      // Strategy 1: `go install` for `gopls`
      if (key === 'go') {
        const goBin = this.#findGo({ platform: this.#platform })
        if (goBin === null) {
          throw new Error('Go SDK ("go") was not found. Install Go from https://go.dev/dl/ first.')
        }
        update({ phase: 'building', percent: 25, message: 'Installing gopls via Go toolchain (goproxy.cn)…' })
        const env = {
          ...process.env,
          GOBIN: unpackedDir,
          GOPROXY: process.env.GOPROXY || 'https://goproxy.cn,https://proxy.golang.org,direct',
        }
        await this.#execFile(goBin, ['install', 'golang.org/x/tools/gopls@latest'], { env, signal })
        if (signal.aborted) throw new Error('cancelled')
        update({ phase: 'verifying', percent: 90, message: 'Verifying gopls binary…' })
        const verified = await verifyAndNormalizeStagedDir('go', unpackedDir, this.#platform)
        await this.#commitStagingToCurrent('go', verified.rootToInstall, {
          version: 'go-install',
          origin: 'go-install',
          entryRelPath: verified.entryRelPath,
        })
        update({ status: 'completed', phase: 'done', percent: 100, message: 'gopls installed successfully' })
        await this.#onChanged?.(key)
        return
      }

      // Strategy 2: Prefer `rustup component add rust-analyzer` when `rustup` exists on the machine!
      if (key === 'rust') {
        const rustupBin = this.#findRustup({ platform: this.#platform })
        if (rustupBin !== null) {
          try {
            update({ phase: 'building', percent: 20, message: 'Installing rust-analyzer via rustup…' })
            await this.#execFile(rustupBin, ['component', 'add', 'rust-analyzer'], { signal })
            const whichRes = await this.#execFile(rustupBin, ['which', 'rust-analyzer'], { signal })
            const resolvedBin = whichRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
            if (resolvedBin !== '' && existsSync(resolvedBin)) {
              const destBin = join(unpackedDir, binaryFileName('rust-analyzer', this.#platform))
              await copyFile(resolvedBin, destBin)
              if (this.#platform !== 'win32') await chmod(destBin, 0o755)
              const verified = await verifyAndNormalizeStagedDir('rust', unpackedDir, this.#platform)
              await this.#commitStagingToCurrent('rust', verified.rootToInstall, {
                version: 'rustup',
                origin: 'rustup',
                entryRelPath: verified.entryRelPath,
              })
              update({ status: 'completed', phase: 'done', percent: 100, message: 'rust-analyzer installed via rustup' })
              await this.#onChanged?.(key)
              return
            }
          } catch (err) {
            if (signal.aborted) throw err
            // Fall through seamlessly to direct standalone binary download!
          }
        }
      }

      // Strategy 3: Multi-mirror resilient HTTPS archive download + unpack
      const settings = await this.#getSettings().catch(() => ({}))
      const mirrorPrefix = sanitizeMirrorPrefix(settings?.lsp?.downloadMirrorPrefix)
      const plan = resolveDownloadPlan(key, {
        platform: this.#platform,
        arch: this.#arch,
        mirrorPrefix,
      })

      const archiveFile = join(stageBase, plan.fileName)
      await this.#downloadFromMirrors(plan.urls, archiveFile, signal, update)
      if (signal.aborted) throw new Error('cancelled')

      update({ phase: 'extracting', percent: 88, message: `Extracting ${plan.fileName}…` })
      await extractArchive(archiveFile, plan.archiveKind, unpackedDir, spec.command, this.#execFile, signal, this.#platform)
      if (signal.aborted) throw new Error('cancelled')

      update({ phase: 'verifying', percent: 96, message: `Verifying ${spec.displayName}…` })
      const verified = await verifyAndNormalizeStagedDir(key, unpackedDir, this.#platform)
      await this.#commitStagingToCurrent(key, verified.rootToInstall, {
        version: plan.version,
        origin: 'downloaded',
        entryRelPath: verified.entryRelPath,
      })

      update({ status: 'completed', phase: 'done', percent: 100, message: `${spec.displayName} installed` })
      await this.#onChanged?.(key)
    } catch (error) {
      if (signal.aborted || job.status === 'cancelled') {
        job.status = 'cancelled'
        job.message = 'Installation cancelled'
        job.updatedAt = Date.now()
      } else {
        const msg = error instanceof Error ? error.message : String(error)
        job.status = 'failed'
        job.error = msg
        job.message = msg
        job.updatedAt = Date.now()
      }
    } finally {
      await rm(stageBase, { recursive: true, force: true }).catch(() => {})
    }
  }

  async #downloadFromMirrors(urls, destFile, jobSignal, update) {
    if (typeof this.#fetch !== 'function') {
      throw new Error('HTTP fetch runtime is unavailable')
    }
    const errors = []
    for (let i = 0; i < urls.length; i += 1) {
      if (jobSignal.aborted) throw new Error('cancelled')
      const url = urls[i]
      let hostLabel = url
      try { hostLabel = new URL(url).host } catch { /* ignore */ }
      update({
        phase: 'downloading',
        sourceUrl: url,
        percent: 2,
        downloadedBytes: 0,
        totalBytes: 0,
        message: `Connecting to ${hostLabel} (${i + 1}/${urls.length})…`,
      })

      const connectTimer = new AbortController()
      const timerId = setTimeout(() => connectTimer.abort(new Error(`Connection timed out (${hostLabel})`)), this.#connectTimeoutMs)
      const onParentAbort = () => connectTimer.abort(new Error('cancelled'))
      jobSignal.addEventListener('abort', onParentAbort, { once: true })

      try {
        const res = await this.#fetch(url, {
          redirect: 'follow',
          signal: connectTimer.signal,
        })
        clearTimeout(timerId)
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status} from ${hostLabel}`)
        }
        const contentLength = Number(res.headers?.get?.('content-length') ?? 0)
        if (Number.isFinite(contentLength) && contentLength > MAX_TOOLCHAIN_DOWNLOAD_BYTES) {
          throw new Error(`Archive exceeds ${Math.round(MAX_TOOLCHAIN_DOWNLOAD_BYTES / (1024 * 1024))} MB limit`)
        }
        const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0
        let downloaded = 0
        const out = createWriteStream(destFile)
        const reader = res.body.getReader()
        try {
          while (true) {
            if (jobSignal.aborted) {
              await reader.cancel().catch(() => {})
              throw new Error('cancelled')
            }
            const { done, value } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              downloaded += value.byteLength
              if (downloaded > MAX_TOOLCHAIN_DOWNLOAD_BYTES) {
                await reader.cancel().catch(() => {})
                throw new Error('Download exceeded safety size cap')
              }
              if (!out.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
                await new Promise(r => out.once('drain', r))
              }
              const pct = total > 0
                ? Math.min(85, Math.max(3, Math.round((downloaded / total) * 85)))
                : Math.min(80, 5 + Math.round((downloaded / (30 * 1024 * 1024)) * 75))
              update({
                phase: 'downloading',
                percent: pct,
                downloadedBytes: downloaded,
                totalBytes: total,
                message: `Downloading from ${hostLabel}…`,
              })
            }
          }
        } finally {
          await new Promise(r => out.end(r))
        }
        if (downloaded === 0) {
          throw new Error(`Empty response body from ${hostLabel}`)
        }
        return
      } catch (err) {
        clearTimeout(timerId)
        await rm(destFile, { force: true }).catch(() => {})
        if (jobSignal.aborted) throw new Error('cancelled')
        errors.push(`${hostLabel}: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        jobSignal.removeEventListener('abort', onParentAbort)
      }
    }
    throw new Error(`All download mirrors failed (${errors.join(' | ')})`)
  }
}
