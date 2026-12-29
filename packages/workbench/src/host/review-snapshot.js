/**
 * Host-side deterministic AI Code Review & Commit Digest snapshot engine.
 *
 * Architecture inspired by `alibaba/open-code-review` and `PR-Agent`:
 *   1. Deterministic 5-gate filtering (`secret` -> `binary` -> `deleted` ->
 *      `generated/lockfile` -> `oversized` hunk pagination) before spending
 *      a single LLM token.
 *   2. Boilerplate-stripped, explicit line-numbered compact hunks so models
 *      never miscount line numbers or drown in git plumbing headers.
 *   3. 4-level static affinity graph (`companion` -> `relative import` ->
 *      `symbol contract` -> `directory cohesion`) partitioning files into
 *      token-budgeted semantic review groups.
 *   4. Bounded LRU + TTL snapshot pool backing both the native DSH agent tool
 *      (`ide_workbench_review`) and HTTP fallback queries.
 */
import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, posix, resolve } from 'node:path'
import { assertSafeGitRef, commitDetail, diff as gitDiff, runGit, status as gitStatus } from './git.js'
import { readFileForPreview, samePath } from './workspace.js'
import { ApiError } from './wire.js'

/** Maximum resident snapshots in host memory. */
export const MAX_SNAPSHOTS = 16
/** Snapshot time-to-live (30 minutes). */
export const SNAPSHOT_TTL_MS = 30 * 60 * 1000
/** Target token ceiling per semantic review group (~20 KB of compact patch). */
export const DEFAULT_MAX_GROUP_TOKENS = 5500
/** Maximum files merged into one semantic review group. */
export const DEFAULT_MAX_FILES_PER_GROUP = 8
/** Synthetic hunk size (lines) for untracked new files. */
const NEW_FILE_HUNK_LINES = 80
/** Maximum characters rendered for a single oversized hunk before line-window slicing. */
const MAX_SINGLE_HUNK_CHARS = 18_000
/** Maximum concurrent git/fs workers during snapshot preparation. */
const COLLECT_CONCURRENCY = 8

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'composer.lock',
  'gemfile.lock',
  '.terraform.lock.hcl',
  'flake.lock',
  'podfile.lock',
  ' pubspec.lock'.trim(),
])

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico', '.icns',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.wasm',
  '.pyc', '.pyo', '.class', '.jar', '.war',
  '.mp3', '.wav', '.ogg', '.flac', '.mp4', '.webm', '.mov', '.avi',
  '.sqlite', '.sqlite3', '.db',
])

const SAFE_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.defaults',
  '.env.schema',
])

const SECRET_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i,
  /(?:^|\/)\.(?:npmrc|pypirc|netrc|_netrc|dockercfg)$/i,
  /\.(?:pem|key|p12|pfx|keystore|jks)$/i,
  /(?:^|\/)(?:credentials|client_secret|service[-_]account[^/]*)\.json$/i,
  /(?:^|\/)secrets?\.(?:json|ya?ml|toml)$/i,
]

const GENERATED_PATH_PATTERNS = [
  /(?:^|\/)(?:dist|build|out|coverage|vendor|node_modules|target|\.next|\.nuxt|\.svelte-kit|\.astro|\.turbo|\.parcel-cache|\.angular|\.gradle|__pycache__|Pods)(?:\/|$)/,
  /\.(?:min|bundle)\.(?:js|mjs|cjs|css)$/i,
  /\.(?:js|mjs|cjs|css|d\.ts)\.map$/i,
  /\.snap$/i,
  /-lock\.json$/i,
]

const COMMON_CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'default', 'delete', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'func', 'function', 'if', 'implements', 'import', 'in',
  'interface', 'let', 'new', 'null', 'package', 'private', 'protected',
  'public', 'readonly', 'return', 'static', 'struct', 'super', 'switch',
  'this', 'throw', 'trait', 'true', 'try', 'type', 'typeof', 'undefined',
  'var', 'void', 'while', 'with', 'yield', 'string', 'number', 'boolean',
  'object', 'Promise', 'Array', 'Map', 'Set', 'Error', 'React',
])

/** Normalize a path to forward-slash relative form without leading `./` or `/`. */
export function normalizeRelPath(input) {
  return String(input ?? '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

/** Fast deterministic UTF-8 token estimator across code and CJK text. */
export function estimateTokens(text) {
  const value = String(text ?? '')
  if (value === '') return 0
  return Math.max(1, Math.ceil(Buffer.byteLength(value, 'utf8') / 3.6))
}

/**
 * Deterministic 5-gate static path classifier.
 *
 * Secret gates always run first so no credential path can ever enter a prompt
 * or tool response regardless of user selection.
 *
 * @param {string} relPath
 * @param {{ isBinary?: boolean, deleted?: boolean }} [options]
 * @returns {{ excluded: boolean, reason: 'none' | 'secret' | 'binary' | 'deleted' | 'generated' }}
 */
export function classifyReviewPath(relPath, options = {}) {
  const clean = normalizeRelPath(relPath)
  const lower = clean.toLowerCase()
  const base = posix.basename(lower)

  if (
    (base === '.env' || (base.startsWith('.env.') && !SAFE_ENV_TEMPLATES.has(base)))
    || SECRET_PATTERNS.some(pattern => pattern.test(clean))
  ) {
    return { excluded: true, reason: 'secret' }
  }

  const ext = posix.extname(base)
  if (options.isBinary === true || (ext !== '' && BINARY_EXTENSIONS.has(ext))) {
    return { excluded: true, reason: 'binary' }
  }

  if (options.deleted === true) {
    return { excluded: true, reason: 'deleted' }
  }

  if (LOCKFILE_NAMES.has(base) || GENERATED_PATH_PATTERNS.some(pattern => pattern.test(clean))) {
    return { excluded: true, reason: 'generated' }
  }

  return { excluded: false, reason: 'none' }
}

/**
 * Parse a unified git diff for one file and encode each hunk with explicit
 * new-file line numbers and stripped plumbing headers.
 *
 * @param {string} rawDiff
 * @returns {{
 *   isBinary: boolean,
 *   renameFrom: string,
 *   additions: number,
 *   deletions: number,
 *   symbols: string[],
 *   addedSample: string[],
 *   hunks: Array<{
 *     index: number,
 *     header: string,
 *     scope: string,
 *     oldStart: number,
 *     oldCount: number,
 *     newStart: number,
 *     newCount: number,
 *     additions: number,
 *     deletions: number,
 *     text: string,
 *     tokens: number,
 *   }>
 * }}
 */
export function parseAndCompactUnifiedDiff(rawDiff) {
  const normalized = String(rawDiff ?? '').replace(/\r\n/g, '\n')
  if (normalized.trim() === '') {
    return { isBinary: false, renameFrom: '', additions: 0, deletions: 0, symbols: [], addedSample: [], hunks: [] }
  }

  const lines = normalized.split('\n')
  let renameFrom = ''
  let isBinary = false
  let additions = 0
  let deletions = 0
  const symbols = []
  const seenSymbols = new Set()
  const addedSample = []
  const hunks = []

  let current = null
  let oldLine = 0
  let newLine = 0

  const flushHunk = () => {
    if (current === null) return
    let bodyText = current.lines.join('\n')
    if (bodyText.length > MAX_SINGLE_HUNK_CHARS) {
      bodyText = `${bodyText.slice(0, MAX_SINGLE_HUNK_CHARS)}\n  ... [single hunk capped at ${MAX_SINGLE_HUNK_CHARS} chars]`
    }
    const text = `${current.header}\n${bodyText}`
    hunks.push({
      index: hunks.length,
      header: current.header,
      scope: current.scope,
      oldStart: current.oldStart,
      oldCount: current.oldCount,
      newStart: current.newStart,
      newCount: current.newCount,
      additions: current.additions,
      deletions: current.deletions,
      text,
      tokens: estimateTokens(text),
    })
    current = null
  }

  const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

  for (const line of lines) {
    if (current === null) {
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        isBinary = true
        break
      }
      if (line.startsWith('rename from ')) {
        renameFrom = line.slice('rename from '.length).trim()
        continue
      }
    }

    const match = HUNK_RE.exec(line)
    if (match !== null) {
      flushHunk()
      const oldStart = Number(match[1])
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1
      const newStart = Number(match[3])
      const newCount = match[4] !== undefined ? Number(match[4]) : 1
      const scope = (match[5] ?? '').trim()
      if (scope !== '' && !seenSymbols.has(scope) && symbols.length < 16) {
        seenSymbols.add(scope)
        symbols.push(scope.slice(0, 120))
      }
      oldLine = oldStart
      newLine = newStart
      current = {
        header: line,
        scope,
        oldStart,
        oldCount,
        newStart,
        newCount,
        additions: 0,
        deletions: 0,
        lines: [],
      }
      continue
    }

    if (current === null) continue
    if (line.startsWith('diff --git ')) {
      flushHunk()
      continue
    }
    if (line.startsWith('\\ No newline at end of file')) {
      continue
    }
    if (line.startsWith('+')) {
      const code = line.slice(1)
      current.lines.push(`${String(newLine).padStart(5, ' ')} + ${code}`)
      newLine += 1
      current.additions += 1
      additions += 1
      if (addedSample.length < 160 && code.trim() !== '') {
        addedSample.push(code.slice(0, 400))
      }
    } else if (line.startsWith('-')) {
      const code = line.slice(1)
      current.lines.push(`      - ${code}`)
      oldLine += 1
      current.deletions += 1
      deletions += 1
    } else if (line.startsWith(' ') || line === '') {
      // Only treat an empty line inside an active hunk as context if new/old counters still expect lines.
      if (line === '' && current.lines.length > 0 && newLine >= current.newStart + current.newCount && oldLine >= current.oldStart + current.oldCount) {
        continue
      }
      const code = line.startsWith(' ') ? line.slice(1) : ''
      current.lines.push(`${String(newLine).padStart(5, ' ')}   ${code}`)
      oldLine += 1
      newLine += 1
    }
  }
  flushHunk()

  return {
    isBinary,
    renameFrom,
    additions,
    deletions,
    symbols,
    addedSample,
    hunks,
  }
}

/**
 * Convert an untracked text file into synthetic line-numbered hunks so new
 * files share the exact same grouping and hunk-pagination model as git patches.
 *
 * @param {string} content
 * @returns {ReturnType<typeof parseAndCompactUnifiedDiff>}
 */
export function buildUntrackedDiffModel(content) {
  const raw = String(content ?? '')
  if (raw.includes('\0')) {
    return { isBinary: true, renameFrom: '', additions: 0, deletions: 0, symbols: [], addedSample: [], hunks: [] }
  }
  const normalized = raw.replace(/\r\n/g, '\n')
  const allLines = normalized === '' ? [] : normalized.split('\n')
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()

  const hunks = []
  const addedSample = []
  for (let start = 0; start < allLines.length; start += NEW_FILE_HUNK_LINES) {
    const slice = allLines.slice(start, start + NEW_FILE_HUNK_LINES)
    const newStart = start + 1
    const header = `@@ -0,0 +${newStart},${slice.length} @@ (new file)`
    const body = slice.map((code, idx) => {
      if (addedSample.length < 160 && code.trim() !== '') addedSample.push(code.slice(0, 400))
      return `${String(newStart + idx).padStart(5, ' ')} + ${code}`
    }).join('\n')
    const text = `${header}\n${body}`
    hunks.push({
      index: hunks.length,
      header,
      scope: '(new file)',
      oldStart: 0,
      oldCount: 0,
      newStart,
      newCount: slice.length,
      additions: slice.length,
      deletions: 0,
      text,
      tokens: estimateTokens(text),
    })
  }

  return {
    isBinary: false,
    renameFrom: '',
    additions: allLines.length,
    deletions: 0,
    symbols: extractDeclaredSymbols(addedSample).slice(0, 12),
    addedSample,
    hunks,
  }
}

/** Extract top-level declared function/class/type/const identifiers from added lines. */
function extractDeclaredSymbols(lines) {
  const out = []
  const seen = new Set()
  const patterns = [
    /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_$][\w$]{2,})\b/,
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]{2,})\b/,
    /^\s*(?:pub\s+)?(?:fn|struct|enum|trait|def|func)\s+([A-Za-z_]\w{2,})\b/,
  ]
  for (const line of lines) {
    for (const re of patterns) {
      const m = re.exec(line)
      if (m !== null && !COMMON_CODE_KEYWORDS.has(m[1]) && !seen.has(m[1])) {
        seen.add(m[1])
        out.push(m[1])
      }
    }
  }
  return out
}

/** Extract relative import / require / include specifiers from added code lines. */
function extractRelativeSpecifiers(lines) {
  const specs = new Set()
  const patterns = [
    /\b(?:import|export)\b[^'"]*?\bfrom\s*['"](\.\.?\/[^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
    /^\s*#\s*include\s*"([^"]+)"/g,
  ]
  for (const line of lines) {
    for (const re of patterns) {
      re.lastIndex = 0
      let match
      while ((match = re.exec(line)) !== null) {
        specs.add(match[1].trim())
      }
    }
  }
  return [...specs]
}

/** Normalize a file stem so companion pairs (`Foo.jsx`, `Foo.test.mjs`, `Foo.d.ts`) match. */
function companionStemOf(relPath) {
  const base = posix.basename(relPath)
  const withoutDts = base.endsWith('.d.ts') ? base.slice(0, -5) : base.slice(0, base.length - posix.extname(base).length)
  return withoutDts
    .replace(/(?:\.(?:test|spec|stories|styles|style|module)|[-_](?:test|spec)s?|Tests?)$/i, '')
    .replace(/^test[-_]/i, '')
    .toLowerCase()
}

/** Resolve a relative module specifier from `fromDir` against a lookup map of changed paths. */
function resolveChangedTarget(fromDir, specifier, pathIndex) {
  const base = posix.normalize(posix.join(fromDir === '.' ? '' : fromDir, specifier)).replace(/^\/+/, '')
  const candidates = [
    base,
    `${base}.js`, `${base}.jsx`, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.cjs`,
    `${base}/index.js`, `${base}/index.jsx`, `${base}/index.ts`, `${base}/index.tsx`,
  ]
  if (/\.(?:js|mjs|cjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/, '')
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`)
  }
  for (const candidate of candidates) {
    const hit = pathIndex.get(candidate.toLowerCase())
    if (hit !== undefined) return hit
  }
  return -1
}

/**
 * Partition reviewable changed files into token-budgeted semantic groups using
 * a 4-level deterministic affinity graph (`companion` > `import` > `contract` > `directory`).
 *
 * @param {Array<{
 *   path: string,
 *   status: string,
 *   renameFrom?: string,
 *   additions: number,
 *   deletions: number,
 *   symbols: string[],
 *   addedSample: string[],
 *   hunks: Array<{ text: string, tokens: number }>,
 *   diagnostics?: Array<object>,
 * }>} files
 * @param {{ maxGroupTokens?: number, maxFilesPerGroup?: number }} [options]
 */
export function groupReviewFiles(files, options = {}) {
  const maxGroupTokens = options.maxGroupTokens ?? DEFAULT_MAX_GROUP_TOKENS
  const maxFilesPerGroup = options.maxFilesPerGroup ?? DEFAULT_MAX_FILES_PER_GROUP

  if (!Array.isArray(files) || files.length === 0) return []

  // Precompute per-file token usage and paging window for oversized single files.
  const entries = files.map((file, idx) => {
    const headerOverhead = 28
    let shownHunks = 0
    let usedTokens = headerOverhead
    for (const hunk of file.hunks) {
      if (shownHunks > 0 && usedTokens + hunk.tokens > maxGroupTokens) break
      usedTokens += hunk.tokens
      shownHunks += 1
    }
    if (shownHunks === 0 && file.hunks.length > 0) {
      shownHunks = 1
      usedTokens += Math.min(maxGroupTokens, file.hunks[0].tokens)
    }
    const totalTokens = headerOverhead + file.hunks.reduce((sum, h) => sum + h.tokens, 0)
    const paged = shownHunks < file.hunks.length
    const dir = posix.dirname(file.path)
    const parts = file.path.split('/')
    const modulePrefix = parts.length >= 3 ? `${parts[0]}/${parts[1]}/${parts[2]}` : (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : dir)
    return {
      idx,
      file,
      dir,
      modulePrefix,
      pairStem: companionStemOf(file.path),
      declaredSymbols: extractDeclaredSymbols(file.addedSample ?? []),
      specifiers: extractRelativeSpecifiers(file.addedSample ?? []),
      shownHunks,
      totalHunks: file.hunks.length,
      paged,
      groupTokens: Math.min(usedTokens, maxGroupTokens),
      totalTokens,
    }
  })

  const pathIndex = new Map()
  entries.forEach((entry) => {
    pathIndex.set(entry.file.path.toLowerCase(), entry.idx)
  })

  // Build weighted edges: 4 = companion, 3 = direct relative import, 2 = symbol contract, 1 = same directory.
  const edgeMap = new Map()
  const addEdge = (a, b, weight, reason) => {
    if (a === b || a < 0 || b < 0) return
    const left = Math.min(a, b)
    const right = Math.max(a, b)
    // Oversized paged files always stay isolated in their own group.
    if (entries[left].paged || entries[right].paged) return
    const key = `${left}:${right}`
    const prev = edgeMap.get(key)
    if (prev === undefined || weight > prev.weight) {
      edgeMap.set(key, { left, right, weight, reason })
    }
  }

  // 1. Companion stem edges
  const byStem = new Map()
  for (const entry of entries) {
    if (entry.pairStem === '') continue
    const bucket = byStem.get(entry.pairStem) ?? []
    bucket.push(entry.idx)
    byStem.set(entry.pairStem, bucket)
  }
  for (const bucket of byStem.values()) {
    if (bucket.length < 2 || bucket.length > 6) continue
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        addEdge(bucket[i], bucket[j], 4, 'companion')
      }
    }
  }

  // 2. Direct relative import edges
  for (const entry of entries) {
    for (const spec of entry.specifiers) {
      const target = resolveChangedTarget(entry.dir, spec, pathIndex)
      if (target >= 0) addEdge(entry.idx, target, 3, 'import')
    }
  }

  // 3. Declared symbol contract edges (bounded to <= 60 files for O(1) latency)
  if (entries.length <= 60) {
    const symbolOwners = new Map()
    for (const entry of entries) {
      for (const sym of entry.declaredSymbols) {
        if (sym.length < 4) continue
        if (symbolOwners.has(sym)) symbolOwners.set(sym, -1)
        else symbolOwners.set(sym, entry.idx)
      }
    }
    const uniqueSymbols = [...symbolOwners.entries()].filter(([, owner]) => owner >= 0)
    if (uniqueSymbols.length > 0) {
      for (const entry of entries) {
        const text = (entry.file.addedSample ?? []).join('\n')
        if (text === '') continue
        for (const [sym, owner] of uniqueSymbols) {
          if (owner !== entry.idx && text.includes(sym) && new RegExp(`\\b${sym.replace(/[$]/g, '\\$&')}\\b`).test(text)) {
            addEdge(owner, entry.idx, 2, 'contract')
          }
        }
      }
    }
  }

  // 4. Same-directory cohesion edges
  const byDir = new Map()
  for (const entry of entries) {
    const bucket = byDir.get(entry.dir) ?? []
    bucket.push(entry.idx)
    byDir.set(entry.dir, bucket)
  }
  for (const bucket of byDir.values()) {
    for (let i = 0; i < bucket.length - 1; i += 1) {
      addEdge(bucket[i], bucket[i + 1], 1, 'directory')
    }
  }

  const edges = [...edgeMap.values()].sort((a, b) => (
    b.weight - a.weight || a.left - b.left || a.right - b.right
  ))

  // Union-Find clustering within token & file count budgets.
  const clusters = entries.map(entry => ({
    ids: [entry.idx],
    tokens: entry.groupTokens,
    reasons: new Set(),
  }))
  const ownerOf = entries.map(entry => entry.idx)

  const tryMerge = (a, b, tokenCap, reason) => {
    const rootA = ownerOf[a]
    const rootB = ownerOf[b]
    if (rootA === rootB) return false
    if (entries[rootA].paged || entries[rootB].paged) return false
    const clusterA = clusters[rootA]
    const clusterB = clusters[rootB]
    if (clusterA.ids.length + clusterB.ids.length > maxFilesPerGroup) return false
    if (clusterA.tokens + clusterB.tokens > tokenCap) return false
    const target = Math.min(rootA, rootB)
    const source = Math.max(rootA, rootB)
    const mergedIds = [...clusters[target].ids, ...clusters[source].ids].sort((x, y) => x - y)
    clusters[target].ids = mergedIds
    clusters[target].tokens += clusters[source].tokens
    for (const r of clusters[source].reasons) clusters[target].reasons.add(r)
    if (reason) clusters[target].reasons.add(reason)
    for (const id of clusters[source].ids) ownerOf[id] = target
    clusters[source].ids = []
    return true
  }

  for (const edge of edges) {
    tryMerge(edge.left, edge.right, maxGroupTokens, edge.reason)
  }

  // Pack remaining tiny singletons sharing the same modulePrefix so small
  // multi-file commits don't fragment into excessive 1-file tool calls.
  const activeRoots = () => clusters
    .map((c, idx) => ({ idx, cluster: c }))
    .filter(item => item.cluster.ids.length > 0 && !entries[item.idx].paged)

  const byModule = new Map()
  for (const { idx } of activeRoots()) {
    const key = entries[idx].modulePrefix
    const list = byModule.get(key) ?? []
    list.push(idx)
    byModule.set(key, list)
  }
  const softCap = Math.floor(maxGroupTokens * 0.85)
  for (const list of byModule.values()) {
    for (let i = 0; i < list.length - 1; i += 1) {
      tryMerge(list[i], list[i + 1], softCap, 'module')
    }
  }

  // Materialize 1-indexed groups in deterministic file order.
  const finalClusters = clusters.filter(c => c.ids.length > 0)
  return finalClusters.map((cluster, index) => {
    const groupEntries = cluster.ids.map(id => entries[id])
    const additions = groupEntries.reduce((sum, e) => sum + e.file.additions, 0)
    const deletions = groupEntries.reduce((sum, e) => sum + e.file.deletions, 0)
    let label
    if (groupEntries.length === 1) {
      label = groupEntries[0].file.path
    } else {
      const dirs = [...new Set(groupEntries.map(e => (e.dir === '.' ? '' : e.dir)).filter(Boolean))]
      const prefix = dirs.length === 1 ? dirs[0] : groupEntries[0].modulePrefix
      const lead = posix.basename(groupEntries[0].file.path)
      label = prefix && prefix !== '.'
        ? `${prefix} (${lead} + ${groupEntries.length - 1})`
        : `${lead} + ${groupEntries.length - 1} related`
    }
    return {
      groupId: index + 1,
      label,
      tokens: cluster.tokens,
      additions,
      deletions,
      reasons: [...cluster.reasons],
      paged: groupEntries.some(e => e.paged),
      files: groupEntries.map(e => ({
        path: e.file.path,
        status: e.file.status,
        renameFrom: e.file.renameFrom || '',
        additions: e.file.additions,
        deletions: e.file.deletions,
        shownHunks: e.shownHunks,
        totalHunks: e.totalHunks,
        paged: e.paged,
        tokens: e.totalTokens,
        symbols: e.file.symbols ?? [],
        diagnostics: e.file.diagnostics ?? [],
        hunks: e.file.hunks,
      })),
    }
  })
}

/** Run async mapper over `items` with bounded concurrency. */
async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/** Sniff `.opencodereview/rule.json` and common AI convention files in the repository. */
async function sniffProjectRules(workspaceRoot, repoRoot) {
  const roots = [workspaceRoot, repoRoot].filter(
    (item, idx, arr) => typeof item === 'string' && item !== '' && arr.findIndex(other => samePath(other, item)) === idx,
  )
  const conventionNames = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md']
  const conventions = []
  let customRules = []

  for (const base of roots) {
    for (const rel of conventionNames) {
      try {
        const st = await stat(resolve(base, rel))
        if (st.isFile() && !conventions.includes(rel)) conventions.push(rel)
      } catch { /* absent */ }
    }
    if (customRules.length === 0) {
      try {
        const raw = await readFile(resolve(base, '.opencodereview', 'rule.json'), 'utf8')
        if (raw.length <= 65_536) {
          const parsed = JSON.parse(raw)
          const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rules) ? parsed.rules : [])
          customRules = list
            .filter(item => item && typeof item === 'object')
            .slice(0, 20)
            .map(item => ({
              name: String(item.name ?? item.title ?? item.id ?? 'rule').slice(0, 80),
              pattern: String(item.pattern ?? item.glob ?? item.paths ?? '*').slice(0, 120),
              content: String(item.content ?? item.prompt ?? item.description ?? '').trim().slice(0, 400),
            }))
            .filter(item => item.content !== '')
        }
      } catch { /* absent or invalid */ }
    }
  }
  return { conventions, customRules }
}

/** Bounded LRU + TTL store for prepared review snapshots. */
export class ReviewSnapshotStore {
  /**
   * @param {{ maxEntries?: number, ttlMs?: number }} [options]
   */
  constructor(options = {}) {
    this.maxEntries = options.maxEntries ?? MAX_SNAPSHOTS
    this.ttlMs = options.ttlMs ?? SNAPSHOT_TTL_MS
    /** @type {Map<string, object>} */
    this.snapshots = new Map()
  }

  #sweep(now = Date.now()) {
    for (const [id, snap] of this.snapshots) {
      if (now - snap.createdAt > this.ttlMs) this.snapshots.delete(id)
    }
    while (this.snapshots.size > this.maxEntries) {
      const oldest = this.snapshots.keys().next().value
      if (oldest === undefined) break
      this.snapshots.delete(oldest)
    }
  }

  save(snapshot) {
    const now = Date.now()
    this.#sweep(now)
    const id = snapshot.snapshotId || `rv-${randomBytes(3).toString('hex')}`
    const record = { ...snapshot, snapshotId: id, createdAt: now }
    this.snapshots.delete(id)
    this.snapshots.set(id, record)
    this.#sweep(now)
    return record
  }

  get(snapshotId) {
    this.#sweep()
    if (typeof snapshotId !== 'string' || snapshotId.trim() === '') return undefined
    const clean = snapshotId.trim()
    if (clean === 'latest') return this.latest()
    const hit = this.snapshots.get(clean)
    if (hit !== undefined) {
      // Refresh LRU position on access.
      this.snapshots.delete(clean)
      this.snapshots.set(clean, hit)
    }
    return hit
  }

  latest(rootHint = '') {
    this.#sweep()
    const items = [...this.snapshots.values()].reverse()
    if (typeof rootHint === 'string' && rootHint.trim() !== '') {
      const matched = items.find(
        item => samePath(item.workspaceRoot, rootHint) || (item.repoRoot && samePath(item.repoRoot, rootHint)),
      )
      if (matched !== undefined) return matched
    }
    return items[0]
  }

  clear() {
    this.snapshots.clear()
  }
}

/** Split a multi-file unified diff (`git show` / `git diff a..b`) into per-file blocks. */
function splitMultiFilePatch(rawPatch) {
  const text = String(rawPatch ?? '').replace(/\r\n/g, '\n')
  if (text.trim() === '') return []
  const blocks = text.split(/^diff --git /m).slice(1)
  return blocks.map((part) => {
    const full = `diff --git ${part}`
    const firstNewline = part.indexOf('\n')
    const header = firstNewline < 0 ? part : part.slice(0, firstNewline)
    const match = /^a\/(.+?) b\/(.+)$/.exec(header)
    const oldPath = match?.[1] ?? ''
    const newPath = match?.[2] ?? header.trim()
    const status = /^new file mode /m.test(part)
      ? 'A'
      : /^deleted file mode /m.test(part)
        ? 'D'
        : /^rename from /m.test(part)
          ? 'R'
          : 'M'
    return {
      path: normalizeRelPath(newPath || oldPath),
      oldPath: normalizeRelPath(oldPath),
      status,
      rawDiff: full,
    }
  })
}

/** Index client-supplied static diagnostics by normalized relative path. */
function indexDiagnostics(diagnostics) {
  const byPath = new Map()
  if (!Array.isArray(diagnostics)) return byPath
  for (const item of diagnostics.slice(0, 200)) {
    if (!item || typeof item !== 'object') continue
    const rel = normalizeRelPath(item.path)
    if (rel === '') continue
    const list = byPath.get(rel.toLowerCase()) ?? []
    if (list.length < 15) {
      list.push({
        line: Number.isFinite(item.line) ? Math.max(1, Math.trunc(item.line)) : 1,
        severity: String(item.severity ?? 'warning').toLowerCase(),
        message: String(item.message ?? '').trim().slice(0, 240),
        source: String(item.source ?? '').trim().slice(0, 40),
      })
    }
    byPath.set(rel.toLowerCase(), list)
  }
  return byPath
}

/**
 * Prepare a complete deterministic review snapshot on the host.
 *
 * @param {{
 *   env: { root: string, workspaceRoot: string, repoRoot: string | null, isRepo: boolean, gitPath?: string },
 *   toRepoPath: (env: any, wsPath: string) => string,
 *   fromRepoPath: (env: any, repoPath: string) => string | null,
 *   store: ReviewSnapshotStore,
 *   mode?: 'workspace' | 'commit' | 'range',
 *   purpose?: 'review' | 'commit_message',
 *   paths?: string[],
 *   commit?: string,
 *   from?: string,
 *   to?: string,
 *   diagnostics?: Array<object>,
 *   toolAvailable?: boolean,
 * }} params
 */
export async function prepareReviewSnapshot(params) {
  const {
    env,
    toRepoPath,
    fromRepoPath,
    store,
    mode = 'workspace',
    purpose = 'review',
    paths = [],
    diagnostics = [],
    toolAvailable = false,
  } = params

  if (!env.isRepo) {
    throw new ApiError('not-a-repo', 'current workspace is not a Git repository', 400)
  }

  const diagByPath = indexDiagnostics(diagnostics)
  const rules = await sniffProjectRules(env.workspaceRoot, env.repoRoot ?? env.root)

  let branch = ''
  let commitMeta = null
  let rangeMeta = null
  /** @type {Array<{ path: string, status: string, renameFrom?: string, rawDiff?: string, untracked?: boolean }>} */
  let rawCandidates = []

  if (mode === 'commit') {
    const hash = String(params.commit ?? '').trim()
    const detail = await commitDetail(env, hash)
    commitMeta = {
      hash: detail.hash,
      shortHash: detail.shortHash,
      subject: detail.subject,
      author: detail.author,
      date: detail.date,
    }
    rawCandidates = splitMultiFilePatch(detail.diff)
      .map((item) => {
        const mapped = fromRepoPath(env, item.path) ?? item.path
        return {
          path: normalizeRelPath(mapped),
          status: item.status,
          renameFrom: item.oldPath !== item.path ? item.oldPath : '',
          rawDiff: item.rawDiff,
        }
      })
  } else if (mode === 'range') {
    const fromRef = assertSafeGitRef(params.from ?? 'main', 'from')
    const toRef = assertSafeGitRef(params.to ?? 'HEAD', 'to')
    const mb = await runGit(env, ['merge-base', fromRef, toRef], { allowFailure: true })
    const baseRef = mb.code === 0 && mb.stdout.trim() !== '' ? mb.stdout.trim() : fromRef
    const patch = await runGit(env, ['diff', '--no-color', '--no-ext-diff', '--unified=3', `${baseRef}..${toRef}`, '--'], { allowFailure: true })
    rangeMeta = { from: fromRef, to: toRef, mergeBase: baseRef.slice(0, 12) }
    rawCandidates = splitMultiFilePatch(patch.stdout).map((item) => {
      const mapped = fromRepoPath(env, item.path) ?? item.path
      return {
        path: normalizeRelPath(mapped),
        status: item.status,
        renameFrom: item.oldPath !== item.path ? item.oldPath : '',
        rawDiff: item.rawDiff,
      }
    })
  } else {
    // Workspace mode: honors explicit CommitPanel selection (`paths`), or falls back to all workspace changes.
    const st = await gitStatus(env, { ignored: false, levels: false, numstat: false })
    branch = st.detached ? 'HEAD' : (st.branch ?? '')
    const hasHead = typeof st.oid === 'string' && st.oid !== ''
    const allEntries = (st.entries ?? [])
      .filter(item => item.ignored !== true && item.ignoredDir !== true)
      .map((item) => {
        const mapped = fromRepoPath(env, item.path)
        if (mapped === null || mapped === '') return null
        const clean = normalizeRelPath(mapped)
        const xy = String(item.xy ?? '  ')
        const deleted = !item.untracked && (xy[0] === 'D' || xy[1] === 'D')
        const added = item.untracked || xy[0] === 'A'
        return {
          path: clean,
          repoPath: item.path,
          untracked: item.untracked === true,
          staged: item.staged === true,
          unstaged: item.unstaged === true,
          status: item.untracked ? '?' : (deleted ? 'D' : (added ? 'A' : 'M')),
          hasHead,
        }
      })
      .filter(Boolean)

    const wantedSet = Array.isArray(paths) && paths.length > 0
      ? new Set(paths.map(p => normalizeRelPath(p).toLowerCase()).filter(Boolean))
      : null

    rawCandidates = wantedSet !== null
      ? allEntries.filter(item => wantedSet.has(item.path.toLowerCase()))
      : allEntries
  }

  const excluded = []
  const deletedFiles = []
  const toInspect = []

  for (const candidate of rawCandidates) {
    const gate = classifyReviewPath(candidate.path, { deleted: candidate.status === 'D' })
    if (gate.excluded) {
      if (gate.reason === 'deleted') deletedFiles.push(candidate.path)
      else excluded.push({ path: candidate.path, reason: gate.reason })
    } else {
      toInspect.push(candidate)
    }
  }

  // Collect & compact diffs in parallel on the Node host.
  const collected = await mapConcurrent(toInspect, COLLECT_CONCURRENCY, async (candidate) => {
    if (typeof candidate.rawDiff === 'string') {
      const parsed = parseAndCompactUnifiedDiff(candidate.rawDiff)
      if (parsed.isBinary) return { excluded: true, path: candidate.path, reason: 'binary' }
      if (parsed.hunks.length === 0) return null
      return {
        excluded: false,
        file: {
          path: candidate.path,
          status: candidate.status,
          renameFrom: parsed.renameFrom || candidate.renameFrom || '',
          additions: parsed.additions,
          deletions: parsed.deletions,
          symbols: parsed.symbols,
          addedSample: parsed.addedSample,
          hunks: parsed.hunks,
          diagnostics: diagByPath.get(candidate.path.toLowerCase()) ?? [],
        },
      }
    }

    // Workspace candidate
    if (candidate.untracked) {
      try {
        const preview = await readFileForPreview(env.workspaceRoot, candidate.path)
        if (preview?.kind !== 'text') {
          return { excluded: true, path: candidate.path, reason: preview?.kind === 'binary' ? 'binary' : 'oversized' }
        }
        const parsed = buildUntrackedDiffModel(preview.content ?? '')
        if (parsed.isBinary) return { excluded: true, path: candidate.path, reason: 'binary' }
        if (parsed.hunks.length === 0) return null
        return {
          excluded: false,
          file: {
            path: candidate.path,
            status: 'A',
            renameFrom: '',
            additions: parsed.additions,
            deletions: 0,
            symbols: parsed.symbols,
            addedSample: parsed.addedSample,
            hunks: parsed.hunks,
            diagnostics: diagByPath.get(candidate.path.toLowerCase()) ?? [],
          },
        }
      } catch {
        return null
      }
    }

    // Tracked workspace modification: prefer `git diff HEAD -- <path>` so staged + unstaged net change is unified.
    let rawPatch = ''
    if (candidate.hasHead) {
      const res = await runGit(
        env,
        ['diff', '--no-color', '--no-ext-diff', '--unified=3', 'HEAD', '--', candidate.repoPath],
        { allowFailure: true },
      )
      rawPatch = res.stdout
    } else {
      rawPatch = await gitDiff(env, candidate.repoPath, candidate.staged && !candidate.unstaged)
    }
    const parsed = parseAndCompactUnifiedDiff(rawPatch)
    if (parsed.isBinary) return { excluded: true, path: candidate.path, reason: 'binary' }
    if (parsed.hunks.length === 0) return null
    return {
      excluded: false,
      file: {
        path: candidate.path,
        status: candidate.status,
        renameFrom: parsed.renameFrom || '',
        additions: parsed.additions,
        deletions: parsed.deletions,
        symbols: parsed.symbols,
        addedSample: parsed.addedSample,
        hunks: parsed.hunks,
        diagnostics: diagByPath.get(candidate.path.toLowerCase()) ?? [],
      },
    }
  })

  const reviewableFiles = []
  for (const item of collected) {
    if (item === null || item === undefined) continue
    if (item.excluded) excluded.push({ path: item.path, reason: item.reason })
    else reviewableFiles.push(item.file)
  }

  const groups = groupReviewFiles(reviewableFiles)
  const totalAdditions = reviewableFiles.reduce((sum, f) => sum + f.additions, 0)
  const totalDeletions = reviewableFiles.reduce((sum, f) => sum + f.deletions, 0)
  const totalTokens = groups.reduce((sum, g) => sum + g.tokens, 0)

  const saved = store.save({
    mode,
    purpose,
    workspaceRoot: env.workspaceRoot,
    repoRoot: env.repoRoot ?? env.root,
    branch,
    commitMeta,
    rangeMeta,
    rules,
    reviewableCount: reviewableFiles.length,
    totalAdditions,
    totalDeletions,
    totalTokens,
    excluded,
    deletedFiles,
    groups,
  })

  // Build compact client response (including fallback payload only when native DSH tool is absent).
  const summary = {
    snapshotId: saved.snapshotId,
    toolAvailable: toolAvailable === true,
    mode: saved.mode,
    purpose: saved.purpose,
    branch: saved.branch,
    commitMeta: saved.commitMeta,
    rangeMeta: saved.rangeMeta,
    reviewableCount: saved.reviewableCount,
    groupCount: saved.groups.length,
    totalAdditions: saved.totalAdditions,
    totalDeletions: saved.totalDeletions,
    totalTokens: saved.totalTokens,
    excluded: saved.excluded,
    deletedFiles: saved.deletedFiles,
    groups: saved.groups.map(g => ({
      groupId: g.groupId,
      label: g.label,
      tokens: g.tokens,
      additions: g.additions,
      deletions: g.deletions,
      paged: g.paged,
      files: g.files.map(f => ({
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        paged: f.paged,
      })),
    })),
  }

  if (!toolAvailable) {
    summary.fallbackText = buildFallbackText(saved)
  }

  return summary
}

/** Build a clean fallback text when `ctx.tools` is unavailable (older hosts / standalone tests). */
function buildFallbackText(snapshot) {
  if (snapshot.purpose === 'commit_message') {
    return renderCommitDigest(snapshot)
  }
  const totalLines = snapshot.totalAdditions + snapshot.totalDeletions
  if (snapshot.reviewableCount > 0 && totalLines <= 80 && snapshot.groups.length === 1 && !snapshot.groups[0].paged) {
    return renderGroupDetail(snapshot, 1)
  }
  return renderOverview(snapshot, { delegationFallback: true })
}

/** Render the structured overview markdown for `action = "overview"`. */
function renderOverview(snapshot, options = {}) {
  const lines = []
  const scopeDesc = snapshot.mode === 'commit' && snapshot.commitMeta
    ? `commit ${snapshot.commitMeta.shortHash} ("${snapshot.commitMeta.subject}")`
    : snapshot.mode === 'range' && snapshot.rangeMeta
      ? `range ${snapshot.rangeMeta.mergeBase}..${snapshot.rangeMeta.to}`
      : `workspace${snapshot.branch ? ` (branch: ${snapshot.branch})` : ''}`

  lines.push(`# IDE Review Snapshot \`${snapshot.snapshotId}\``)
  lines.push(`- Scope: ${scopeDesc}`)
  lines.push(`- Reviewable files: ${snapshot.reviewableCount} (+${snapshot.totalAdditions} / -${snapshot.totalDeletions}) across ${snapshot.groups.length} semantic group(s)`)

  if (snapshot.deletedFiles.length > 0) {
    lines.push(`- Deleted files (${snapshot.deletedFiles.length}, omitted from diff review): ${snapshot.deletedFiles.slice(0, 20).join(', ')}${snapshot.deletedFiles.length > 20 ? ' ...' : ''}`)
  }
  if (snapshot.excluded.length > 0) {
    const byReason = new Map()
    for (const item of snapshot.excluded) {
      const list = byReason.get(item.reason) ?? []
      list.push(item.path)
      byReason.set(item.reason, list)
    }
    for (const [reason, list] of byReason) {
      const shown = reason === 'secret'
        ? `${list.length} credential/secret path(s) redacted`
        : `${list.slice(0, 12).join(', ')}${list.length > 12 ? ` (+${list.length - 12} more)` : ''}`
      lines.push(`- Excluded [${reason}] (${list.length}): ${shown}`)
    }
  }
  if (snapshot.rules?.conventions?.length > 0) {
    lines.push(`- Repository guidelines present: ${snapshot.rules.conventions.join(', ')}`)
  }
  if (snapshot.rules?.customRules?.length > 0) {
    lines.push('- Custom review rules (`.opencodereview/rule.json`):')
    for (const rule of snapshot.rules.customRules) {
      lines.push(`  - [${rule.name} | ${rule.pattern}]: ${rule.content}`)
    }
  }

  const allDiags = snapshot.groups.flatMap(g => g.files.flatMap(f => (f.diagnostics ?? []).map(d => ({ path: f.path, ...d }))))
  if (allDiags.length > 0) {
    lines.push(`- Active IDE static diagnostics (${allDiags.length}):`)
    for (const d of allDiags.slice(0, 15)) {
      lines.push(`  - ${d.path}:${d.line} [${d.severity}] ${d.message}`)
    }
  }

  lines.push('')
  lines.push('## Semantic Review Groups')
  if (snapshot.groups.length === 0) {
    lines.push('No reviewable source hunks remained after deterministic filtering.')
  } else {
    for (const g of snapshot.groups) {
      lines.push(`### Group ${g.groupId}: ${g.label} (~${g.tokens} tokens, +${g.additions}/-${g.deletions})`)
      for (const f of g.files) {
        const paging = f.paged ? ` [paged: ${f.shownHunks}/${f.totalHunks} hunks]` : ''
        lines.push(`- \`${f.path}\` (${f.status}, +${f.additions}/-${f.deletions})${paging}`)
      }
    }
    lines.push('')
    if (options.delegationFallback) {
      lines.push('Inspect each group above using your file/git tools (`git --no-pager diff --no-ext-diff --no-color HEAD -- "<path>"`) before reporting findings.')
    } else {
      lines.push(`Next step: call \`ide_workbench_review\` with \`snapshotId: "${snapshot.snapshotId}"\`, \`action: "group"\`, and \`groupId: 1..${snapshot.groups.length}\` (concurrency-safe: you may fetch groups in parallel).`)
    }
  }
  return lines.join('\n')
}

/** Render compact line-numbered diffs for one semantic group (`action = "group"`). */
function renderGroupDetail(snapshot, groupId) {
  const group = snapshot.groups.find(g => g.groupId === Number(groupId))
  if (group === undefined) {
    throw new ApiError('not-found', `Group ${groupId} does not exist in snapshot ${snapshot.snapshotId} (valid: 1..${snapshot.groups.length})`, 404)
  }
  const blocks = [
    `# Snapshot \`${snapshot.snapshotId}\` — Group ${group.groupId}/${snapshot.groups.length}: ${group.label}`,
    `Line format: \`<newLine> + added\`, \`<newLine>   context\`, \`      - deleted\`. Cite exact \`<newLine>\` numbers in findings.`,
    '',
  ]
  for (const file of group.files) {
    const renameInfo = file.renameFrom ? ` (renamed from ${file.renameFrom})` : ''
    blocks.push(`## ${file.path} [${file.status}, +${file.additions}/-${file.deletions}]${renameInfo}`)
    if (Array.isArray(file.diagnostics) && file.diagnostics.length > 0) {
      blocks.push('Active diagnostics:')
      for (const d of file.diagnostics) {
        blocks.push(`- L${d.line} [${d.severity}] ${d.message}`)
      }
    }
    const visibleHunks = file.hunks.slice(0, file.shownHunks)
    blocks.push('```diff')
    blocks.push(visibleHunks.map(h => h.text).join('\n'))
    blocks.push('```')
    if (file.paged) {
      blocks.push(
        `> [Paged file: showing hunks 1..${file.shownHunks} of ${file.totalHunks}. Call \`ide_workbench_review\` with \`snapshotId: "${snapshot.snapshotId}", action: "file", path: "${file.path}", hunkOffset: ${file.shownHunks}, hunkLimit: 20\` to inspect remaining hunks.]`,
      )
    }
    blocks.push('')
  }
  return blocks.join('\n')
}

/** Render paginated hunks for one specific file (`action = "file"`). */
function renderFileHunks(snapshot, targetPath, hunkOffset = 0, hunkLimit = 20) {
  const clean = normalizeRelPath(targetPath).toLowerCase()
  if (clean === '') throw new ApiError('bad-request', 'path is required when action is "file"', 400)

  const blocked = snapshot.excluded.find(item => item.path.toLowerCase() === clean)
  if (blocked !== undefined) {
    if (blocked.reason === 'secret') {
      throw new ApiError('forbidden', 'credential and secret files are excluded from AI review', 403)
    }
    return `File \`${blocked.path}\` was deterministically excluded from line-by-line review (reason: \`${blocked.reason}\`).`
  }

  let found = null
  for (const g of snapshot.groups) {
    for (const f of g.files) {
      if (f.path.toLowerCase() === clean || posix.basename(f.path).toLowerCase() === clean) {
        found = f
        if (f.path.toLowerCase() === clean) break
      }
    }
    if (found && found.path.toLowerCase() === clean) break
  }
  if (found === null) {
    throw new ApiError('not-found', `File "${targetPath}" is not part of snapshot ${snapshot.snapshotId}`, 404)
  }

  const offset = Math.max(0, Math.trunc(Number(hunkOffset) || 0))
  const limit = Math.min(50, Math.max(1, Math.trunc(Number(hunkLimit) || 20)))
  const slice = found.hunks.slice(offset, offset + limit)
  const nextOffset = offset + slice.length
  const hasMore = nextOffset < found.hunks.length

  const out = [
    `# Snapshot \`${snapshot.snapshotId}\` — File \`${found.path}\` (hunks ${offset + 1}..${nextOffset} of ${found.hunks.length})`,
    '```diff',
    slice.map(h => h.text).join('\n'),
    '```',
  ]
  if (hasMore) {
    out.push(`> More hunks remain. Next call: \`action: "file", path: "${found.path}", hunkOffset: ${nextOffset}, hunkLimit: ${limit}\`.`)
  }
  return out.join('\n')
}

/** Render a bounded high-signal digest across 100% of changed files (`action = "commit_digest"`). */
function renderCommitDigest(snapshot) {
  const lines = [
    `# Commit Change Digest \`${snapshot.snapshotId}\``,
    `- Files changed: ${snapshot.reviewableCount} source file(s) (+${snapshot.totalAdditions}/-${snapshot.totalDeletions})`
      + (snapshot.deletedFiles.length > 0 ? `, ${snapshot.deletedFiles.length} deleted` : '')
      + (snapshot.excluded.length > 0 ? `, ${snapshot.excluded.length} generated/lock/binary` : ''),
    '',
    '## Complete File Manifest',
  ]
  for (const g of snapshot.groups) {
    for (const f of g.files) {
      const symText = f.symbols?.length > 0 ? ` — scopes: ${f.symbols.slice(0, 4).join('; ')}` : ''
      lines.push(`- [${f.status}] \`${f.path}\` (+${f.additions}/-${f.deletions})${symText}`)
    }
  }
  for (const del of snapshot.deletedFiles) {
    lines.push(`- [D] \`${del}\``)
  }
  for (const ex of snapshot.excluded) {
    if (ex.reason !== 'secret') lines.push(`- [${ex.reason}] \`${ex.path}\``)
  }

  lines.push('')
  lines.push('## Key Hunk Excerpts')
  const DIGEST_TOKEN_BUDGET = 3000
  let used = estimateTokens(lines.join('\n'))
  const perFileCharCap = Math.max(450, Math.floor(8500 / Math.max(1, snapshot.reviewableCount)))

  outer:
  for (const g of snapshot.groups) {
    for (const f of g.files) {
      if (used >= DIGEST_TOKEN_BUDGET) break outer
      const combined = f.hunks.slice(0, 2).map(h => h.text).join('\n')
      let excerpt = combined
      if (excerpt.length > perFileCharCap) {
        const cut = excerpt.lastIndexOf('\n', perFileCharCap)
        excerpt = `${excerpt.slice(0, cut > 80 ? cut : perFileCharCap)}\n  ... (${f.totalHunks} hunk(s) total)`
      }
      const block = `### ${f.path}\n\`\`\`diff\n${excerpt}\n\`\`\``
      const cost = estimateTokens(block)
      if (used + cost > DIGEST_TOKEN_BUDGET && used > 800) break outer
      lines.push(block)
      used += cost
    }
  }
  return lines.join('\n')
}

/**
 * Execute a structured read query against `ReviewSnapshotStore`.
 *
 * @param {ReviewSnapshotStore} store
 * @param {{
 *   snapshotId?: string,
 *   action?: 'overview' | 'group' | 'file' | 'commit_digest',
 *   groupId?: number,
 *   path?: string,
 *   hunkOffset?: number,
 *   hunkLimit?: number,
 *   rootHint?: string,
 * }} [query]
 * @returns {string}
 */
export function queryReviewSnapshot(store, query = {}) {
  const id = typeof query.snapshotId === 'string' ? query.snapshotId.trim() : ''
  const snapshot = id !== '' && id !== 'latest'
    ? store.get(id)
    : store.latest(query.rootHint ?? '')

  if (snapshot === undefined) {
    throw new ApiError(
      'snapshot-expired',
      id !== ''
        ? `Review snapshot "${id}" was not found or expired. Re-trigger AI Review from the IDE Workbench Commit/Git panel.`
        : 'No active IDE Workbench review snapshot exists yet. Click "AI Review" in the Commit or Git panel first.',
      404,
    )
  }

  const inferredAction = typeof query.action === 'string' && query.action.trim() !== ''
    ? query.action.trim()
    : (query.groupId !== undefined && query.groupId !== null
        ? 'group'
        : (typeof query.path === 'string' && query.path.trim() !== '' ? 'file' : 'overview'))

  switch (inferredAction) {
    case 'overview':
      return renderOverview(snapshot)
    case 'group':
      return renderGroupDetail(snapshot, query.groupId ?? 1)
    case 'file':
      return renderFileHunks(snapshot, query.path ?? '', query.hunkOffset, query.hunkLimit)
    case 'commit_digest':
      return renderCommitDigest(snapshot)
    default:
      throw new ApiError('bad-request', `Unknown review action "${inferredAction}" (expected overview, group, file, or commit_digest)`, 400)
  }
}
