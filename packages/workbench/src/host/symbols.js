/**
 * Lightweight, fast workspace symbol scanner (`fs.symbols`) for Search Everywhere
 * (`Shift, Shift` -> Symbols & `Ctrl+Alt+Shift+N`), requiring zero running LSP servers.
 */
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { listFiles } from './search.js'

const SYMBOL_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.py', '.java', '.go', '.rs', '.c', '.cpp', '.cc', '.h', '.hpp',
  '.css', '.scss', '.md',
])

const MAX_FILES_TO_SCAN = 450
const MAX_FILE_BYTES = 256 * 1024
const MAX_SYMBOLS_RETURNED = 400

const PATTERNS = [
  // JS / TS / Java / C++ classes, interfaces, types, enums
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<|=)/, kind: 'type' },
  { re: /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  // JS / TS functions & exported const functions/components
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'variable' },
  { re: /^\s*const\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:React\.(?:memo|forwardRef)\(|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/, kind: 'function' },
  // Python / Go / Rust
  { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: 'function' },
  { re: /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
  { re: /^\s*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^\s*(?:pub(?:\([^)]+\))?\s+)?(?:struct|trait)\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/, kind: 'class' },
]

/**
 * Scan workspace source files for top-level symbols matching an optional `query`.
 *
 * @param {object} env `repoEnv` payload
 * @param {{ query?: string, limit?: number }} [options]
 * @returns {Promise<{ symbols: Array<{ name: string, kind: string, path: string, line: number }> }>}
 */
export async function scanWorkspaceSymbols(env, options = {}) {
  const needle = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const limit = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(options.limit, MAX_SYMBOLS_RETURNED)
    : 200
  const { files = [] } = await listFiles(env)
  const candidates = files
    .filter(rel => SYMBOL_EXTENSIONS.has(extname(rel).toLowerCase()))
    .slice(0, MAX_FILES_TO_SCAN)

  const symbols = []
  const concurrency = 16
  let cursor = 0

  async function worker() {
    while (cursor < candidates.length && symbols.length < MAX_SYMBOLS_RETURNED * 2) {
      const idx = cursor
      cursor += 1
      const rel = candidates[idx]
      const abs = join(env.workspaceRoot, rel)
      let raw
      try {
        raw = await readFile(abs, 'utf8')
      } catch {
        continue
      }
      if (raw.length > MAX_FILE_BYTES) continue
      const isMd = rel.toLowerCase().endsWith('.md')
      const lines = raw.split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (line.length > 240) continue
        if (isMd) {
          const m = /^(#{1,3})\s+(.+?)\s*$/.exec(line)
          if (m) {
            const name = m[2].trim()
            if (needle === '' || name.toLowerCase().includes(needle)) {
              symbols.push({ name, kind: 'heading', path: rel, line: i + 1 })
            }
          }
          continue
        }
        for (const pat of PATTERNS) {
          const m = pat.re.exec(line)
          if (m !== null) {
            const name = m[1]
            if (needle === '' || name.toLowerCase().includes(needle)) {
              symbols.push({ name, kind: pat.kind, path: rel, line: i + 1 })
            }
            break
          }
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, candidates.length)) }, () => worker()))
  symbols.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  return { symbols: symbols.slice(0, limit) }
}
