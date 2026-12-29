/**
 * Multi-Project Adaptive Run Configuration Discovery.
 *
 * DSH workspaces often contain multiple independent projects or monorepo
 * packages rather than a single IDE root. Instead of scanning the entire
 * directory tree, discovery uses a strictly bounded two-tier strategy:
 *
 *   1. Active Context Walk-Up: walks parent directories from `activePath` up to
 *      `workspaceRoot`, marking ancestor project manifests as `contextual: true`.
 *   2. Shallow Workspace Scan: inspects `workspaceRoot` (depth 0), immediate
 *      children (depth 1), and standard monorepo containers (`packages/*`,
 *      `apps/*`, `services/*`, `crates/*`, `projects/*`, `modules/*`, `libs/*`
 *      at depth 2), capped at 24 manifest directories.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isInsidePath, samePath } from './workspace.js'

const MAX_MANIFEST_DIRS = 24
const MAX_SCRIPTS_PER_PROJECT = 14

const MONOREPO_CONTAINERS = new Set([
  'packages', 'apps', 'services', 'crates', 'projects', 'modules', 'libs', 'tools', 'examples',
])

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
  '.venv', 'venv', '__pycache__', 'vendor', 'coverage', '.dsh', '.idea', '.vscode',
])

const PRIORITY_SCRIPTS = [
  'dev', 'start', 'serve', 'build', 'test', 'verify', 'check', 'typecheck', 'lint', 'run',
]

async function fileExists(path) {
  try {
    const info = await stat(path)
    return info.isFile()
  } catch {
    return false
  }
}

function toPosixRel(root, target) {
  const rel = relative(root, target).replace(/\\/g, '/')
  return rel === '' ? '.' : rel
}

function scriptPriority(name) {
  const lower = String(name ?? '').toLowerCase()
  const exact = PRIORITY_SCRIPTS.indexOf(lower)
  if (exact !== -1) return exact
  for (let i = 0; i < PRIORITY_SCRIPTS.length; i += 1) {
    if (lower.startsWith(`${PRIORITY_SCRIPTS[i]}:`) || lower.startsWith(`${PRIORITY_SCRIPTS[i]}-`)) {
      return PRIORITY_SCRIPTS.length + i
    }
  }
  return 100
}

/**
 * Detect Node package manager (`pnpm` | `yarn` | `bun` | `npm`) by walking up
 * from `projectDir` to `workspaceRoot`.
 */
async function detectNodePackageManager(workspaceRoot, projectDir) {
  let cursor = resolve(projectDir)
  const stop = resolve(workspaceRoot)
  for (let guard = 0; guard < 12; guard += 1) {
    if (await fileExists(join(cursor, 'pnpm-lock.yaml')) || await fileExists(join(cursor, 'pnpm-workspace.yaml'))) {
      return 'pnpm'
    }
    if (await fileExists(join(cursor, 'bun.lockb')) || await fileExists(join(cursor, 'bun.lock'))) {
      return 'bun'
    }
    if (await fileExists(join(cursor, 'yarn.lock'))) {
      return 'yarn'
    }
    if (await fileExists(join(cursor, 'package-lock.json'))) {
      return 'npm'
    }
    if (samePath(cursor, stop)) break
    const parent = dirname(cursor)
    if (parent === cursor || !isInsidePath(stop, parent)) break
    cursor = parent
  }
  return 'npm'
}

function formatNodeScriptCommand(pm, script) {
  if (pm === 'yarn') return `yarn ${script}`
  if (pm === 'pnpm') return `pnpm run ${script}`
  if (pm === 'bun') return `bun run ${script}`
  return `npm run ${script}`
}

async function parseNodeManifest(workspaceRoot, dir, contextualRank) {
  const pkgFile = join(dir, 'package.json')
  if (!(await fileExists(pkgFile))) return null
  try {
    const raw = await readFile(pkgFile, 'utf8')
    const parsed = JSON.parse(raw)
    const scriptsObj = parsed?.scripts
    if (scriptsObj === null || typeof scriptsObj !== 'object' || Array.isArray(scriptsObj)) return null
    const scriptNames = Object.keys(scriptsObj)
      .filter(name => typeof scriptsObj[name] === 'string' && scriptsObj[name].trim() !== '')
      .sort((a, b) => scriptPriority(a) - scriptPriority(b) || a.localeCompare(b))
      .slice(0, MAX_SCRIPTS_PER_PROJECT)
    if (scriptNames.length === 0) return null

    const pm = await detectNodePackageManager(workspaceRoot, dir)
    const rel = toPosixRel(workspaceRoot, dir)
    const projectName = (typeof parsed.name === 'string' && parsed.name.trim() !== '')
      ? parsed.name.trim()
      : (rel === '.' ? basename(workspaceRoot) : basename(dir))

    const configs = scriptNames.map(script => ({
      id: `npm:${rel}:${script}`,
      projectName,
      projectRel: rel,
      cwd: dir,
      kind: pm,
      script,
      label: rel === '.' ? script : `${basename(dir)} / ${script}`,
      command: formatNodeScriptCommand(pm, script),
      contextual: contextualRank >= 0,
      contextualRank,
      custom: false,
    }))
    return { project: { name: projectName, rel, cwd: dir, kind: pm }, configs }
  } catch {
    return null
  }
}

async function parseCargoManifest(workspaceRoot, dir, contextualRank) {
  const cargoFile = join(dir, 'Cargo.toml')
  if (!(await fileExists(cargoFile))) return null
  const rel = toPosixRel(workspaceRoot, dir)
  const name = rel === '.' ? basename(workspaceRoot) : basename(dir)
  const actions = [
    ['run', 'cargo run'],
    ['test', 'cargo test'],
    ['check', 'cargo check'],
    ['build', 'cargo build'],
  ]
  return {
    project: { name, rel, cwd: dir, kind: 'cargo' },
    configs: actions.map(([script, command]) => ({
      id: `cargo:${rel}:${script}`,
      projectName: name,
      projectRel: rel,
      cwd: dir,
      kind: 'cargo',
      script,
      label: rel === '.' ? `cargo ${script}` : `${name} / cargo ${script}`,
      command,
      contextual: contextualRank >= 0,
      contextualRank,
      custom: false,
    })),
  }
}

async function parseGoManifest(workspaceRoot, dir, contextualRank) {
  const goFile = join(dir, 'go.mod')
  if (!(await fileExists(goFile))) return null
  const rel = toPosixRel(workspaceRoot, dir)
  const name = rel === '.' ? basename(workspaceRoot) : basename(dir)
  const actions = [
    ['run', 'go run .'],
    ['test', 'go test ./...'],
    ['build', 'go build ./...'],
  ]
  return {
    project: { name, rel, cwd: dir, kind: 'go' },
    configs: actions.map(([script, command]) => ({
      id: `go:${rel}:${script}`,
      projectName: name,
      projectRel: rel,
      cwd: dir,
      kind: 'go',
      script,
      label: rel === '.' ? `go ${script}` : `${name} / go ${script}`,
      command,
      contextual: contextualRank >= 0,
      contextualRank,
      custom: false,
    })),
  }
}

async function parsePythonManifest(workspaceRoot, dir, contextualRank) {
  const pyFile = join(dir, 'pyproject.toml')
  const pytestIni = join(dir, 'pytest.ini')
  const hasPyproject = await fileExists(pyFile)
  const hasPytest = await fileExists(pytestIni)
  if (!hasPyproject && !hasPytest) return null

  const rel = toPosixRel(workspaceRoot, dir)
  const name = rel === '.' ? basename(workspaceRoot) : basename(dir)
  const hasUv = await fileExists(join(dir, 'uv.lock'))
  const hasPoetry = await fileExists(join(dir, 'poetry.lock'))
  const runner = hasUv ? 'uv run ' : hasPoetry ? 'poetry run ' : ''

  const actions = [
    ['pytest', `${runner}pytest`],
  ]
  if (await fileExists(join(dir, 'main.py'))) {
    actions.unshift(['main.py', `${runner}python main.py`])
  } else if (await fileExists(join(dir, 'app.py'))) {
    actions.unshift(['app.py', `${runner}python app.py`])
  }

  return {
    project: { name, rel, cwd: dir, kind: 'python' },
    configs: actions.map(([script, command]) => ({
      id: `python:${rel}:${script}`,
      projectName: name,
      projectRel: rel,
      cwd: dir,
      kind: 'python',
      script,
      label: rel === '.' ? command : `${name} / ${script}`,
      command,
      contextual: contextualRank >= 0,
      contextualRank,
      custom: false,
    })),
  }
}

async function parseMakefile(workspaceRoot, dir, contextualRank) {
  const makeFile = join(dir, 'Makefile')
  if (!(await fileExists(makeFile))) return null
  try {
    const raw = await readFile(makeFile, 'utf8')
    const targets = []
    const seen = new Set()
    for (const line of raw.split(/\r?\n/)) {
      const match = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line)
      if (match === null) continue
      const target = match[1]
      if (target.startsWith('.') || seen.has(target)) continue
      seen.add(target)
      targets.push(target)
      if (targets.length >= 10) break
    }
    if (targets.length === 0) return null
    targets.sort((a, b) => scriptPriority(a) - scriptPriority(b) || a.localeCompare(b))
    const rel = toPosixRel(workspaceRoot, dir)
    const name = rel === '.' ? basename(workspaceRoot) : basename(dir)
    return {
      project: { name, rel, cwd: dir, kind: 'make' },
      configs: targets.map(target => ({
        id: `make:${rel}:${target}`,
        projectName: name,
        projectRel: rel,
        cwd: dir,
        kind: 'make',
        script: target,
        label: rel === '.' ? `make ${target}` : `${name} / make ${target}`,
        command: `make ${target}`,
        contextual: contextualRank >= 0,
        contextualRank,
        custom: false,
      })),
    }
  } catch {
    return null
  }
}

async function safeChildDirs(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_DIRS.has(entry.name))
      .map(entry => ({ name: entry.name, path: join(dir, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

/**
 * Discover run configurations across a single-project or multi-project workspace.
 *
 * @param {string} workspaceRoot canonical authorized workspace root
 * @param {{ activePath?: string, customRuns?: Array<{ id?: string, label?: string, command?: string, cwd?: string }> }} [options]
 */
export async function discoverRunConfigs(workspaceRoot, options = {}) {
  const root = resolve(workspaceRoot)
  const candidateDirs = []
  const seenDirs = new Set()
  const contextualRanks = new Map()

  const addCandidate = (dir) => {
    const resolved = resolve(dir)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seenDirs.has(key) || candidateDirs.length >= MAX_MANIFEST_DIRS) return
    seenDirs.add(key)
    candidateDirs.push(resolved)
  }

  // Tier 1: walk upward from activePath to workspaceRoot so the sub-project
  // owning the currently focused file is always discovered and ranked first.
  const rawActive = typeof options.activePath === 'string' ? options.activePath.trim() : ''
  if (rawActive !== '') {
    const absActive = resolve(root, rawActive)
    if (samePath(root, absActive) || isInsidePath(root, absActive)) {
      let cursor = absActive
      try {
        const info = await stat(absActive)
        if (!info.isDirectory()) cursor = dirname(absActive)
      } catch {
        cursor = dirname(absActive)
      }
      let rank = 0
      for (let guard = 0; guard < 16; guard += 1) {
        const key = process.platform === 'win32' ? cursor.toLowerCase() : cursor
        if (!contextualRanks.has(key)) contextualRanks.set(key, rank)
        addCandidate(cursor)
        rank += 1
        if (samePath(cursor, root)) break
        const parent = dirname(cursor)
        if (parent === cursor || !isInsidePath(root, parent)) break
        cursor = parent
      }
    }
  }

  // Tier 2: root (depth 0), immediate children (depth 1), and monorepo containers (depth 2).
  addCandidate(root)
  const depth1 = await safeChildDirs(root)
  for (const child of depth1) {
    addCandidate(child.path)
  }
  for (const child of depth1) {
    if (!MONOREPO_CONTAINERS.has(child.name.toLowerCase())) continue
    const depth2 = await safeChildDirs(child.path)
    for (const sub of depth2) {
      addCandidate(sub.path)
    }
  }

  const projects = []
  const discoveredConfigs = []

  for (const dir of candidateDirs) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    const rank = contextualRanks.has(key) ? contextualRanks.get(key) : -1
    const parsers = [
      parseNodeManifest(root, dir, rank),
      parseCargoManifest(root, dir, rank),
      parseGoManifest(root, dir, rank),
      parsePythonManifest(root, dir, rank),
      parseMakefile(root, dir, rank),
    ]
    const results = await Promise.all(parsers)
    for (const res of results) {
      if (res === null) continue
      projects.push(res.project)
      discoveredConfigs.push(...res.configs)
    }
  }

  // Sanitize user-saved workspace custom run configurations.
  const customConfigs = []
  if (Array.isArray(options.customRuns)) {
    for (const item of options.customRuns.slice(0, 32)) {
      const command = typeof item?.command === 'string' ? item.command.trim() : ''
      if (command === '' || command.includes('\0')) continue
      const rawCwd = typeof item?.cwd === 'string' && item.cwd.trim() !== '' ? resolve(root, item.cwd) : root
      const safeCwd = (samePath(root, rawCwd) || isInsidePath(root, rawCwd)) ? rawCwd : root
      const rel = toPosixRel(root, safeCwd)
      const label = typeof item?.label === 'string' && item.label.trim() !== ''
        ? item.label.trim()
        : command
      const id = typeof item?.id === 'string' && item.id.trim() !== ''
        ? item.id.trim()
        : `custom:${rel}:${command}`
      customConfigs.push({
        id,
        projectName: rel === '.' ? basename(root) : basename(safeCwd),
        projectRel: rel,
        cwd: safeCwd,
        kind: 'custom',
        script: label,
        label,
        command,
        contextual: true,
        contextualRank: -1,
        custom: true,
      })
    }
  }

  discoveredConfigs.sort((a, b) => {
    if (a.contextual !== b.contextual) return a.contextual ? -1 : 1
    if (a.contextual && b.contextual && a.contextualRank !== b.contextualRank) {
      return a.contextualRank - b.contextualRank
    }
    const aIsRoot = a.projectRel === '.'
    const bIsRoot = b.projectRel === '.'
    if (aIsRoot !== bIsRoot) return aIsRoot ? -1 : 1
    const pCmp = a.projectRel.localeCompare(b.projectRel)
    if (pCmp !== 0) return pCmp
    return scriptPriority(a.script) - scriptPriority(b.script) || a.script.localeCompare(b.script)
  })

  const configs = [...customConfigs, ...discoveredConfigs].map(({ contextualRank, ...rest }) => rest)
  return { projects, configs }
}
