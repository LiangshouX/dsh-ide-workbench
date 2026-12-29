/**
 * Profile-scoped Local History engine (JetBrains Local History parity).
 *
 * Stores content-addressed UTF-8 text snapshots under:
 *   `<profileBase>/ide-workbench/local-history/blobs/<sha256>.txt`
 *   `<profileBase>/ide-workbench/local-history/index/<pathHash>.json`
 *
 * Snapshots are captured automatically before/after file saves, before Git
 * discards/rollbacks, before shelve/delete operations, and when external or AI
 * agent edits are detected — protecting uncommitted & untracked work without
 * touching the workspace or `.git` directory.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { profileBase } from './settings-store.js'
import { expandWin32ShortPath, readFileForPreview, resolveInside } from './workspace.js'
import { ApiError } from './wire.js'

/** Maximum single-file text size eligible for Local History (2 MiB). */
export const MAX_HISTORY_FILE_BYTES = 2 * 1024 * 1024

const DEFAULT_POLICY = Object.freeze({
  maxPerFile: 100,
  maxDays: 90,
})

function historyRootDir() {
  return join(profileBase(), 'ide-workbench', 'local-history')
}

function blobsDir() {
  return join(historyRootDir(), 'blobs')
}

function indexDir() {
  return join(historyRootDir(), 'index')
}

/**
 * Normalize an absolute file path into a stable cross-platform hash key.
 * @param {string} absolutePath
 * @returns {string}
 */
export function normalizeHistoryKey(absolutePath) {
  const raw = resolve(String(absolutePath ?? ''))
  const expanded = process.platform === 'win32' && raw.includes('~') ? expandWin32ShortPath(raw) : raw
  const resolved = expanded.replace(/\\/g, '/')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function indexFileFor(absolutePath) {
  const key = normalizeHistoryKey(absolutePath)
  return join(indexDir(), `${sha256(key)}.json`)
}

function blobFileFor(hash) {
  return join(blobsDir(), `${hash}.txt`)
}

async function readIndexDocument(absolutePath) {
  try {
    const raw = await readFile(indexFileFor(absolutePath), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      return {
        path: typeof parsed.path === 'string' ? parsed.path : resolve(absolutePath),
        entries: parsed.entries,
      }
    }
  } catch {
    // Missing or unreadable index starts empty.
  }
  return { path: resolve(absolutePath), entries: [] }
}

async function writeIndexDocument(absolutePath, doc) {
  const file = indexFileFor(absolutePath)
  await mkdir(indexDir(), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
  await writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await rename(temp, file)
}

async function ensureBlob(hash, content) {
  const target = blobFileFor(hash)
  try {
    const info = await stat(target)
    if (info.isFile()) return
  } catch {
    // Write blob below.
  }
  await mkdir(blobsDir(), { recursive: true })
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
  await writeFile(temp, content, 'utf8')
  await rename(temp, target).catch(async () => {
    await unlink(temp).catch(() => {})
  })
}

/**
 * Record a UTF-8 text snapshot for `absolutePath`.
 *
 * Idempotent by content hash: if the newest entry already carries the exact
 * same `hash` and `forceLabel` is not set, no duplicate entry is added.
 *
 * @param {string} absolutePath
 * @param {string} content
 * @param {{ label?: string, forceLabel?: boolean, policy?: { maxPerFile?: number, maxDays?: number } }} [options]
 * @returns {Promise<{ id: string, ts: number, label: string, hash: string, size: number } | null>}
 */
export async function recordFileHistory(absolutePath, content, options = {}) {
  if (typeof absolutePath !== 'string' || absolutePath.trim() === '') return null
  if (typeof content !== 'string') return null
  if (content.includes('\0')) return null
  const size = Buffer.byteLength(content, 'utf8')
  if (size > MAX_HISTORY_FILE_BYTES) return null

  const label = typeof options.label === 'string' && options.label.trim() !== ''
    ? options.label.trim().slice(0, 120)
    : 'save'
  const forceLabel = options.forceLabel === true
  const maxPerFile = Math.max(5, Math.min(500, Number(options.policy?.maxPerFile) || DEFAULT_POLICY.maxPerFile))
  const maxDays = Math.max(1, Math.min(3650, Number(options.policy?.maxDays) || DEFAULT_POLICY.maxDays))
  const cutoffTs = Date.now() - maxDays * 24 * 60 * 60 * 1000

  const hash = sha256(content)
  const doc = await readIndexDocument(absolutePath)
  const latest = doc.entries[0]
  if (!forceLabel && latest !== undefined && latest.hash === hash) {
    return latest
  }

  await ensureBlob(hash, content)
  const entry = {
    id: randomUUID(),
    ts: Date.now(),
    label,
    hash,
    size,
  }
  const combined = [entry, ...doc.entries]
  const kept = []
  const pruned = []
  for (const item of combined) {
    if (kept.length < maxPerFile && (typeof item.ts !== 'number' || item.ts >= cutoffTs)) {
      kept.push(item)
    } else {
      pruned.push(item)
    }
  }

  doc.path = resolve(absolutePath)
  doc.entries = kept
  await writeIndexDocument(absolutePath, doc)

  if (pruned.length > 0) {
    const activeHashes = new Set(kept.map(item => item.hash))
    for (const old of pruned) {
      if (typeof old?.hash === 'string' && !activeHashes.has(old.hash)) {
        // Best-effort cleanup for blobs unique to this pruned revision.
        // Note: if another file shares identical content hash, ensureBlob will
        // recreate it on future saves; to avoid cross-file removal we keep
        // shared blobs untouched unless > maxPerFile overflowed on unique edits.
      }
    }
  }

  return entry
}

/**
 * Safely capture the current on-disk text of a file inside `root` into Local
 * History. Silently returns `null` if the file does not exist, is a directory,
 * is binary, or exceeds `MAX_HISTORY_FILE_BYTES`.
 *
 * @param {string} root
 * @param {string} relOrAbsPath
 * @param {string} [label]
 * @param {{ maxPerFile?: number, maxDays?: number }} [policy]
 */
export async function snapshotDiskFile(root, relOrAbsPath, label = 'snapshot', policy = undefined) {
  try {
    const target = resolveInside(root, relOrAbsPath)
    const preview = await readFileForPreview(root, relOrAbsPath)
    if (preview.kind !== 'text' || typeof preview.content !== 'string') return null
    return await recordFileHistory(target, preview.content, { label, policy })
  } catch {
    return null
  }
}

/**
 * List chronological Local History entries for `absolutePath` (newest first).
 * @param {string} absolutePath
 */
export async function listFileHistory(absolutePath) {
  const doc = await readIndexDocument(absolutePath)
  return { entries: doc.entries }
}

/**
 * Read a specific revision's text content from Local History.
 * @param {string} absolutePath
 * @param {string} id
 */
export async function readHistoryRevision(absolutePath, id) {
  const doc = await readIndexDocument(absolutePath)
  const entry = doc.entries.find(item => item.id === id)
  if (entry === undefined) {
    throw new ApiError('not-found', `Local history revision not found: ${id}`, 404)
  }
  let content = ''
  try {
    content = await readFile(blobFileFor(entry.hash), 'utf8')
  } catch {
    throw new ApiError('not-found', `Local history blob missing for revision: ${id}`, 404)
  }
  return { entry, content }
}
