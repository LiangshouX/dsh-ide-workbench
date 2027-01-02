/**
 * Dual-Source Persistent SQLite Cold Code Index (`SqliteCodeIndex`).
 *
 * Bridges the 80% structural navigation workload (Go to Definition, Find
 * Usages, Hover Signature/Docstring preview, and Project Symbol Completions)
 * out of resident LSP process heaps and onto disk-backed SQLite (< 5 MB RAM,
 * < 5 ms query latency):
 *
 *   1. Source A — Zero-Copy Read-Only `.codegraph/codegraph.db` Bridge:
 *      Reuses existing `@colbymchenry/codegraph` AST `nodes`, `edges`, and
 *      `unresolved_refs` tables when present in the project or workspace root.
 *      Uses ephemeral `{ readOnly: true }` connections with an immediate
 *      400 ms idle release timer so we NEVER pin WAL frames or trigger
 *      CodeGraph's `WalValveAbortError` (#1539).
 *
 *   2. Source B — Built-in Incremental `node:sqlite` Symbol & Import Index:
 *      Maintains `<profile>/dsh-codeintel/sqlite-index/<root-hash>.sqlite`
 *      via incremental `(mtime_ms, size)` delta scans sliced across the event
 *      loop so projects without `.codegraph` still enjoy instant cold
 *      navigation even while LSPs are hibernating (`suspended`), booting, or
 *      not installed.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { profileBase } from './settings-store.js'

const require = createRequire(import.meta.url)

/** @type {typeof import('node:sqlite').DatabaseSync | null | undefined} */
let cachedDatabaseSync

/**
 * Resolve built-in `node:sqlite` (`DatabaseSync`) lazily and safely.
 * @returns {typeof import('node:sqlite').DatabaseSync | null}
 */
export function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync
  try {
    const mod = require('node:sqlite')
    cachedDatabaseSync = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedDatabaseSync = null
  }
  return cachedDatabaseSync
}

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
  '.turbo', '.cache', 'coverage', '.venv', 'venv', 'env', 'conda', 'envs',
  '.pixi', '.tox', '.nox', '.eggs', 'site-packages', 'dist-packages',
  '__pycache__', '.mypy_cache', '.pytest_cache', '.codegraph', '.idea', '.vscode',
  '.gradle', '.mvn', 'cmake-build-debug', 'cmake-build-release', 'Pods', 'DerivedData',
  'vendor', '.offline-stage', '.render-tmp', 'bower_components',
  'logs', 'wandb', 'mlruns', 'datasets', 'checkpoints', 'artifacts',
  'third_party', '3rdparty', 'external', 'tmp', 'temp',
])

const EXTENSION_LANG = new Map([
  ['.ts', 'typescript'],
  ['.tsx', 'tsx'],
  ['.mts', 'typescript'],
  ['.cts', 'typescript'],
  ['.js', 'javascript'],
  ['.jsx', 'jsx'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.py', 'python'],
  ['.pyi', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.java', 'java'],
  ['.c', 'c'],
  ['.h', 'c'],
  ['.cpp', 'cpp'],
  ['.cc', 'cpp'],
  ['.cxx', 'cpp'],
  ['.hpp', 'cpp'],
  ['.hxx', 'cpp'],
])

const MAX_INDEXED_FILES = 2500
const MAX_VISITED_ENTRIES = 25_000
const MAX_SCAN_DEPTH = 12
const MAX_REF_SCAN_MS = 1200
const MAX_FILE_BYTES = 512 * 1024
const SYNC_SLICE_FILES = 35
const SYNC_TTL_MS = 12_000
const EPHEMERAL_CLOSE_MS = 400
const CODEGRAPH_WALK_UP_LEVELS = 3

/**
 * Normalize a relative path to forward slashes.
 * @param {string} relPath
 * @returns {string}
 */
function toPosix(relPath) {
  return String(relPath ?? '').split(sep).join('/').replace(/^\/+/, '')
}

/**
 * Normalize a filesystem path key for case-insensitive Windows comparisons.
 * @param {string} targetPath
 * @returns {string}
 */
function normKey(targetPath) {
  const resolved = resolve(String(targetPath ?? ''))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Check whether `candidate` stays inside `boundaryRoot` (or equals it).
 * @param {string} candidate
 * @param {string} boundaryRoot
 * @returns {boolean}
 */
function isInsideRoot(candidate, boundaryRoot) {
  if (!candidate || !boundaryRoot) return false
  const rel = relative(resolve(boundaryRoot), resolve(candidate))
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Locate the nearest `.codegraph/codegraph.db` starting from `startDir` up to
 * `CODEGRAPH_WALK_UP_LEVELS` ancestor directories.
 * @param {string} root
 * @param {string} [filePath]
 * @returns {{ dbPath: string, cgRoot: string } | null}
 */
export function findCodeGraphDb(root, filePath = '') {
  const candidates = []
  if (typeof filePath === 'string' && filePath.trim() !== '') {
    const absFile = isAbsolute(filePath) ? filePath : resolve(root, filePath)
    if (isInsideRoot(absFile, root)) candidates.push(dirname(absFile))
  }
  if (typeof root === 'string' && root.trim() !== '') {
    candidates.push(resolve(root))
  }
  const seen = new Set()
  for (const start of candidates) {
    let current = start
    for (let depth = 0; depth <= CODEGRAPH_WALK_UP_LEVELS; depth += 1) {
      const key = normKey(current)
      if (!seen.has(key)) {
        seen.add(key)
        const dbPath = join(current, '.codegraph', 'codegraph.db')
        if (existsSync(dbPath)) {
          return { dbPath, cgRoot: current }
        }
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return null
}

/**
 * Read a single 1-indexed line (and optional surrounding header lines) safely.
 * @param {string} absPath
 * @param {number} line1
 * @returns {string}
 */
function readLinePreview(absPath, line1) {
  return readContextPreview(absPath, line1).preview
}

/**
 * Read a 1-indexed target line plus up to 2 surrounding lines above and below
 * for rich multi-line preview blocks in the Usages popup.
 * @param {string} absPath
 * @param {number} line1
 * @returns {{ preview: string, before: string[], after: string[] }}
 */
function readContextPreview(absPath, line1) {
  try {
    const stat = statSync(absPath)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES * 2) {
      return { preview: '', before: [], after: [] }
    }
    const content = readFileSync(absPath, 'utf8')
    const lines = content.split(/\r?\n/)
    const idx = Math.max(0, Math.min(lines.length - 1, (Number(line1) || 1) - 1))
    const before = lines.slice(Math.max(0, idx - 2), idx)
    const after = lines.slice(idx + 1, Math.min(lines.length, idx + 3))
    return {
      preview: lines[idx] ?? '',
      before,
      after,
    }
  } catch {
    return { preview: '', before: [], after: [] }
  }
}

/**
 * Extract leading comment docstring immediately above `lineIndex` (0-indexed).
 * @param {string[]} lines
 * @param {number} lineIndex
 * @param {string} lang
 * @returns {string}
 */
function extractLeadingDoc(lines, lineIndex, lang) {
  if (lang === 'python') {
    // Python docstrings live right BELOW `def` / `class`.
    let below = lineIndex + 1
    while (below < lines.length && lines[below].trim() === '' && below - lineIndex <= 2) below += 1
    const first = (lines[below] ?? '').trim()
    const quote = first.startsWith('"""') ? '"""' : (first.startsWith("'''") ? "'''" : '')
    if (quote !== '') {
      const rest = first.slice(3)
      if (rest.includes(quote)) return rest.slice(0, rest.indexOf(quote)).trim()
      const docLines = [rest]
      for (let k = below + 1; k < Math.min(lines.length, below + 18); k += 1) {
        const raw = lines[k]
        const endIdx = raw.indexOf(quote)
        if (endIdx >= 0) {
          docLines.push(raw.slice(0, endIdx))
          break
        }
        docLines.push(raw)
      }
      return docLines.map(item => item.trim()).filter(Boolean).join('\n').slice(0, 600)
    }
  }

  const collected = []
  let idx = lineIndex - 1
  while (idx >= 0 && lines[idx].trim() === '' && lineIndex - idx <= 2) idx -= 1
  if (idx < 0) return ''

  // Block JSDoc `/** ... */` or line comments `//`, `///`, `#`.
  const trimmedEnd = lines[idx].trim()
  if (trimmedEnd.endsWith('*/')) {
    for (let k = idx; k >= Math.max(0, idx - 24); k -= 1) {
      const line = lines[k].trim()
      const cleaned = line
        .replace(/^\/\*\*?/, '')
        .replace(/\*\/$/, '')
        .replace(/^\*\s?/, '')
        .trim()
      if (cleaned) collected.unshift(cleaned)
      if (line.startsWith('/*')) break
    }
    return collected.join('\n').slice(0, 600)
  }

  for (let k = idx; k >= Math.max(0, idx - 12); k -= 1) {
    const line = lines[k].trim()
    if (line.startsWith('///') || line.startsWith('//')) {
      collected.unshift(line.replace(/^\/\/\/?\s?/, ''))
    } else if (lang === 'python' && line.startsWith('#')) {
      collected.unshift(line.replace(/^#\s?/, ''))
    } else {
      break
    }
  }
  return collected.join('\n').slice(0, 600)
}

/**
 * Clean declaration line into a compact signature preview.
 * @param {string} rawLine
 * @returns {string}
 */
function cleanSignature(rawLine) {
  return String(rawLine ?? '')
    .trim()
    .replace(/\s*\{\s*$/, '')
    .replace(/\s*:\s*$/, ':')
    .slice(0, 240)
}

const JS_STOP_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'typeof', 'delete',
  'void', 'throw', 'else', 'try', 'finally', 'import', 'export', 'default',
  'from', 'as', 'case', 'break', 'continue', 'super',
])

/**
 * Lightweight multi-language structural symbol & import extractor.
 * @param {string} content
 * @param {string} lang
 * @returns {{ symbols: Array<object>, imports: Array<object> }}
 */
export function extractFileStructure(content, lang) {
  const symbols = []
  const imports = []
  const lines = String(content ?? '').split(/\r?\n/)

  const pushSymbol = (name, kind, lineIdx, col, rawLine, exported = false, container = '') => {
    if (!name || name.length < 2 || JS_STOP_KEYWORDS.has(name)) return
    const cleanContainer = typeof container === 'string' ? container.trim() : ''
    symbols.push({
      name,
      nameLower: name.toLowerCase(),
      kind,
      line: lineIdx + 1,
      col: Math.max(0, col),
      signature: cleanSignature(rawLine),
      docstring: extractLeadingDoc(lines, lineIdx, lang),
      exported: exported ? 1 : 0,
      container: cleanContainer,
      containerLower: cleanContainer.toLowerCase(),
    })
  }

  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx') {
    let currentContainer = ''
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      if (raw.length > 1000) continue
      const trimmed = raw.trim()
      if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('*')) continue
      if (/^\}/.test(raw)) {
        currentContainer = ''
        continue
      }

      // Imports: `import foo, { bar as baz } from './mod'`
      const importMatch = trimmed.match(/^import\s+(?:type\s+)?(.+?)\s+from\s+['"]([^'"]+)['"]/)
      if (importMatch) {
        const clause = importMatch[1]
        const spec = importMatch[2]
        const braceMatch = clause.match(/\{([^}]+)\}/)
        if (braceMatch) {
          for (const part of braceMatch[1].split(',')) {
            const tokens = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)
            const local = (tokens[1] ?? tokens[0] ?? '').trim()
            if (/^[A-Za-z_$][\w$]*$/.test(local)) {
              imports.push({ symbol: local, fromSpec: spec, line: i + 1 })
            }
          }
        }
        const defaultPart = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim()
        if (/^[A-Za-z_$][\w$]*$/.test(defaultPart)) {
          imports.push({ symbol: defaultPart, fromSpec: spec, line: i + 1 })
        }
        continue
      }

      const isExported = /^export\s+/.test(trimmed)
      let match = raw.match(/^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|interface|enum|namespace)\s+([A-Za-z_$][\w$]*)/)
      if (match) {
        currentContainer = match[3]
        pushSymbol(match[3], match[2], i, raw.indexOf(match[3]), raw, isExported)
        continue
      }
      match = raw.match(/^(\s*)(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<|=)/)
      if (match) {
        if (match[1].length === 0) currentContainer = ''
        pushSymbol(match[2], 'type_alias', i, raw.indexOf(match[2]), raw, isExported)
        continue
      }
      match = raw.match(/^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/)
      if (match) {
        if (match[1].length === 0) currentContainer = ''
        pushSymbol(match[2], 'function', i, raw.indexOf(match[2]), raw, isExported)
        continue
      }
      match = raw.match(/^(\s*)(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]{1,120})?=\s*(?:async\s*)?(?:\([^)]{0,200}\)|[A-Za-z_$][\w$]*)\s*=>/)
      if (match) {
        if (match[1].length === 0) currentContainer = ''
        pushSymbol(match[3], 'function', i, raw.indexOf(match[3]), raw, isExported)
        continue
      }
      match = raw.match(/^(\s*)(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::|=)/)
      if (match && (isExported || match[1].length === 0)) {
        if (match[1].length === 0) currentContainer = ''
        pushSymbol(match[3], match[2] === 'const' ? 'constant' : 'variable', i, raw.indexOf(match[3]), raw, isExported)
        continue
      }
      // Class / interface method or arrow method (indented 2..12 spaces)
      match = raw.match(/^(\s{2,12})(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|abstract\s+|async\s+|get\s+|set\s+)*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]{1,100}>)?\s*\([^;]*?(?:\{\s*$|;\s*$)/)
      if (match && match[2] !== 'constructor') {
        pushSymbol(match[2].replace(/^#/, ''), 'method', i, raw.indexOf(match[2]), raw, false, currentContainer)
        continue
      }
      if (currentContainer !== '') {
        match = raw.match(/^(\s{2,12})(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+)+(#?[A-Za-z_$][\w$]*)\s*(?:\??:\s*[^=;]+|=\s*[^;]+)/)
        if (match) {
          pushSymbol(match[2].replace(/^#/, ''), 'property', i, raw.indexOf(match[2]), raw, false, currentContainer)
        }
      }
    }
  } else if (lang === 'python') {
    let currentContainer = ''
    let containerIndent = -1
    const seenProps = new Set()
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      if (raw.length > 1000) continue
      const trimmed = raw.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const indent = raw.length - raw.trimStart().length
      if (currentContainer !== '' && indent <= containerIndent && !trimmed.startsWith('@')) {
        currentContainer = ''
        containerIndent = -1
      }

      const fromImport = trimmed.match(/^from\s+([.\w]+)\s+import\s+(.+)$/)
      if (fromImport) {
        const spec = fromImport[1]
        const names = fromImport[2].replace(/[()]/g, '')
        for (const part of names.split(',')) {
          const tokens = part.trim().split(/\s+as\s+/)
          const local = (tokens[1] ?? tokens[0] ?? '').trim()
          if (/^[A-Za-z_]\w*$/.test(local)) imports.push({ symbol: local, fromSpec: spec, line: i + 1 })
        }
        continue
      }
      let match = raw.match(/^(\s*)class\s+([A-Za-z_]\w*)\b/)
      if (match) {
        currentContainer = match[2]
        containerIndent = match[1].length
        seenProps.clear()
        pushSymbol(match[2], 'class', i, raw.indexOf(match[2]), raw, match[1].length === 0 && !match[2].startsWith('_'))
        continue
      }
      match = raw.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/)
      if (match) {
        const topLevel = match[1].length === 0
        pushSymbol(
          match[2],
          topLevel ? 'function' : 'method',
          i,
          raw.indexOf(match[2]),
          raw,
          topLevel && !match[2].startsWith('_'),
          topLevel ? '' : currentContainer,
        )
        continue
      }
      if (currentContainer !== '') {
        const selfAttr = trimmed.match(/^self\.([A-Za-z_]\w*)\s*(?::[^=]+)?=/)
        if (selfAttr && !seenProps.has(selfAttr[1])) {
          seenProps.add(selfAttr[1])
          pushSymbol(selfAttr[1], 'property', i, raw.indexOf(selfAttr[1]), raw, false, currentContainer)
          continue
        }
        if (indent === containerIndent + 4 || indent === containerIndent + 2) {
          const clsAttr = trimmed.match(/^([A-Za-z_]\w*)\s*(?::\s*[^=]+)?=/)
          if (clsAttr && !seenProps.has(clsAttr[1])) {
            seenProps.add(clsAttr[1])
            pushSymbol(clsAttr[1], 'property', i, raw.indexOf(clsAttr[1]), raw, false, currentContainer)
            continue
          }
        }
      }
      match = raw.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=]{1,120})?=\s*/)
      if (match) {
        pushSymbol(match[1], match[1] === match[1].toUpperCase() ? 'constant' : 'variable', i, 0, raw, !match[1].startsWith('_'))
      }
    }
  } else if (lang === 'go') {
    let currentStruct = ''
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      if (raw.length > 1000) continue
      if (/^\}/.test(raw)) { currentStruct = ''; continue }
      let match = raw.match(/^func\s+(?:\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)\s*[([[]/)
      if (match) {
        const recv = match[1] ?? ''
        const fnName = match[2]
        pushSymbol(fnName, recv ? 'method' : 'function', i, raw.indexOf(fnName), raw, /^[A-Z]/.test(fnName), recv)
        continue
      }
      match = raw.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/)
      if (match) {
        currentStruct = match[1]
        pushSymbol(match[1], match[2], i, raw.indexOf(match[1]), raw, /^[A-Z]/.test(match[1]))
        continue
      }
      match = raw.match(/^type\s+([A-Za-z_]\w*)\b/)
      if (match) {
        pushSymbol(match[1], 'type_alias', i, raw.indexOf(match[1]), raw, /^[A-Z]/.test(match[1]))
        continue
      }
      if (currentStruct !== '') {
        match = raw.match(/^\s+([A-Za-z_]\w*)\s+[A-Za-z_*\[\]]/)
        if (match) {
          pushSymbol(match[1], 'field', i, raw.indexOf(match[1]), raw, /^[A-Z]/.test(match[1]), currentStruct)
        }
      }
    }
  } else if (lang === 'rust') {
    let currentImpl = ''
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      if (raw.length > 1000) continue
      if (/^\}/.test(raw)) { currentImpl = ''; continue }
      const implMatch = raw.match(/^\s*impl(?:\s*<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_]\w*)/)
      if (implMatch) {
        currentImpl = implMatch[1]
        continue
      }
      const isPub = /^\s*pub\b/.test(raw)
      let match = raw.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/)
      if (match) {
        pushSymbol(match[1], currentImpl ? 'method' : 'function', i, raw.indexOf(match[1]), raw, isPub, currentImpl)
        continue
      }
      match = raw.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type|mod|const)\s+([A-Za-z_]\w*)/)
      if (match) {
        const kindMap = { struct: 'struct', enum: 'enum', trait: 'trait', type: 'type_alias', mod: 'module', const: 'constant' }
        if (match[1] === 'struct' || match[1] === 'trait') currentImpl = match[2]
        pushSymbol(match[2], kindMap[match[1]] ?? 'class', i, raw.indexOf(match[2]), raw, isPub)
      }
    }
  } else if (lang === 'java' || lang === 'c' || lang === 'cpp') {
    let currentContainer = ''
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      if (raw.length > 1000) continue
      const trimmed = raw.trim()
      if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
      if (/^\}/.test(raw)) {
        currentContainer = ''
        continue
      }
      if (lang === 'java') {
        const imp = trimmed.match(/^import\s+(?:static\s+)?([A-Za-z_][\w.]*)\.([A-Za-z_]\w*)\s*;/)
        if (imp) {
          imports.push({ symbol: imp[2], fromSpec: `${imp[1]}.${imp[2]}`, line: i + 1 })
          continue
        }
      }
      let match = raw.match(/^\s*(?:public\s+|protected\s+|private\s+|abstract\s+|final\s+|static\s+)*(class|interface|enum|struct|record)\s+([A-Za-z_]\w*)/)
      if (match) {
        currentContainer = match[2]
        pushSymbol(match[2], match[1] === 'record' ? 'class' : match[1], i, raw.indexOf(match[2]), raw, true)
        continue
      }
      match = raw.match(/^\s*(?:@[A-Za-z_]\w*(?:\([^)]*\))?\s+)*(?:public\s+|protected\s+|private\s+|static\s+|final\s+|abstract\s+|synchronized\s+|native\s+|default\s+|virtual\s+|inline\s+|constexpr\s+)*(?:<[^>]{1,100}>\s+)?[A-Za-z_][\w:<>,.\[\]\s*&?]{0,120}\s+([A-Za-z_]\w*)\s*\([^;]*?(?:\{\s*$|throws\s+[A-Za-z_]|\)\s*$)/)
      if (match && !JS_STOP_KEYWORDS.has(match[1])) {
        pushSymbol(match[1], (lang === 'java' || currentContainer !== '') ? 'method' : 'function', i, raw.indexOf(match[1]), raw, true, currentContainer)
        continue
      }
      if (currentContainer !== '') {
        match = raw.match(/^\s*(?:public\s+|protected\s+|private\s+|static\s+|final\s+|volatile\s+|transient\s+|constexpr\s+|const\s+)+[A-Za-z_][\w:<>,.\[\]\s*&?]{0,120}\s+([A-Za-z_]\w*)\s*(?:=|;)/)
        if (match && !JS_STOP_KEYWORDS.has(match[1])) {
          const isConst = /\bstatic\b/.test(raw) && /\bfinal\b/.test(raw)
          pushSymbol(match[1], isConst ? 'constant' : 'field', i, raw.indexOf(match[1]), raw, !/\bprivate\b/.test(raw), currentContainer)
        }
      }
    }
  }

  return { symbols, imports }
}

/**
 * Walk `rootDir` breadth-first up to `MAX_INDEXED_FILES` supported source files
 * and `MAX_VISITED_ENTRIES` total directory entries so shallow top-level source
 * packages across multi-project workspace roots are indexed evenly without
 * stalling the host main thread on 100k+ dataset/virtualenv files.
 * @param {string} rootDir
 * @returns {Array<{ absPath: string, relPath: string, lang: string, mtimeMs: number, size: number }>}
 */
export function scanWorkspaceFiles(rootDir, maxFiles = MAX_INDEXED_FILES) {
  const results = []
  const absRoot = resolve(rootDir)
  const rootIsGitRepo = existsSync(join(absRoot, '.git'))
  const queue = [{ dir: absRoot, depth: 0 }]
  let head = 0
  let visitedEntries = 0
  while (head < queue.length && results.length < maxFiles && visitedEntries < MAX_VISITED_ENTRIES) {
    const { dir, depth } = queue[head++]
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    // Inside a git repository, skip embedded nested `.git` sub-repositories
    // (such as fixture/benchmark repos) just like `git ls-files` does.
    if (rootIsGitRepo && depth > 0 && entries.some(e => e.name === '.git')) {
      continue
    }
    for (const entry of entries) {
      visitedEntries += 1
      if (results.length >= maxFiles || visitedEntries >= MAX_VISITED_ENTRIES) break
      const name = entry.name
      if (entry.isDirectory()) {
        if (depth >= MAX_SCAN_DEPTH || IGNORED_DIRS.has(name) || name.startsWith('.')) continue
        queue.push({ dir: join(dir, name), depth: depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      const lang = EXTENSION_LANG.get(extname(name).toLowerCase())
      if (!lang) continue
      const absPath = join(dir, name)
      let st
      try {
        st = statSync(absPath)
      } catch {
        continue
      }
      if (st.size <= 0 || st.size > MAX_FILE_BYTES) continue
      results.push({
        absPath,
        relPath: toPosix(relative(rootDir, absPath)),
        lang,
        mtimeMs: Math.trunc(st.mtimeMs),
        size: st.size,
      })
    }
  }
  return results
}

/**
 * Map CodeGraph / native symbol `kind` to LSP CompletionItemKind (1..25).
 * @param {string} kind
 * @returns {number}
 */
function completionKindNumber(kind) {
  switch (kind) {
    case 'method': return 2
    case 'function': return 3
    case 'field':
    case 'property': return 5
    case 'variable':
    case 'parameter': return 6
    case 'class':
    case 'component': return 7
    case 'interface':
    case 'trait':
    case 'protocol': return 8
    case 'module':
    case 'namespace': return 9
    case 'enum': return 13
    case 'enum_member': return 20
    case 'constant': return 21
    case 'struct': return 22
    case 'type_alias':
    case 'union': return 25
    default: return 6
  }
}

export class SqliteCodeIndex {
  /** @type {Map<string, { db: any, timer: any }>} */
  #ephemeralCg = new Map()

  /** @type {Map<string, { db: any, dbFile: string, lastSyncAt: number, syncing: Promise<void> | null, fileCount: number, symbolCount: number }>} */
  #nativeStores = new Map()

  /** @type {boolean} */
  #closed = false

  /**
   * Whether `node:sqlite` is available in this Node / Electron runtime.
   * @returns {boolean}
   */
  isAvailable() {
    return loadDatabaseSync() !== null
  }

  /**
   * Directory on disk where native SQLite index caches live.
   * @returns {string}
   */
  cacheDir() {
    return join(profileBase(), 'dsh-codeintel', 'sqlite-index')
  }

  /**
   * Run a short-lived read-only query against `.codegraph/codegraph.db` and
   * arm an immediate 400 ms idle close timer so WAL checkpoints are never
   * pinned (`wal-valve.d.ts` #1539).
   * @template T
   * @param {string} dbPath
   * @param {(db: any) => T} callback
   * @returns {T | null}
   */
  #withCodeGraphDb(dbPath, callback) {
    if (this.#closed) return null
    const DatabaseSync = loadDatabaseSync()
    if (DatabaseSync === null) return null
    const key = normKey(dbPath)
    let slot = this.#ephemeralCg.get(key)
    if (!slot) {
      let db
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 250; PRAGMA query_only = ON;')
      } catch {
        return null
      }
      slot = { db, timer: null }
      this.#ephemeralCg.set(key, slot)
    }
    if (slot.timer !== null) clearTimeout(slot.timer)
    slot.timer = setTimeout(() => {
      this.#ephemeralCg.delete(key)
      try { slot.db.close() } catch { /* ignore */ }
    }, EPHEMERAL_CLOSE_MS)
    slot.timer.unref?.()

    try {
      return callback(slot.db)
    } catch {
      if (slot.timer !== null) clearTimeout(slot.timer)
      this.#ephemeralCg.delete(key)
      try { slot.db.close() } catch { /* ignore */ }
      return null
    }
  }

  /**
   * Open or initialize the native `<profile>/dsh-codeintel/sqlite-index/<hash>.sqlite` DB.
   * @param {string} root
   * @returns {object | null}
   */
  #openNativeStore(root) {
    if (this.#closed) return null
    const DatabaseSync = loadDatabaseSync()
    if (DatabaseSync === null) return null
    const absRoot = resolve(root)
    const key = normKey(absRoot)
    let slot = this.#nativeStores.get(key)
    if (slot) return slot

    const dir = this.cacheDir()
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      return null
    }
    const hash = createHash('sha1').update(key).digest('hex').slice(0, 16)
    const dbFile = join(dir, `${hash}-v2.sqlite`)
    let db
    try {
      db = new DatabaseSync(dbFile)
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 1500;
        CREATE TABLE IF NOT EXISTS files (
          rel_path TEXT PRIMARY KEY,
          mtime_ms INTEGER NOT NULL,
          size INTEGER NOT NULL,
          lang TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS symbols (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          name_lower TEXT NOT NULL,
          kind TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          line INTEGER NOT NULL,
          col INTEGER NOT NULL,
          signature TEXT,
          docstring TEXT,
          exported INTEGER NOT NULL DEFAULT 0,
          container TEXT NOT NULL DEFAULT '',
          container_lower TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
        CREATE INDEX IF NOT EXISTS idx_symbols_lower ON symbols(name_lower);
        CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(rel_path);
        CREATE INDEX IF NOT EXISTS idx_symbols_container ON symbols(container_lower, name_lower);
        CREATE TABLE IF NOT EXISTS imports (
          rel_path TEXT NOT NULL,
          symbol TEXT NOT NULL,
          from_spec TEXT NOT NULL,
          line INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_imports_file_sym ON imports(rel_path, symbol);
        CREATE INDEX IF NOT EXISTS idx_imports_sym ON imports(symbol);
      `)
      try { db.exec("ALTER TABLE symbols ADD COLUMN container TEXT NOT NULL DEFAULT ''") } catch { /* already exists */ }
      try { db.exec("ALTER TABLE symbols ADD COLUMN container_lower TEXT NOT NULL DEFAULT ''") } catch { /* already exists */ }
    } catch {
      try { db?.close() } catch { /* ignore */ }
      return null
    }

    let fileCount = 0
    let symbolCount = 0
    try {
      fileCount = Number(db.prepare('SELECT COUNT(*) AS c FROM files').get()?.c ?? 0)
      symbolCount = Number(db.prepare('SELECT COUNT(*) AS c FROM symbols').get()?.c ?? 0)
    } catch { /* ignore */ }

    slot = {
      root: absRoot,
      db,
      dbFile,
      lastSyncAt: 0,
      syncing: null,
      abortGen: 0,
      fileCount,
      symbolCount,
    }
    this.#nativeStores.set(key, slot)
    return slot
  }

  /**
   * Ensure the native SQLite index for `root` is synced incrementally.
   * If the store already holds symbols, triggers background refresh and returns
   * immediately so queries stay sub-5ms; on cold first open, awaits the initial
   * fast scan.
   * @param {string} root
   * @param {{ awaitInitial?: boolean }} [options]
   * @returns {Promise<object | null>}
   */
  async ensureNativeSynced(root, { awaitInitial = true } = {}) {
    const slot = this.#openNativeStore(root)
    if (slot === null) return null
    const now = Date.now()
    if (slot.syncing !== null) {
      if (awaitInitial && slot.fileCount === 0) await slot.syncing
      return slot
    }
    if (slot.lastSyncAt > 0 && now - slot.lastSyncAt < SYNC_TTL_MS) {
      return slot
    }
    const gen = slot.abortGen
    const run = this.#syncNativeIncremental(slot, gen).finally(() => {
      if (slot.syncing === run) slot.syncing = null
    })
    slot.syncing = run
    if (awaitInitial && slot.fileCount === 0) {
      await run
    }
    return slot
  }

  /**
   * Immediately abort any in-flight native SQLite incremental sync for `root`
   * (or sub-projects inside `root`).
   * @param {string} [root]
   */
  cancel(root = '') {
    if (!root) {
      for (const slot of this.#nativeStores.values()) {
        slot.abortGen = (slot.abortGen ?? 0) + 1
      }
      return
    }
    const target = resolve(root)
    for (const slot of this.#nativeStores.values()) {
      if (isInsideRoot(slot.root, target) || isInsideRoot(target, slot.root)) {
        slot.abortGen = (slot.abortGen ?? 0) + 1
      }
    }
  }

  /**
   * Incremental `(mtime_ms, size)` delta sync sliced across the event loop.
   * @param {object} slot
   * @param {number} [gen]
   */
  async #syncNativeIncremental(slot, gen = slot.abortGen) {
    const aborted = () => this.#closed || slot.abortGen !== gen
    if (aborted()) return
    const { db, root } = slot
    const scanned = scanWorkspaceFiles(root)
    if (aborted()) return
    let existingRows = []
    try {
      existingRows = db.prepare('SELECT rel_path, mtime_ms, size FROM files').all()
    } catch {
      return
    }
    const existingMap = new Map()
    for (const row of existingRows) {
      existingMap.set(row.rel_path, { mtimeMs: Number(row.mtime_ms), size: Number(row.size) })
    }

    const seenPaths = new Set()
    const dirty = []
    for (const file of scanned) {
      seenPaths.add(file.relPath)
      const prev = existingMap.get(file.relPath)
      if (!prev || prev.mtimeMs !== file.mtimeMs || prev.size !== file.size) {
        dirty.push(file)
      }
    }
    const removed = []
    for (const relPath of existingMap.keys()) {
      if (!seenPaths.has(relPath)) removed.push(relPath)
    }

    if (removed.length === 0 && dirty.length === 0) {
      slot.lastSyncAt = Date.now()
      return
    }

    const deleteFileStmt = db.prepare('DELETE FROM files WHERE rel_path = ?')
    const deleteSymStmt = db.prepare('DELETE FROM symbols WHERE rel_path = ?')
    const deleteImpStmt = db.prepare('DELETE FROM imports WHERE rel_path = ?')
    const upsertFileStmt = db.prepare('INSERT OR REPLACE INTO files (rel_path, mtime_ms, size, lang) VALUES (?, ?, ?, ?)')
    const insertSymStmt = db.prepare(
      'INSERT INTO symbols (name, name_lower, kind, rel_path, line, col, signature, docstring, exported, container, container_lower) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    const insertImpStmt = db.prepare('INSERT INTO imports (rel_path, symbol, from_spec, line) VALUES (?, ?, ?, ?)')

    if (removed.length > 0 && !aborted()) {
      try {
        db.exec('BEGIN IMMEDIATE')
        for (const relPath of removed) {
          deleteFileStmt.run(relPath)
          deleteSymStmt.run(relPath)
          deleteImpStmt.run(relPath)
        }
        db.exec('COMMIT')
      } catch {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
      }
    }

    for (let offset = 0; offset < dirty.length; offset += SYNC_SLICE_FILES) {
      if (aborted()) return
      const slice = dirty.slice(offset, offset + SYNC_SLICE_FILES)
      const parsedBatch = []
      for (const item of slice) {
        if (aborted()) return
        try {
          const content = readFileSync(item.absPath, 'utf8')
          const extracted = extractFileStructure(content, item.lang)
          parsedBatch.push({ item, extracted })
        } catch {
          // Skip unreadable files cleanly.
        }
      }
      if (aborted()) return
      try {
        db.exec('BEGIN IMMEDIATE')
        for (const { item, extracted } of parsedBatch) {
          deleteSymStmt.run(item.relPath)
          deleteImpStmt.run(item.relPath)
          upsertFileStmt.run(item.relPath, item.mtimeMs, item.size, item.lang)
          for (const sym of extracted.symbols) {
            insertSymStmt.run(
              sym.name,
              sym.nameLower,
              sym.kind,
              item.relPath,
              sym.line,
              sym.col,
              sym.signature || null,
              sym.docstring || null,
              sym.exported,
              sym.container || '',
              sym.containerLower || '',
            )
          }
          for (const imp of extracted.imports) {
            insertImpStmt.run(item.relPath, imp.symbol, imp.fromSpec, imp.line)
          }
        }
        db.exec('COMMIT')
      } catch {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
      }
      if (offset + SYNC_SLICE_FILES < dirty.length) {
        await new Promise(resolveSlice => setImmediate(resolveSlice))
      }
    }

    if (!aborted()) {
      try {
        slot.fileCount = Number(db.prepare('SELECT COUNT(*) AS c FROM files').get()?.c ?? 0)
        slot.symbolCount = Number(db.prepare('SELECT COUNT(*) AS c FROM symbols').get()?.c ?? 0)
      } catch { /* ignore */ }
      slot.lastSyncAt = Date.now()
    }
  }

  /**
   * Status snapshot of the SQLite cold index for `root`.
   * @param {{ root: string, filePath?: string }} params
   */
  async status({ root, filePath = '' }) {
    if (!this.isAvailable() || !root) {
      return { available: false, backend: 'none', fileCount: 0, symbolCount: 0 }
    }
    const cg = findCodeGraphDb(root, filePath)
    if (cg !== null) {
      const stats = this.#withCodeGraphDb(cg.dbPath, (db) => {
        const files = Number(db.prepare('SELECT COUNT(*) AS c FROM files').get()?.c ?? 0)
        const symbols = Number(db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE kind != 'file'").get()?.c ?? 0)
        return { files, symbols }
      })
      if (stats !== null) {
        return {
          available: true,
          backend: 'codegraph',
          dbPath: cg.dbPath,
          fileCount: stats.files,
          symbolCount: stats.symbols,
        }
      }
    }
    const slot = await this.ensureNativeSynced(root, { awaitInitial: false })
    if (slot === null) {
      return { available: false, backend: 'none', fileCount: 0, symbolCount: 0 }
    }
    return {
      available: true,
      backend: 'native-sqlite',
      dbPath: slot.dbFile,
      syncing: slot.syncing !== null,
      fileCount: slot.fileCount,
      symbolCount: slot.symbolCount,
    }
  }

  /**
   * Resolve symbol definition(s) from CodeGraph or Native SQLite.
   * @param {{ root: string, filePath?: string, symbol: string, line?: number }} params
   */
  async definition({ root, filePath = '', symbol, line = 0 }) {
    const cleanSymbol = typeof symbol === 'string' ? symbol.trim() : ''
    if (!root || cleanSymbol === '' || !this.isAvailable()) {
      return { backend: 'none', locations: [] }
    }
    const absRoot = resolve(root)
    const absFile = filePath
      ? (isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath))
      : ''

    // 1. Prefer CodeGraph AST knowledge graph when present.
    const cg = findCodeGraphDb(absRoot, absFile)
    if (cg !== null) {
      const cgLocations = this.#queryCodeGraphDefinitions(cg, absRoot, absFile, cleanSymbol, line)
      if (cgLocations !== null && cgLocations.length > 0) {
        return { backend: 'codegraph', locations: cgLocations }
      }
    }

    // 2. Native incremental SQLite index fallback.
    const slot = await this.ensureNativeSynced(absRoot, { awaitInitial: true })
    if (slot === null) return { backend: 'none', locations: [] }
    const locations = this.#queryNativeDefinitions(slot, absRoot, absFile, cleanSymbol)
    return { backend: 'native-sqlite', locations }
  }

  #queryCodeGraphDefinitions(cg, absRoot, absFile, symbol, line) {
    return this.#withCodeGraphDb(cg.dbPath, (db) => {
      const relFile = absFile && isInsideRoot(absFile, cg.cgRoot)
        ? toPosix(relative(cg.cgRoot, absFile))
        : ''

      // Check direct outgoing AST edges from `relFile` to a node named `symbol`.
      const edgeTargetWeights = new Map()
      if (relFile !== '') {
        const edgeRows = db.prepare(`
          SELECT e.target AS target, e.line AS edge_line, e.kind AS edge_kind
          FROM edges e
          JOIN nodes dst ON dst.id = e.target
          WHERE dst.name = ?
            AND (e.source = ? OR e.source IN (SELECT id FROM nodes WHERE file_path = ?))
          LIMIT 40
        `).all(symbol, `file:${relFile}`, relFile)
        for (const row of edgeRows) {
          const exactLine = Number(line) > 0 && Number(row.edge_line) === Number(line)
          const bonus = exactLine ? 500 : 220
          const prev = edgeTargetWeights.get(row.target) ?? 0
          if (bonus > prev) edgeTargetWeights.set(row.target, bonus)
        }
      }

      const rows = db.prepare(`
        SELECT id, kind, name, qualified_name, file_path, start_line, end_line,
               start_column, end_column, signature, docstring, is_exported
        FROM nodes
        WHERE name = ?
          AND kind NOT IN ('file', 'import', 'parameter')
        LIMIT 80
      `).all(symbol)

      const scored = []
      for (const row of rows) {
        const targetAbs = resolve(cg.cgRoot, String(row.file_path))
        if (!isInsideRoot(targetAbs, absRoot)) continue
        let score = edgeTargetWeights.get(row.id) ?? 0
        if (relFile !== '' && row.file_path === relFile) score += 160
        if (Number(row.is_exported) === 1) score += 80
        if (row.kind === 'class' || row.kind === 'interface' || row.kind === 'function' || row.kind === 'struct') {
          score += 40
        }
        const relToWorkspace = toPosix(relative(absRoot, targetAbs))
        scored.push({
          score,
          path: relToWorkspace,
          absPath: targetAbs,
          line: Math.max(1, Number(row.start_line) || 1),
          column: Math.max(0, Number(row.start_column) || 0),
          endLine: Math.max(1, Number(row.end_line) || Number(row.start_line) || 1),
          kind: String(row.kind ?? 'symbol'),
          qualifiedName: String(row.qualified_name ?? row.name),
          signature: row.signature ? String(row.signature) : readLinePreview(targetAbs, row.start_line),
          docstring: row.docstring ? String(row.docstring) : '',
        })
      }
      scored.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path) || (a.line - b.line))
      return scored.slice(0, 25)
    })
  }

  #queryNativeDefinitions(slot, absRoot, absFile, symbol) {
    const { db } = slot
    const relFile = absFile && isInsideRoot(absFile, absRoot)
      ? toPosix(relative(absRoot, absFile))
      : ''
    let importHints = []
    if (relFile !== '') {
      try {
        importHints = db.prepare('SELECT from_spec FROM imports WHERE rel_path = ? AND symbol = ?')
          .all(relFile, symbol)
          .map(row => String(row.from_spec ?? ''))
      } catch {
        importHints = []
      }
    }

    let rows = []
    try {
      rows = db.prepare(`
        SELECT name, kind, rel_path, line, col, signature, docstring, exported
        FROM symbols
        WHERE name = ?
        LIMIT 80
      `).all(symbol)
    } catch {
      return []
    }

    const curDir = relFile ? toPosix(dirname(relFile)) : ''
    const scored = []
    for (const row of rows) {
      const targetAbs = resolve(absRoot, String(row.rel_path))
      if (!isInsideRoot(targetAbs, absRoot)) continue
      let score = 0
      if (relFile !== '' && row.rel_path === relFile) score += 160
      if (Number(row.exported) === 1) score += 80
      for (const spec of importHints) {
        const cleanSpec = spec.replace(/^\.+\//, '').replace(/\.(js|ts|mjs|cjs|jsx|tsx)$/, '')
        const withoutExt = String(row.rel_path).replace(/\.(js|ts|mjs|cjs|jsx|tsx|py)$/, '')
        if (cleanSpec && (withoutExt.endsWith(cleanSpec) || withoutExt.endsWith(`${cleanSpec}/index`))) {
          score += 320
        }
      }
      if (curDir && curDir !== '.' && String(row.rel_path).startsWith(`${curDir}/`)) {
        score += 35
      }
      scored.push({
        score,
        path: String(row.rel_path),
        absPath: targetAbs,
        line: Math.max(1, Number(row.line) || 1),
        column: Math.max(0, Number(row.col) || 0),
        endLine: Math.max(1, Number(row.line) || 1),
        kind: String(row.kind ?? 'symbol'),
        qualifiedName: String(row.name),
        signature: row.signature ? String(row.signature) : readLinePreview(targetAbs, row.line),
        docstring: row.docstring ? String(row.docstring) : '',
      })
    }
    scored.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path) || (a.line - b.line))
    return scored.slice(0, 25)
  }

  /**
   * Resolve Hover signature & docstring card payload from SQLite / CodeGraph.
   * @param {{ root: string, filePath?: string, symbol: string, line?: number }} params
   */
  async hover({ root, filePath = '', symbol, line = 0 }) {
    const def = await this.definition({ root, filePath, symbol, line })
    if (!def.locations || def.locations.length === 0) {
      return { found: false, backend: def.backend }
    }
    const primary = def.locations[0]
    return {
      found: true,
      backend: def.backend,
      symbol,
      kind: primary.kind,
      qualifiedName: primary.qualifiedName,
      path: primary.path,
      line: primary.line,
      column: primary.column,
      signature: primary.signature || `${primary.kind} ${symbol}`,
      docstring: primary.docstring || '',
      otherDefinitions: Math.max(0, def.locations.length - 1),
    }
  }

  /**
   * Find symbol usages / callers across the workspace from CodeGraph or Native SQLite.
   * @param {{ root: string, filePath?: string, symbol: string }} params
   */
  async references({ root, filePath = '', symbol }) {
    const cleanSymbol = typeof symbol === 'string' ? symbol.trim() : ''
    if (!root || cleanSymbol === '' || !this.isAvailable()) {
      return { backend: 'none', references: [] }
    }
    const absRoot = resolve(root)
    const absFile = filePath
      ? (isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath))
      : ''

    const cg = findCodeGraphDb(absRoot, absFile)
    if (cg !== null) {
      const refs = this.#queryCodeGraphReferences(cg, absRoot, cleanSymbol)
      if (refs !== null && refs.length > 0) {
        return { backend: 'codegraph', references: refs }
      }
    }

    const slot = await this.ensureNativeSynced(absRoot, { awaitInitial: true })
    if (slot === null) return { backend: 'none', references: [] }
    const refs = await this.#queryNativeReferences(slot, absRoot, cleanSymbol)
    return { backend: 'native-sqlite', references: refs }
  }

  #queryCodeGraphReferences(cg, absRoot, symbol) {
    return this.#withCodeGraphDb(cg.dbPath, (db) => {
      const seen = new Set()
      const items = []
      const addSite = (cgRelPath, line1, col0, edgeKind) => {
        const targetAbs = resolve(cg.cgRoot, String(cgRelPath))
        if (!isInsideRoot(targetAbs, absRoot)) return
        const relPath = toPosix(relative(absRoot, targetAbs))
        const ln = Math.max(1, Number(line1) || 1)
        const col = Math.max(0, Number(col0) || 0)
        const key = `${relPath}:${ln}`
        if (seen.has(key)) return
        seen.add(key)
        const ctx = readContextPreview(targetAbs, ln)
        items.push({
          path: relPath,
          line: ln,
          column: col,
          kind: edgeKind,
          preview: ctx.preview,
          before: ctx.before,
          after: ctx.after,
        })
      }

      // 1. Resolved incoming AST edges (`calls`, `references`, `imports`, `implements`, `extends`, `type_of`).
      const edgeRows = db.prepare(`
        SELECT src.file_path AS file_path,
               COALESCE(e.line, src.start_line) AS ref_line,
               COALESCE(e.col, src.start_column) AS ref_col,
               e.kind AS edge_kind
        FROM nodes dst
        JOIN edges e ON e.target = dst.id
        JOIN nodes src ON src.id = e.source
        WHERE dst.name = ?
          AND e.kind != 'contains'
        LIMIT 160
      `).all(symbol)
      for (const row of edgeRows) {
        addSite(row.file_path, row.ref_line, row.ref_col, String(row.edge_kind ?? 'reference'))
      }

      // 2. Unresolved AST call/reference sites tracked by CodeGraph.
      try {
        const unresolved = db.prepare(`
          SELECT file_path, line, col, reference_kind
          FROM unresolved_refs
          WHERE reference_name = ? AND file_path != ''
          LIMIT 80
        `).all(symbol)
        for (const row of unresolved) {
          addSite(row.file_path, row.line, row.col, String(row.reference_kind ?? 'reference'))
        }
      } catch { /* older schema without unresolved_refs.file_path */ }

      // 3. Symbol definitions themselves.
      const defRows = db.prepare(`
        SELECT file_path, start_line, start_column, kind
        FROM nodes
        WHERE name = ? AND kind NOT IN ('file', 'import')
        LIMIT 40
      `).all(symbol)
      for (const row of defRows) {
        addSite(row.file_path, row.start_line, row.start_column, 'definition')
      }

      items.sort((a, b) => a.path.localeCompare(b.path) || (a.line - b.line))
      return items.slice(0, 150)
    })
  }

  async #queryNativeReferences(slot, absRoot, symbol) {
    const { db } = slot
    const seen = new Set()
    const items = []
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const wordRe = new RegExp(`\\b${escaped}\\b`)

    const pushSite = (relPath, line1, col0, kind, preview, before = [], after = []) => {
      const key = `${relPath}:${line1}`
      if (seen.has(key)) return
      seen.add(key)
      items.push({
        path: relPath,
        line: line1,
        column: Math.max(0, col0),
        kind,
        preview: String(preview ?? '').slice(0, 260),
        before,
        after,
      })
    }

    let trackedFiles = []
    try {
      const defs = db.prepare('SELECT rel_path, line, col, signature FROM symbols WHERE name = ? LIMIT 40').all(symbol)
      for (const d of defs) {
        const relP = String(d.rel_path)
        const ln = Number(d.line) || 1
        const ctx = readContextPreview(resolve(absRoot, relP), ln)
        pushSite(relP, ln, Number(d.col) || 0, 'definition', ctx.preview || d.signature || '', ctx.before, ctx.after)
      }
      trackedFiles = db.prepare('SELECT rel_path, size FROM files LIMIT 1200')
        .all()
        .filter(r => Number(r.size || 0) <= MAX_FILE_BYTES)
        .map(r => String(r.rel_path))
    } catch {
      return items
    }

    const refScanStarted = Date.now()
    const REF_BUDGET_MS = Math.min(MAX_REF_SCAN_MS, 700)
    for (let idx = 0; idx < trackedFiles.length; idx += 1) {
      if (this.#closed || items.length >= 150 || Date.now() - refScanStarted > REF_BUDGET_MS) break
      if (idx > 0 && idx % 16 === 0) {
        await new Promise(resolveSlice => setImmediate(resolveSlice))
        if (this.#closed || Date.now() - refScanStarted > REF_BUDGET_MS) break
      }
      const relPath = trackedFiles[idx]
      const absPath = resolve(absRoot, relPath)
      if (!isInsideRoot(absPath, absRoot)) continue
      let content
      try {
        const st = await statAsync(absPath)
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
        content = await readFileAsync(absPath, 'utf8')
      } catch {
        continue
      }
      if (!content.includes(symbol)) continue
      const lines = content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i]
        if (lineText.length > 1000 || !lineText.includes(symbol)) continue
        const trimmedLine = lineText.trimStart()
        if (trimmedLine.startsWith('//') || trimmedLine.startsWith('#') || trimmedLine.startsWith('/*') || trimmedLine.startsWith('*')) {
          continue
        }
        const match = wordRe.exec(lineText)
        if (!match) continue
        pushSite(
          relPath,
          i + 1,
          match.index,
          'reference',
          lineText,
          lines.slice(Math.max(0, i - 2), i),
          lines.slice(i + 1, Math.min(lines.length, i + 3)),
        )
        if (items.length >= 150) break
      }
    }

    items.sort((a, b) => a.path.localeCompare(b.path) || (a.line - b.line))
    return items
  }

  /**
   * Fast prefix-matched & member-aware (`class.method`) project symbol completions
   * from CodeGraph or Native SQLite.
   * @param {{ root: string, filePath?: string, prefix?: string, receiver?: string, memberAccess?: boolean, limit?: number }} params
   */
  async completions({ root, filePath = '', prefix = '', receiver = '', memberAccess = false, limit = 50 }) {
    const cleanPrefix = typeof prefix === 'string' ? prefix.trim() : ''
    const cleanReceiver = typeof receiver === 'string' ? receiver.trim() : ''
    const isMember = memberAccess === true || cleanReceiver !== ''
    if (!root || (!isMember && cleanPrefix.length < 1) || !this.isAvailable()) {
      return { backend: 'none', items: [] }
    }
    const absRoot = resolve(root)
    const absFile = filePath
      ? (isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath))
      : ''
    const cap = Math.max(10, Math.min(100, Number(limit) || 50))
    const lowerPrefix = cleanPrefix.toLowerCase()
    const lowerReceiver = cleanReceiver.toLowerCase()

    const cg = findCodeGraphDb(absRoot, absFile)
    if (cg !== null) {
      const items = this.#withCodeGraphDb(cg.dbPath, (db) => {
        const relFile = absFile && isInsideRoot(absFile, cg.cgRoot)
          ? toPosix(relative(cg.cgRoot, absFile))
          : ''
        const escapedLike = `${cleanPrefix.replace(/[\\%_]/g, '\\$&')}%`
        const rows = isMember
          ? db.prepare(`
              SELECT n.name AS name,
                     n.kind AS kind,
                     n.file_path AS file_path,
                     n.signature AS signature,
                     n.docstring AS docstring,
                     n.is_exported AS is_exported,
                     COALESCE(p.name, '') AS container
              FROM nodes n
              LEFT JOIN edges ce ON ce.target = n.id AND ce.kind = 'contains'
              LEFT JOIN nodes p ON p.id = ce.source AND p.kind != 'file'
              WHERE (? = '' OR n.name LIKE ? ESCAPE '\\')
                AND n.kind IN ('method', 'property', 'field', 'enum_member', 'constant', 'function')
              LIMIT 220
            `).all(cleanPrefix, escapedLike)
          : db.prepare(`
              SELECT name, kind, file_path, signature, docstring, is_exported, '' AS container
              FROM nodes
              WHERE name LIKE ? ESCAPE '\\'
                AND kind NOT IN ('file', 'import', 'parameter')
                AND (is_exported = 1 OR file_path = ?)
              LIMIT 160
            `).all(escapedLike, relFile)

        const dedup = new Map()
        let hasExactContainerHit = false
        for (const row of rows) {
          const targetAbs = resolve(cg.cgRoot, String(row.file_path))
          if (!isInsideRoot(targetAbs, absRoot)) continue
          const label = String(row.name)
          if (lowerPrefix !== '' && !label.toLowerCase().startsWith(lowerPrefix)) continue
          const sameFile = relFile !== '' && row.file_path === relFile
          const containerName = String(row.container ?? '')
          const containerMatched = lowerReceiver !== '' && containerName.toLowerCase() === lowerReceiver
          if (containerMatched) hasExactContainerHit = true
          const key = `${label}::${row.kind}`
          const prev = dedup.get(key)
          if (prev && !containerMatched && (prev.containerMatched || !sameFile)) continue
          dedup.set(key, {
            label,
            kind: String(row.kind ?? 'symbol'),
            lspKind: completionKindNumber(String(row.kind ?? '')),
            detail: containerName
              ? `${containerName}.${label}`
              : (sameFile ? String(row.kind) : toPosix(relative(absRoot, targetAbs))),
            signature: row.signature ? String(row.signature) : '',
            docstring: row.docstring ? String(row.docstring).slice(0, 300) : '',
            sameFile,
            exported: Number(row.is_exported) === 1,
            container: containerName,
            containerMatched,
          })
        }
        let values = [...dedup.values()]
        if (isMember && hasExactContainerHit) {
          values = values.filter(v => v.containerMatched || v.sameFile)
        }
        return values
          .sort((a, b) => {
            if (a.containerMatched !== b.containerMatched) return (b.containerMatched ? 1 : 0) - (a.containerMatched ? 1 : 0)
            const aExact = lowerPrefix !== '' && a.label.startsWith(cleanPrefix) ? 1 : 0
            const bExact = lowerPrefix !== '' && b.label.startsWith(cleanPrefix) ? 1 : 0
            if (aExact !== bExact) return bExact - aExact
            if (a.sameFile !== b.sameFile) return (b.sameFile ? 1 : 0) - (a.sameFile ? 1 : 0)
            return a.label.localeCompare(b.label)
          })
          .slice(0, cap)
      })
      if (items !== null && items.length > 0) {
        return { backend: 'codegraph', items }
      }
    }

    const slot = await this.ensureNativeSynced(absRoot, { awaitInitial: false })
    if (slot === null) return { backend: 'none', items: [] }
    const relFile = absFile && isInsideRoot(absFile, absRoot)
      ? toPosix(relative(absRoot, absFile))
      : ''
    let rows = []
    try {
      if (isMember) {
        const rangeStart = lowerPrefix
        const rangeEnd = lowerPrefix === '' ? '\uffff' : `${lowerPrefix}\uffff`
        const containerRows = lowerReceiver !== ''
          ? slot.db.prepare(`
              SELECT name, kind, rel_path, signature, docstring, exported, container
              FROM symbols
              WHERE container_lower = ?
                AND name_lower >= ? AND name_lower < ?
              LIMIT 120
            `).all(lowerReceiver, rangeStart, rangeEnd)
          : []
        const memberRows = containerRows.length >= cap
          ? []
          : slot.db.prepare(`
              SELECT name, kind, rel_path, signature, docstring, exported, container
              FROM symbols
              WHERE name_lower >= ? AND name_lower < ?
                AND kind IN ('method', 'property', 'field', 'enum_member', 'constant')
              LIMIT 160
            `).all(rangeStart, rangeEnd)
        rows = [...containerRows, ...memberRows]
      } else {
        rows = slot.db.prepare(`
          SELECT name, kind, rel_path, signature, docstring, exported, container
          FROM symbols
          WHERE name_lower >= ? AND name_lower < ?
            AND (exported = 1 OR rel_path = ?)
          LIMIT 160
        `).all(lowerPrefix, `${lowerPrefix}\uffff`, relFile)
      }
    } catch {
      return { backend: 'native-sqlite', items: [] }
    }

    const dedup = new Map()
    let hasExactContainerHit = false
    for (const row of rows) {
      const label = String(row.name)
      const sameFile = relFile !== '' && row.rel_path === relFile
      const containerName = String(row.container ?? '')
      const containerMatched = lowerReceiver !== '' && containerName.toLowerCase() === lowerReceiver
      if (containerMatched) hasExactContainerHit = true
      const key = `${label}::${row.kind}`
      const prev = dedup.get(key)
      if (prev && !containerMatched && (prev.containerMatched || !sameFile)) continue
      dedup.set(key, {
        label,
        kind: String(row.kind ?? 'symbol'),
        lspKind: completionKindNumber(String(row.kind ?? '')),
        detail: containerName
          ? `${containerName}`
          : (sameFile ? String(row.kind) : String(row.rel_path)),
        signature: row.signature ? String(row.signature) : '',
        docstring: row.docstring ? String(row.docstring).slice(0, 300) : '',
        sameFile,
        exported: Number(row.exported) === 1,
        container: containerName,
        containerMatched,
      })
    }
    let values = [...dedup.values()]
    if (isMember && hasExactContainerHit) {
      values = values.filter(v => v.containerMatched || v.sameFile)
    }
    const items = values
      .sort((a, b) => {
        if (a.containerMatched !== b.containerMatched) return (b.containerMatched ? 1 : 0) - (a.containerMatched ? 1 : 0)
        const aExact = lowerPrefix !== '' && a.label.startsWith(cleanPrefix) ? 1 : 0
        const bExact = lowerPrefix !== '' && b.label.startsWith(cleanPrefix) ? 1 : 0
        if (aExact !== bExact) return bExact - aExact
        if (a.sameFile !== b.sameFile) return (b.sameFile ? 1 : 0) - (a.sameFile ? 1 : 0)
        return a.label.localeCompare(b.label)
      })
      .slice(0, cap)
    return { backend: 'native-sqlite', items }
  }

  /**
   * Release all open native SQLite connections and ephemeral CodeGraph handles.
   */
  close() {
    this.#closed = true
    for (const slot of this.#ephemeralCg.values()) {
      if (slot.timer !== null) clearTimeout(slot.timer)
      try { slot.db.close() } catch { /* ignore */ }
    }
    this.#ephemeralCg.clear()
    for (const slot of this.#nativeStores.values()) {
      try { slot.db.close() } catch { /* ignore */ }
    }
    this.#nativeStores.clear()
  }
}
