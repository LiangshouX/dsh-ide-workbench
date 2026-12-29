/**
 * Workspace filesystem + shell discovery helpers.
 *
 * Every path crossing the wire is either the workspace root or a path with a
 * lexically verified containment check, so a crafted `path` cannot walk out of
 * the project the user opened.
 */
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { ApiError } from './wire.js'

/** Image extensions served inline as data URLs. */
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
}

/** File read cap for the editor/preview (bytes). */
const MAX_TEXT_BYTES = 2 << 20
/** Image inline cap (bytes). */
const MAX_IMAGE_BYTES = 8 << 20
/**
 * PDF inline cap (bytes).
 *
 * The bytes travel as bytes (the binary route of the plugin), but the viewer
 * holds one copy per open tab, and a document of this size already fills the
 * heap of the renderer: a bigger one is handed to the OS/sidebar preview
 * instead of being pushed through the wire.
 */
export const MAX_PDF_BYTES = 32 << 20
/** Per-directory listing cap. */
const MAX_ENTRIES = 5000

/** Canonicalize and verify one workspace root. */
export async function canonicalRoot(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new ApiError('bad-request', 'missing workspace root')
  if (!isAbsolute(input)) throw new ApiError('bad-request', 'workspace root must be absolute')
  let real
  try {
    real = await realpath(input)
  } catch {
    throw new ApiError('not-found', `workspace root does not exist: ${input}`, 404)
  }
  const info = await stat(real)
  if (!info.isDirectory()) throw new ApiError('bad-request', `workspace root is not a directory: ${input}`)
  return real
}

/**
 * Expand Windows 8.3 short-name path segments (e.g. `RUNNER~1` -> `runneradmin`
 * on GitHub Actions `windows-latest` temp directories) without following
 * symbolic links or NTFS junctions.
 *
 * Fast path: zero syscalls on non-Windows or when the path contains no `~`.
 * @param {string} input
 * @returns {string}
 */
export function expandWin32ShortPath(input) {
  if (process.platform !== 'win32' || typeof input !== 'string' || !input.includes('~')) {
    return input
  }
  const resolved = resolve(input)
  if (!resolved.includes('~')) return resolved
  const { root } = parse(resolved)
  if (!root) return resolved
  const parts = resolved.slice(root.length).split(sep).filter(Boolean)
  let acc = root
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]
    const next = join(acc, seg)
    if (!seg.includes('~')) {
      acc = next
      continue
    }
    try {
      const info = lstatSync(next)
      if (!info.isSymbolicLink()) {
        const real = realpathSync.native(next)
        if (windowsKey(dirname(real)) === windowsKey(acc)) {
          acc = join(acc, basename(real))
          continue
        }
      }
    } catch {
      return join(next, ...parts.slice(i + 1))
    }
    acc = next
  }
  return acc
}

/** Resolve one in-workspace path; absolute inputs must stay inside the root. */
export function resolveInside(root, input) {
  if (typeof input !== 'string' || input === '') throw new ApiError('bad-request', 'missing path')
  const base = process.platform === 'win32' && root.includes('~')
    ? expandWin32ShortPath(resolve(root))
    : resolve(root)
  const absolute = isAbsolute(input)
    ? (process.platform === 'win32' && input.includes('~') ? expandWin32ShortPath(resolve(input)) : resolve(input))
    : resolve(base, input)
  const rel = relative(base, absolute)
  if (rel === '') return absolute
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ApiError('forbidden', 'path is outside the workspace', 403)
  }
  return absolute
}

/** POSIX-style workspace-relative path (stable across platforms). */
export function toRelative(root, absolute) {
  const base = process.platform === 'win32' && root.includes('~') ? expandWin32ShortPath(resolve(root)) : root
  const target = process.platform === 'win32' && absolute.includes('~') ? expandWin32ShortPath(resolve(absolute)) : absolute
  return relative(base, target).split(sep).join('/')
}

/** Upper bound on the subdirectory list shown by the project picker. */
const MAX_PROJECTS = 400

/**
 * Compare two absolute paths for identity.
 *
 * Windows paths are case-insensitive, accept both separators, and may mix
 * DOS 8.3 short names (`RUNNER~1`) with canonical long names (`runneradmin`).
 *
 * Everywhere else the comparison stays exact.
 * @param {string} left
 * @param {string} right
 */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  if (process.platform === 'win32') {
    if (windowsKey(left) === windowsKey(right)) return true
    if (left.includes('~') || right.includes('~')) {
      return windowsKey(expandWin32ShortPath(left)) === windowsKey(expandWin32ShortPath(right))
    }
    return false
  }
  return left === right
}

/**
 * Whether `child` is `parent` itself or lexically inside `parent`
 * (case-insensitive, separator-normalized, and 8.3 short-path aware on Windows).
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isInsidePath(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string' || parent === '' || child === '') return false
  let p = resolve(parent)
  let c = resolve(child)
  if (process.platform === 'win32' && (p.includes('~') || c.includes('~'))) {
    p = expandWin32ShortPath(p)
    c = expandWin32ShortPath(c)
  }
  if (samePath(p, c)) return true
  const rel = relative(p, c)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Compare two `fs.Stats` records for kernel-level file identity (dev + ino).
 * Handles case differences and Windows 8.3 short paths reliably.
 * @param {import('node:fs').Stats|null|undefined} left
 * @param {import('node:fs').Stats|null|undefined} right
 * @returns {boolean}
 */
export function sameDiskIdentity(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return false
  return Number(left.ino) > 0 && Number(right.ino) > 0 && left.dev === right.dev && left.ino === right.ino
}

/**
 * Resolve one in-workspace path and verify that neither intermediate directory
 * symlinks / NTFS junctions nor (when `followLeaf` is true) a leaf symlink
 * escape the canonical workspace root.
 *
 * @param {string} root canonical workspace root
 * @param {string} input candidate path
 * @param {{ followLeaf?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function resolveRealInside(root, input, options = {}) {
  const absolute = resolveInside(root, input)
  let realRoot
  try {
    realRoot = await realpath(root)
  } catch {
    realRoot = resolve(root)
  }
  const followLeaf = options.followLeaf === true
  let probe = followLeaf ? absolute : dirname(absolute)
  // Walk upward to the deepest existing ancestor on disk so newly created
  // multi-segment paths (`link_to_outside/a/b/file.txt`) still check `link_to_outside`.
  while (true) {
    try {
      await lstat(probe)
      break
    } catch {
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }
  let realProbe
  try {
    realProbe = await realpath(probe)
  } catch {
    // Broken leaf symlink when `followLeaf === true`: still verify its parent directory.
    if (followLeaf && probe === absolute) {
      let parentProbe = dirname(absolute)
      while (true) {
        try {
          await lstat(parentProbe)
          break
        } catch {
          const next = dirname(parentProbe)
          if (next === parentProbe) break
          parentProbe = next
        }
      }
      realProbe = await realpath(parentProbe).catch(() => resolve(parentProbe))
    } else {
      realProbe = resolve(probe)
    }
  }
  if (!isInsidePath(realRoot, realProbe)) {
    throw new ApiError('forbidden', 'path escapes the workspace through a symbolic link', 403)
  }
  return absolute
}

/**
 * The comparison key of one Windows path.
 * @param {string} value
 * @returns {string}
 */
function windowsKey(value) {
  return value.replace(/\\/g, '/').toLowerCase()
}

/**
 * The folders that can serve as an IDE project root: the workspace root plus
 * its first-level directories. Hidden folders and `node_modules` are skipped;
 * `isRepo` marks a folder that owns a `.git` entry (file or directory).
 *
 * The core knows nothing about the state of an index - that belongs to the
 * plugin that keeps it, and the core must not even carry a badge for it.
 * @param {string} root workspace root (absolute)
 */
export async function listProjectCandidates(root) {
  const absolute = await canonicalRoot(root)
  const projects = [{
    path: absolute,
    name: basename(absolute) || absolute,
    isRepo: existsSync(join(absolute, '.git')),
    isRoot: true,
  }]
  let entries
  try {
    entries = await readdir(absolute, { withFileTypes: true })
  } catch {
    return { workspace: absolute, projects }
  }
  const children = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const child = join(absolute, entry.name)
    children.push({
      path: child,
      name: entry.name,
      isRepo: existsSync(join(child, '.git')),
      isRoot: false,
    })
  }
  children.sort((left, right) => collator.compare(left.name, right.name))
  return { workspace: absolute, projects: [...projects, ...children.slice(0, MAX_PROJECTS)] }
}

/** Human ordering: directories first, then numeric-aware name order. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** How many stat calls may run at the same time. */
const STAT_CONCURRENCY = 16

/**
 * Map over items with a bounded number of concurrent calls.
 *
 * The tree only needs the extra `stat` of the few symlinked entries, so they
 * are resolved in parallel — but never all at once, so a directory full of
 * links cannot flood the file descriptor table.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} mapper
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const workers = []
  for (let worker = 0; worker < size; worker += 1) {
    workers.push((async () => {
      while (cursor < items.length) {
        const index = cursor
        cursor += 1
        results[index] = await mapper(items[index], index)
      }
    })())
  }
  await Promise.all(workers)
  return results
}

/** The filesystem calls `listDirectory` makes; the tests replace them. */
const listingFs = { readdir, stat }

/**
 * List one directory level.
 *
 * The listing comes from one `readdir(withFileTypes)` call: the tree does not
 * read the size or the mtime of an entry, so no per-entry `lstat` is needed
 * (a 5k-file directory used to cost 5k serial stats). Only a symlink needs
 * one extra `stat`, to learn whether it points at a directory.
 * @param {string} root canonical workspace root
 * @param {string} path absolute path inside the workspace
 * @param {{ showHidden?: boolean, fs?: { readdir: Function, stat: Function } }} [options]
 */
export async function listDirectory(root, path, options = {}) {
  const showHidden = options.showHidden !== false
  const fs = options.fs ?? listingFs
  const dir = options.fs === undefined
    ? await resolveRealInside(root, path, { followLeaf: true })
    : resolveInside(root, path)
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    throw new ApiError('fs-error', `cannot read directory: ${error instanceof Error ? error.message : String(error)}`, 404)
  }
  const output = []
  let truncated = false
  for (const entry of entries) {
    const name = entry.name
    if (name === '.git' || name === '.DS_Store') continue
    const hidden = name.startsWith('.')
    if (hidden && !showHidden) continue
    const absolute = join(dir, name)
    const isSymlink = entry.isSymbolicLink()
    output.push({
      name,
      path: absolute,
      rel: toRelative(root, absolute),
      isDir: entry.isDirectory(),
      isSymlink,
      hidden,
      ext: '',
    })
    if (output.length >= MAX_ENTRIES) {
      truncated = true
      break
    }
  }
  const links = output.filter(entry => entry.isSymlink)
  if (links.length > 0) {
    const resolved = await mapLimit(links, STAT_CONCURRENCY, async (entry) => {
      try {
        const target = await fs.stat(entry.path)
        return target.isDirectory()
      } catch {
        // broken link: keep it visible as a file row
        return false
      }
    })
    links.forEach((entry, index) => { entry.isDir = resolved[index] })
  }
  for (const entry of output) {
    entry.ext = entry.isDir ? '' : extname(entry.name).toLowerCase()
  }
  output.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return collator.compare(a.name, b.name)
  })
  return { path: dir, rel: toRelative(root, dir), entries: output, truncated }
}

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true })
let gb18030Decoder = null
try {
  gb18030Decoder = new TextDecoder('gb18030', { fatal: false })
} catch {
  gb18030Decoder = null
}

/**
 * Trim trailing bytes of an incomplete multi-byte UTF-8 character at the end
 * of a byte-truncated preview slice so valid UTF-8 is not rejected as corrupt.
 * @param {Buffer} buffer
 * @returns {Buffer}
 */
function trimIncompleteUtf8Tail(buffer) {
  if (buffer.length === 0) return buffer
  let index = buffer.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && (buffer[index] & 0xC0) === 0x80) {
    continuations += 1
    index -= 1
  }
  if (index < 0) return buffer
  const lead = buffer[index]
  if (lead < 0x80) return buffer
  const expected = (lead & 0xE0) === 0xC0 ? 2
    : (lead & 0xF0) === 0xE0 ? 3
      : (lead & 0xF8) === 0xF0 ? 4
        : 0
  if (expected > 0 && continuations + 1 < expected) {
    return buffer.subarray(0, index)
  }
  return buffer
}

/**
 * Decode a text buffer losslessly when BOM or valid UTF-8 is present.
 * Non-UTF-8 legacy encodings (e.g. GBK / GB18030 / Windows-1252) are decoded
 * via GB18030/Latin-1 for readable preview and marked `encodingUnsupported` so
 * saving cannot silently overwrite the file with U+FFFD replacement bytes.
 */
function decodeText(buffer, options = {}) {
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    return { encoding: 'utf-8-bom', content: buffer.subarray(3).toString('utf8'), lossless: true }
  }
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return { encoding: 'utf-16le', content: buffer.subarray(2).toString('utf16le'), lossless: true }
  }
  if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
    const swapped = Buffer.from(buffer.subarray(2))
    swapped.swap16()
    return { encoding: 'utf-16be', content: swapped.toString('utf16le'), lossless: true }
  }
  const target = options.truncated === true ? trimIncompleteUtf8Tail(buffer) : buffer
  try {
    return { encoding: 'utf-8', content: strictUtf8Decoder.decode(target), lossless: true }
  } catch {
    const fallbackText = gb18030Decoder !== null
      ? gb18030Decoder.decode(target)
      : target.toString('latin1')
    const encoding = gb18030Decoder !== null ? 'gb18030' : 'latin1'
    return { encoding, content: fallbackText, lossless: false }
  }
}

/** Heuristic binary detection (NUL in the first 8 KiB, allowing UTF-16 BOM text). */
function looksBinary(buffer) {
  if (
    buffer.length >= 2
    && ((buffer[0] === 0xFF && buffer[1] === 0xFE) || (buffer[0] === 0xFE && buffer[1] === 0xFF))
  ) {
    // Reject UTF-32LE BOM (FF FE 00 00) while allowing UTF-16LE / UTF-16BE text.
    if (buffer.length >= 4 && buffer[0] === 0xFF && buffer[1] === 0xFE && buffer[2] === 0x00 && buffer[3] === 0x00) {
      return true
    }
    return false
  }
  const probe = buffer.subarray(0, 8192)
  for (let index = 0; index < probe.length; index += 1) {
    if (probe[index] === 0) return true
  }
  return false
}

/**
 * Read one file for the editor / preview.
 * @param {string} root canonical workspace root
 * @param {string} path absolute path inside the workspace
 */
export async function readFileForPreview(root, path) {
  const absolute = await resolveRealInside(root, path, { followLeaf: true })
  let info
  try {
    info = await stat(absolute)
  } catch {
    throw new ApiError('not-found', `file not found: ${toRelative(root, absolute)}`, 404)
  }
  if (info.isDirectory()) throw new ApiError('bad-request', 'path is a directory')
  const ext = extname(absolute).toLowerCase()
  const relativePath = toRelative(root, absolute)
  if (ext === '.pdf') {
    // PDFs are binary by definition (the heuristic below would report one),
    // but the browser viewer can render them. The bytes do NOT travel
    // through the JSON API: base64 inflates them by a third and the answer
    // of the read ends up in the store of the renderer (PRD-v8 PDF-01). The
    // route `/ide-workbench/raw` serves them as bytes; the read answers the
    // metadata of the document.
    if (info.size > MAX_PDF_BYTES) {
      return { kind: 'too-large', size: info.size, mtimeMs: info.mtimeMs, path: relativePath }
    }
    return {
      kind: 'pdf',
      mime: 'application/pdf',
      size: info.size,
      mtimeMs: info.mtimeMs,
      path: relativePath,
    }
  }
  const mime = IMAGE_TYPES[ext]
  if (mime !== undefined && ext !== '.svg') {
    if (info.size > MAX_IMAGE_BYTES) {
      return { kind: 'binary', size: info.size, mtimeMs: info.mtimeMs, path: relativePath }
    }
    const bytes = await readFile(absolute)
    return {
      kind: 'image',
      mime,
      size: info.size,
      mtimeMs: info.mtimeMs,
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
      path: relativePath,
    }
  }
  if (ext === '.svg') {
    // Dual-mode SVG: provide both decoded XML text (for CodeMirror source editing
    // & search) and dataUrl (for zoom/pan graphic preview).
    if (info.size > MAX_TEXT_BYTES) {
      if (info.size <= MAX_IMAGE_BYTES) {
        const bytes = await readFile(absolute)
        return {
          kind: 'image',
          mime: 'image/svg+xml',
          size: info.size,
          mtimeMs: info.mtimeMs,
          dataUrl: `data:image/svg+xml;base64,${bytes.toString('base64')}`,
          path: relativePath,
        }
      }
      return { kind: 'too-large', size: info.size, mtimeMs: info.mtimeMs, path: relativePath }
    }
    const bytes = await readFile(absolute)
    if (looksBinary(bytes)) {
      return { kind: 'binary', size: info.size, mtimeMs: info.mtimeMs, path: relativePath }
    }
    const decoded = decodeText(bytes)
    return {
      kind: 'text',
      svg: true,
      mime: 'image/svg+xml',
      dataUrl: `data:image/svg+xml;base64,${bytes.toString('base64')}`,
      content: decoded.content,
      encoding: decoded.encoding,
      readOnly: decoded.lossless === false ? true : undefined,
      size: info.size,
      mtimeMs: info.mtimeMs,
      truncated: false,
      path: relativePath,
    }
  }
  if (info.size > MAX_TEXT_BYTES) {
    // Read only the front slice: a huge file must never be loaded whole just
    // to show a read-only preview.
    const handle = await open(absolute, 'r')
    let slice
    try {
      const buffer = Buffer.alloc(MAX_TEXT_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, MAX_TEXT_BYTES, 0)
      slice = buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
    if (looksBinary(slice)) {
      return { kind: 'binary', size: info.size, mtimeMs: info.mtimeMs, path: relativePath }
    }
    const decoded = decodeText(slice, { truncated: true })
    return {
      kind: 'text',
      content: decoded.content,
      encoding: decoded.encoding,
      readOnly: decoded.lossless === false ? true : undefined,
      size: info.size,
      mtimeMs: info.mtimeMs,
      truncated: true,
      path: relativePath,
    }
  }
  const buffer = await readFile(absolute)
  if (looksBinary(buffer)) {
    return { kind: 'binary', size: info.size, mtimeMs: info.mtimeMs, path: relativePath }
  }
  const decoded = decodeText(buffer)
  return {
    kind: 'text',
    content: decoded.content,
    encoding: decoded.encoding,
    readOnly: decoded.lossless === false ? true : undefined,
    size: info.size,
    mtimeMs: info.mtimeMs,
    truncated: false,
    path: relativePath,
  }
}

/** File write cap for the editor (bytes). */
const MAX_WRITE_BYTES = 8 << 20

/** Encode editor text back into the encoding it was read with. */
export function encodeText(content, encoding) {
  const text = String(content ?? '')
  switch (encoding) {
    case 'utf-8-bom':
      return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')])
    case 'utf-16le':
      return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')])
    case 'utf-16be': {
      const le = Buffer.from(text, 'utf16le')
      le.swap16()
      return Buffer.concat([Buffer.from([0xFE, 0xFF]), le])
    }
    default:
      return Buffer.from(text, 'utf8')
  }
}

/**
 * Save one editor buffer atomically in place.
 *
 * The path must already exist inside the workspace and must not be a symlink:
 * the editor never creates files, so a missing target is an error rather than
 * an implicit directory escape through a link.
 * @param {string} root canonical workspace root
 * @param {string} path absolute path inside the workspace
 * @param {string} content new text
 * @param {string} [encoding] encoding reported by the read
 * @param {{ expectedMtimeMs?: number }} [options] optimistic-concurrency guard
 */
const WRITABLE_ENCODINGS = new Set(['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be'])

export async function writeFileText(root, path, content, encoding = 'utf-8', options = {}) {
  if (!WRITABLE_ENCODINGS.has(encoding)) {
    throw new ApiError(
      'unsupported-encoding',
      `refusing to overwrite "${encoding}" file without lossless encoding support (convert to UTF-8 first)`,
      409,
    )
  }
  if (options.allowCreate === true) {
    const lexicalTarget = resolveInside(root, path)
    await mkdir(dirname(lexicalTarget), { recursive: true })
  }
  const absolute = await resolveRealInside(root, path, { followLeaf: false })
  let info = null
  try {
    info = await lstat(absolute)
  } catch (err) {
    if (!(options.allowCreate === true && err?.code === 'ENOENT')) {
      throw new ApiError('not-found', `file not found: ${toRelative(root, absolute)}`, 404)
    }
  }
  if (info !== null) {
    if (info.isSymbolicLink()) throw new ApiError('forbidden', 'refusing to write through a symlink', 403)
    if (info.isDirectory()) throw new ApiError('bad-request', 'path is a directory')
    if (Number.isFinite(options.expectedMtimeMs) && Math.abs(info.mtimeMs - options.expectedMtimeMs) > 0.5) {
      // The file changed after the editor read it. Refuse the write instead of
      // silently clobbering the other program's edit.
      throw new ApiError('stale-file', `file changed on disk since it was opened (mtime ${info.mtimeMs})`, 409)
    }
  }
  const buffer = encodeText(content, encoding)
  if (buffer.length > MAX_WRITE_BYTES) {
    throw new ApiError('too-large', `file exceeds the ${MAX_WRITE_BYTES} byte write limit`, 413)
  }
  const temp = `${absolute}.dsh-iwb-${process.pid}-${Date.now()}.tmp`
  try {
    await writeFile(temp, buffer, info !== null ? { mode: info.mode } : undefined)
    await rename(temp, absolute)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw new ApiError('fs-error', `cannot save file: ${error instanceof Error ? error.message : String(error)}`, 500)
  }
  const after = await stat(absolute)
  return { size: after.size, mtimeMs: after.mtimeMs, encoding, path: toRelative(root, absolute) }
}

/** Reveal a path in the OS file manager (detached, no output). */
export function revealInExplorer(absolute) {
  const platform = process.platform
  let command
  let args
  if (platform === 'win32') {
    command = 'explorer.exe'
    args = [`/select,${absolute}`]
  } else if (platform === 'darwin') {
    command = 'open'
    args = ['-R', absolute]
  } else {
    command = 'xdg-open'
    args = [dirname(absolute)]
  }
  try {
    // `windowsHide` must stay off on Windows: with CREATE_NO_WINDOW,
    // explorer.exe accepts `/select` and silently opens nothing.
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: platform !== 'win32',
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

/** Candidate shell executables for this platform (including PATH & WSL auto-discovery). */
export function shellCandidates(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const checkExists = options.exists ?? existsSync
  const candidates = []
  const add = (id, label, path) => {
    if (typeof path === 'string' && path !== '' && checkExists(path) && !candidates.some(item => item.id === id)) {
      candidates.push({ id, label, path })
    }
  }
  const findOnPath = (exeNames) => {
    const sepChar = platform === 'win32' ? ';' : ':'
    for (const dir of String(env.PATH ?? '').split(sepChar)) {
      if (dir === '') continue
      for (const exe of exeNames) {
        const full = join(dir, exe)
        if (checkExists(full)) return full
      }
    }
    return undefined
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? ''
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const systemRoot = env.SystemRoot ?? 'C:\\Windows'
    const whereCandidates = [
      ['pwsh', 'PowerShell 7', [
        findOnPath(['pwsh.exe']),
        join(programFiles, 'PowerShell\\7\\pwsh.exe'),
        join(localAppData, 'Microsoft\\WindowsApps\\pwsh.exe'),
      ]],
      ['powershell', 'Windows PowerShell', [
        join(systemRoot, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
        findOnPath(['powershell.exe']),
      ]],
      ['cmd', 'Command Prompt', [
        join(systemRoot, 'System32\\cmd.exe'),
        findOnPath(['cmd.exe']),
      ]],
      ['git-bash', 'Git Bash', [
        join(programFiles, 'Git\\bin\\bash.exe'),
        join(programFilesX86, 'Git\\bin\\bash.exe'),
        join(localAppData, 'Programs\\Git\\bin\\bash.exe'),
        findOnPath(['bash.exe']),
      ]],
      ['wsl', 'WSL (Linux)', [
        join(systemRoot, 'System32\\wsl.exe'),
        findOnPath(['wsl.exe']),
      ]],
    ]
    for (const [id, label, paths] of whereCandidates) {
      add(id, label, paths.find(candidate => typeof candidate === 'string' && candidate !== '' && checkExists(candidate)))
    }
  } else {
    const fromEnv = env.SHELL
    if (typeof fromEnv === 'string' && fromEnv !== '') {
      add(fromEnv.split('/').pop() ?? 'shell', fromEnv.split('/').pop() ?? fromEnv, fromEnv)
    }
    for (const [id, label, paths] of [
      ['zsh', 'zsh', ['/bin/zsh', '/usr/bin/zsh', findOnPath(['zsh'])]],
      ['bash', 'bash', ['/bin/bash', '/usr/bin/bash', findOnPath(['bash'])]],
      ['fish', 'fish', ['/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/usr/bin/fish', findOnPath(['fish'])]],
      ['sh', 'sh', ['/bin/sh', '/usr/bin/sh']],
    ]) {
      add(id, label, paths.find(candidate => typeof candidate === 'string' && candidate !== '' && checkExists(candidate)))
    }
  }
  return candidates
}

/** argv for one shell profile, tuned for interactive use. */
export function shellArgv(id, path) {
  if (process.platform === 'win32') {
    if (id === 'pwsh') return [path, '-NoLogo']
    if (id === 'powershell') return [path, '-NoLogo']
    if (id === 'git-bash') return [path, '--login', '-i']
    if (id === 'wsl') return [path]
    return [path]
  }
  return [path, '-l']
}

/**
 * Run one user-configured command in the project root (pre-commit tasks:
 * tests / cleanup / import optimisation). The command string is trusted
 * configuration edited in Settings, and its combined output is returned for
 * the inline error panel. Never used for git itself.
 * @param {string} root absolute working directory
 * @param {string} command shell command line
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ code: number, output: string }>}
 */
export function runCommand(root, command, options = {}) {
  const timeoutMs = options.timeoutMs ?? 600_000
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      resolve({ code, output: output.slice(0, 200_000) })
    }
    let child
    try {
      child = spawn(command, {
        cwd: root,
        shell: true,
        windowsHide: true,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      })
    } catch (error) {
      resolve({ code: -1, output: error instanceof Error ? error.message : String(error) })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish(124)
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => { output += chunk })
    child.stderr?.on('data', (chunk) => { output += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      output += `\n${error instanceof Error ? error.message : String(error)}`
      finish(-1)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish(code ?? -1)
    })
  })
}

/** Environment for an interactive terminal (UTF-8 everywhere). */
export function terminalEnv() {  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.PYTHONUTF8 = '1'
  env.PYTHONIOENCODING = 'utf-8'
  env.LANG = env.LANG ?? 'en_US.UTF-8'
  env.LC_ALL = env.LC_ALL ?? 'en_US.UTF-8'
  delete env.ELECTRON_RUN_AS_NODE
  return env
}
