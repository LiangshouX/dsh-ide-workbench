/**
 * Profile-scoped Git Shelf & Scratch Files (JetBrains Tier 2 parity).
 *
 * 1. Git Shelf (`<profileBase>/ide-workbench/shelves/<repoHash>.json`):
 *    File-granular named patch sets that capture both tracked diffs and
 *    untracked file contents without polluting `git stash` or blocking branch
 *    switches.
 *
 * 2. Scratch Files (`<profileBase>/ide-workbench/scratches/scratch_N.<ext>`):
 *    Temporary syntax-highlighted buffers stored outside the Git worktree so
 *    ad-hoc JSON payloads, SQL queries, HTTP drafts, and code snippets never
 *    dirty `git status`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { profileBase } from './settings-store.js'
import { discard as gitDiscard, diff as gitDiff, runGit, status as gitStatus } from './git.js'
import { expandWin32ShortPath, isInsidePath, readFileForPreview, resolveRealInside, samePath, writeFileText } from './workspace.js'
import { ApiError } from './wire.js'

function shelvesDir() {
  return join(profileBase(), 'ide-workbench', 'shelves')
}

export function scratchesDir() {
  return join(profileBase(), 'ide-workbench', 'scratches')
}

function normalizeRepoKey(root) {
  const raw = resolve(String(root ?? ''))
  const expanded = process.platform === 'win32' && raw.includes('~') ? expandWin32ShortPath(raw) : raw
  const resolved = expanded.replace(/\\/g, '/')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function shelfFileFor(root) {
  const hash = createHash('sha256').update(normalizeRepoKey(root), 'utf8').digest('hex')
  return join(shelvesDir(), `${hash}.json`)
}

async function readShelfStore(root) {
  try {
    const raw = await readFile(shelfFileFor(root), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.shelves)) {
      return { shelves: parsed.shelves }
    }
  } catch {
    // Missing shelf file starts empty.
  }
  return { shelves: [] }
}

async function writeShelfStore(root, store) {
  const file = shelfFileFor(root)
  await mkdir(shelvesDir(), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`
  await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
  await rename(temp, file)
}

function buildUntrackedUnifiedPatch(relPath, content) {
  const norm = String(relPath).replace(/\\/g, '/')
  const lines = String(content ?? '').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const body = lines.map(line => `+${line}`).join('\n')
  return [
    `diff --git a/${norm} b/${norm}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${norm}`,
    `@@ -0,0 +1,${lines.length} @@`,
    body,
    '',
  ].join('\n')
}

function countPatchStats(patch) {
  let additions = 0
  let deletions = 0
  for (const line of String(patch ?? '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}

/**
 * List metadata for all shelves belonging to `repoRoot` (newest first).
 * Heavy `patch` and `content` fields are omitted from the list response.
 *
 * @param {string} repoRoot
 */
export async function listShelves(repoRoot) {
  const store = await readShelfStore(repoRoot)
  const shelves = store.shelves.map(shelf => ({
    id: shelf.id,
    name: shelf.name,
    ts: shelf.ts,
    branch: shelf.branch ?? '',
    files: (shelf.files ?? []).map(file => ({
      path: file.path,
      repoPath: file.repoPath ?? file.path,
      untracked: file.untracked === true,
      status: file.status ?? 'M',
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    })),
  }))
  return { shelves }
}

/**
 * Return full details (including `patch` and `content`) for one shelf entry.
 *
 * @param {string} repoRoot
 * @param {string} id
 */
export async function getShelfDetail(repoRoot, id) {
  const store = await readShelfStore(repoRoot)
  const shelf = store.shelves.find(item => item.id === id)
  if (shelf === undefined) {
    throw new ApiError('not-found', `Shelf not found: ${id}`, 404)
  }
  return { shelf }
}

/**
 * Create a new named shelf from selected workspace-relative `paths`.
 *
 * @param {object} env repoEnv from index.js (`{ root, workspaceRoot, gitPath, isRepo }`)
 * @param {{
 *   name?: string,
 *   paths: string[],
 *   toRepoPath: (path: string) => string,
 *   removeChanges?: boolean,
 *   onBeforeDiscard?: (paths: string[]) => Promise<void>,
 * }} options
 */
export async function createShelf(env, options) {
  if (env.isRepo !== true) {
    throw new ApiError('bad-request', 'Workspace is not a Git repository', 400)
  }
  const requested = Array.isArray(options.paths)
    ? options.paths.map(p => String(p ?? '').trim()).filter(Boolean)
    : []
  if (requested.length === 0) {
    throw new ApiError('bad-request', 'Select at least one changed file to shelve', 400)
  }

  const snap = await gitStatus(env, { numstat: false })
  const statusByRepoPath = new Map()
  for (const item of snap.entries ?? []) {
    statusByRepoPath.set(item.path.replace(/\\/g, '/'), item)
  }

  const files = []
  const trackedRepoPaths = []
  const untrackedWorkspacePaths = []

  for (const wsPath of requested) {
    const repoPath = options.toRepoPath(wsPath).replace(/\\/g, '/')
    const entry = statusByRepoPath.get(repoPath)
    const isUntracked = entry?.untracked === true

    let currentText = null
    try {
      const preview = await readFileForPreview(env.workspaceRoot, wsPath)
      if (preview.kind === 'text') currentText = preview.content
    } catch {
      currentText = null
    }

    if (isUntracked) {
      const text = currentText ?? ''
      const patch = buildUntrackedUnifiedPatch(repoPath, text)
      const stats = countPatchStats(patch)
      files.push({
        path: wsPath,
        repoPath,
        untracked: true,
        status: 'U',
        additions: stats.additions,
        deletions: 0,
        patch,
        content: text,
      })
      untrackedWorkspacePaths.push(wsPath)
    } else {
      let patch = ''
      const headDiff = await runGit(env, ['diff', 'HEAD', '--', repoPath]).catch(() => ({ code: 1, stdout: '' }))
      if (headDiff.code === 0 && headDiff.stdout.trim() !== '') {
        patch = headDiff.stdout
      } else {
        const unstaged = await gitDiff(env, repoPath, false).catch(() => '')
        const staged = await gitDiff(env, repoPath, true).catch(() => '')
        patch = staged.trim() !== '' ? staged : unstaged
      }
      if (patch.trim() === '' && currentText === null) continue
      const stats = countPatchStats(patch)
      const letter = entry === undefined ? 'M' : (entry.xy ?? 'M').replace(/\./g, '') || 'M'
      files.push({
        path: wsPath,
        repoPath,
        untracked: false,
        status: letter,
        additions: stats.additions,
        deletions: stats.deletions,
        patch,
        content: currentText,
      })
      trackedRepoPaths.push(repoPath)
    }
  }

  if (files.length === 0) {
    throw new ApiError('bad-request', 'No shelvable changes found in selected files', 400)
  }

  const label = typeof options.name === 'string' && options.name.trim() !== ''
    ? options.name.trim().slice(0, 140)
    : `Changes on ${snap.branch || 'HEAD'} (${files.length} ${files.length === 1 ? 'file' : 'files'})`

  const shelf = {
    id: randomUUID(),
    name: label,
    ts: Date.now(),
    branch: snap.branch ?? '',
    files,
  }

  const store = await readShelfStore(env.root)
  store.shelves = [shelf, ...store.shelves].slice(0, 100)
  await writeShelfStore(env.root, store)

  if (options.removeChanges !== false) {
    if (typeof options.onBeforeDiscard === 'function') {
      await options.onBeforeDiscard(files.map(item => item.path)).catch(() => {})
    }
    for (const wsPath of untrackedWorkspacePaths) {
      const target = await resolveRealInside(env.workspaceRoot, wsPath, { followLeaf: false })
      await unlink(target).catch(() => {})
    }
    if (trackedRepoPaths.length > 0) {
      await gitDiscard(env, trackedRepoPaths)
    }
  }

  return {
    shelf: {
      id: shelf.id,
      name: shelf.name,
      ts: shelf.ts,
      branch: shelf.branch,
      files: shelf.files.map(({ patch, content, ...meta }) => meta),
    },
  }
}

function applyGitPatchStdin(env, patch, threeWay = true) {
  const args = ['-C', env.root, 'apply', '--whitespace=nowarn']
  if (threeWay) args.push('--3way')
  return new Promise((resolvePromise) => {
    const child = spawn(env.gitPath || 'git', args, { windowsHide: true })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => resolvePromise({ code: 1, stderr: err.message }))
    child.on('close', code => resolvePromise({ code: code ?? 1, stderr }))
    child.stdin.write(patch.endsWith('\n') ? patch : `${patch}\n`, 'utf8')
    child.stdin.end()
  })
}

/**
 * Unshelve all or selected files from shelf `id` back into the working tree.
 *
 * @param {object} env
 * @param {{ id: string, paths?: string[], removeAfterApply?: boolean }} options
 */
export async function unshelveChanges(env, options) {
  const store = await readShelfStore(env.root)
  const idx = store.shelves.findIndex(item => item.id === options.id)
  if (idx === -1) {
    throw new ApiError('not-found', `Shelf not found: ${options.id}`, 404)
  }
  const shelf = store.shelves[idx]
  const filterSet = Array.isArray(options.paths) && options.paths.length > 0
    ? new Set(options.paths)
    : null
  const targets = filterSet === null
    ? shelf.files
    : shelf.files.filter(file => filterSet.has(file.path))

  const applied = []
  const conflicts = []

  for (const file of targets) {
    if (file.untracked === true) {
      await writeFileText(env.workspaceRoot, file.path, file.content ?? '', 'utf-8', { allowCreate: true })
      applied.push(file.path)
      continue
    }
    if (typeof file.patch === 'string' && file.patch.trim() !== '') {
      let res = await applyGitPatchStdin(env, file.patch, true)
      if (res.code !== 0) {
        res = await applyGitPatchStdin(env, file.patch, false)
      }
      if (res.code === 0) {
        applied.push(file.path)
        continue
      }
      // Fallback: if patch could not apply cleanly and full content snapshot exists
      // while file is missing on disk, restore content directly.
      if (typeof file.content === 'string') {
        try {
          await readFileForPreview(env.workspaceRoot, file.path)
          conflicts.push({ path: file.path, reason: res.stderr.trim() || 'patch conflict' })
        } catch {
          await writeFileText(env.workspaceRoot, file.path, file.content, 'utf-8', { allowCreate: true })
          applied.push(file.path)
        }
      } else {
        conflicts.push({ path: file.path, reason: res.stderr.trim() || 'patch conflict' })
      }
    } else if (typeof file.content === 'string') {
      await writeFileText(env.workspaceRoot, file.path, file.content, 'utf-8', { allowCreate: true })
      applied.push(file.path)
    }
  }

  if (options.removeAfterApply === true && conflicts.length === 0) {
    if (filterSet === null || applied.length === shelf.files.length) {
      store.shelves.splice(idx, 1)
    } else {
      const appliedSet = new Set(applied)
      shelf.files = shelf.files.filter(file => !appliedSet.has(file.path))
    }
    await writeShelfStore(env.root, store)
  }

  return { applied, conflicts }
}

/**
 * Delete a shelf entry permanently.
 * @param {string} repoRoot
 * @param {string} id
 */
export async function deleteShelf(repoRoot, id) {
  const store = await readShelfStore(repoRoot)
  const before = store.shelves.length
  store.shelves = store.shelves.filter(item => item.id !== id)
  if (store.shelves.length !== before) {
    await writeShelfStore(repoRoot, store)
  }
  return { deleted: store.shelves.length !== before }
}

/* ── Scratch Files ────────────────────────────────────────────────────────── */

export const SCRATCH_LANGUAGES = Object.freeze([
  { id: 'ts', label: 'TypeScript', ext: '.ts' },
  { id: 'js', label: 'JavaScript', ext: '.js' },
  { id: 'json', label: 'JSON', ext: '.json' },
  { id: 'md', label: 'Markdown', ext: '.md' },
  { id: 'py', label: 'Python', ext: '.py' },
  { id: 'sql', label: 'SQL', ext: '.sql' },
  { id: 'http', label: 'HTTP Request', ext: '.http' },
  { id: 'sh', label: 'Shell Script', ext: '.sh' },
  { id: 'yaml', label: 'YAML', ext: '.yaml' },
  { id: 'html', label: 'HTML', ext: '.html' },
  { id: 'css', label: 'CSS', ext: '.css' },
  { id: 'txt', label: 'Plain Text', ext: '.txt' },
])

/**
 * Ensure the profile scratch directory exists and return its real canonical path.
 */
export async function ensureScratchRoot() {
  const dir = scratchesDir()
  await mkdir(dir, { recursive: true })
  return realpath(dir)
}

/**
 * Check whether an arbitrary path points inside the profile `scratches/` folder.
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isScratchPathCandidate(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false
  const dir = resolve(scratchesDir())
  const resolved = resolve(targetPath)
  return !samePath(dir, resolved) && isInsidePath(dir, resolved)
}

/**
 * List all scratch files in the active profile (most recently modified first).
 */
export async function listScratches() {
  const root = await ensureScratchRoot()
  const entries = await readdir(root, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const full = join(root, entry.name)
    try {
      const info = await stat(full)
      out.push({
        name: entry.name,
        path: full,
        ext: extname(entry.name).toLowerCase(),
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
    } catch {
      // Skip disappeared file.
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
  return { root, scratches: out }
}

/**
 * Create a new scratch buffer (`scratch_1.<ext>`, `scratch_2.<ext>`, ...).
 * @param {{ lang?: string, name?: string, content?: string }} [options]
 */
export async function createScratch(options = {}) {
  const root = await ensureScratchRoot()
  const langSpec = SCRATCH_LANGUAGES.find(item => item.id === options.lang || item.ext === options.lang)
    ?? SCRATCH_LANGUAGES[0]

  let fileName = ''
  if (typeof options.name === 'string' && options.name.trim() !== '') {
    const clean = basename(options.name.trim()).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    fileName = extname(clean) !== '' ? clean : `${clean}${langSpec.ext}`
  } else {
    const existing = new Set((await readdir(root)).map(n => n.toLowerCase()))
    let idx = 1
    while (existing.has(`scratch_${idx}${langSpec.ext}`.toLowerCase())) idx += 1
    fileName = `scratch_${idx}${langSpec.ext}`
  }

  const content = typeof options.content === 'string' ? options.content : ''
  const written = await writeFileText(root, fileName, content, 'utf-8', { allowCreate: true })
  const full = join(root, fileName)
  return {
    scratch: {
      name: fileName,
      path: full,
      ext: extname(fileName).toLowerCase(),
      size: written.size,
      mtimeMs: written.mtimeMs,
    },
  }
}

/**
 * Delete a scratch file inside the profile `scratches/` directory.
 * @param {string} nameOrPath
 */
export async function deleteScratch(nameOrPath) {
  const root = await ensureScratchRoot()
  const leaf = isScratchPathCandidate(nameOrPath) ? nameOrPath : basename(String(nameOrPath ?? ''))
  const target = await resolveRealInside(root, leaf, { followLeaf: false })
  await unlink(target)
  return { deleted: true }
}
