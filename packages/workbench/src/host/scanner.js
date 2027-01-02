/**
 * The external scanner of the project-wide search.
 *
 * ripgrep reads a workspace two to five times faster than the built-in walk
 * (measured on a 20 000 file tree: 1.3 s instead of 6.3 s), and it prints the
 * lines around a hit - so the context of a hit costs nothing instead of a
 * second read of every matched file.
 *
 * The scanner is an ACCELERATOR, never a requirement: when the machine has no
 * ripgrep, the built-in walk answers the search. The plugin therefore does not
 * depend on a native binary - the binary is looked up on the PATH, in the
 * resources of the host application (the DSH harness ships one) and in the
 * own node_modules, and the walk stays the fallback. A published plugin must
 * not carry a platform binary that the publish flow cannot ship.
 *
 * The output of ripgrep and of `git grep` has the same shape, so one parser
 * serves both:
 *
 *   `path\0LINE\0COLUMN\0text`    a hit of `git grep -z`
 *   `path\0LINE\0text`            a context line of `git grep -z`
 *   `path\0LINE:COLUMN:text`      a hit of `ripgrep --null`
 *   `path\0LINE-text`             a context line of `ripgrep --null`
 *
 * The path is separated from the rest of the line by a NUL byte (`-z` of git,
 * `--null` of ripgrep). That is what makes the parser exact: the path is
 * never confused with the text of a line, and the SHAPE of the rest tells a
 * hit from a context line - without asking the pattern.
 *
 * The old parser asked the pattern instead, and compared its byte offset with
 * the column of the tool. The two engines disagree about a regular
 * expression (`\d` is a digit class in the RegExp of JS and a literal `d` in
 * the POSIX of `git grep -E`), and a hit whose offsets disagreed was
 * silently demoted to a context line - or dropped. The same query then found
 * results sometimes and not others, depending on which path served it.
 *
 * The column of a tool is a BYTE offset while the client counts characters,
 * so the column is computed again from the text of the line.
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

/** How long one scanner run may take. */
export const SCANNER_TIMEOUT_MS = 30_000

/** The context lines the scanner prints around a hit. */
export const SCANNER_CONTEXT_LINES = 5

/** The line a scanner prints for a binary file. */
const BINARY_FILE = 'binary file matches'

/**
 * The column of a hit, in characters.
 *
 * The tool reports the byte offset of the match; the client counts
 * characters. The bytes before the match are decoded, so a CJK character
 * counts once - and not three times.
 *
 * @param {string} text the text of the line
 * @param {number} byteColumn the column of the tool (one-based, in bytes)
 * @returns {number} the column in characters (one-based)
 */
export function characterColumn(text, byteColumn) {
  const bytes = Buffer.byteLength(text, 'utf8')
  const offset = Math.min(Math.max(byteColumn - 1, 0), bytes)
  const prefix = Buffer.from(text, 'utf8').subarray(0, offset).toString('utf8')
  return prefix.length + 1
}

/**
 * Parse one record of a scanner output.
 *
 * The record is one line of the output of the tool, with the path separated
 * from the rest by a NUL byte.
 *
 * @param {string} record the record, without its terminator
 * @returns {{kind: 'hit'|'context'|'binary', path: string, line: number,
 *   column: number, text: string}|null} the entry, `null` for a separator
 */
export function parseScanRecord(record) {
  if (typeof record !== 'string' || record === '') return null
  const nul = record.indexOf('\0')
  // A separator (`--`) and a line without a path are not records.
  if (nul <= 0) return null
  const path = record.slice(0, nul)
  const rest = record.slice(nul + 1)
  if (rest === '') return null
  // The binary file of `git grep`.
  if (rest.startsWith(BINARY_FILE)) {
    return { kind: 'binary', path, line: 1, column: 1, text: '' }
  }
  // The shape of `git grep -z`: the fields are separated by NUL as well, so
  // the number of them tells a hit from a context line.
  if (rest.includes('\0')) {
    const fields = rest.split('\0')
    if (fields.length === 3) {
      const text = fields[2]
      return { kind: 'hit', path, line: Number(fields[0]), column: characterColumn(text, Number(fields[1])), text }
    }
    if (fields.length === 2) {
      return { kind: 'context', path, line: Number(fields[0]), column: 1, text: fields[1] }
    }
    return null
  }
  // The shape of `ripgrep --null`: the line and the column of a hit are
  // separated by a colon, the line of a context line by a dash.
  const hit = /^(\d+):(\d+):([\s\S]*)$/.exec(rest)
  if (hit !== null) {
    return { kind: 'hit', path, line: Number(hit[1]), column: characterColumn(hit[3], Number(hit[2])), text: hit[3] }
  }
  const context = /^(\d+)-([\s\S]*)$/.exec(rest)
  if (context !== null) {
    return { kind: 'context', path, line: Number(context[1]), column: 1, text: context[2] }
  }
  return null
}

/**
 * The paths that may hold a ripgrep binary.
 *
 * The PATH comes first (an explicit installation wins), then the resources of
 * the host application (the DSH harness ships ripgrep with its editor), then
 * the own node_modules (when the user installed `@vscode/ripgrep`).
 *
 * @param {{env?: Record<string, string|undefined>, platform?: string,
 *   resourcesPath?: string}} [options] the environment of the lookup
 * @returns {string[]} the candidates, in the order they are tried
 */
export function scannerCandidates(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? ''
  const names = platform === 'win32' ? ['rg.exe'] : ['rg']
  const candidates = []
  // An explicit setting wins: the user may point the plugin at a ripgrep of
  // their own.
  const configured = env.DSH_RIPGREP_PATH
  if (typeof configured === 'string' && configured !== '') candidates.push(configured)
  const separator = platform === 'win32' ? ';' : ':'
  for (const dir of String(env.PATH ?? '').split(separator)) {
    if (dir === '') continue
    for (const name of names) candidates.push(join(dir, name))
  }
  if (resourcesPath !== '') {
    const tails = platform === 'win32'
      ? [
          'app.asar.unpacked/dsh/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
          'app.asar.unpacked/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
        ]
      : [
          'app.asar.unpacked/dsh/node_modules/@vscode/ripgrep/bin/rg',
          'app.asar.unpacked/node_modules/@vscode/ripgrep/bin/rg',
        ]
    for (const tail of tails) candidates.push(join(resourcesPath, ...tail.split('/')))
  }
  candidates.push(...dshHomeScanners(platform, env, options.env !== undefined))
  candidates.push(...nodeModuleScanners(platform))
  return candidates
}

/**
 * Probe `@vscode/ripgrep` shipped inside the local DSH installation (`~/.dsh`),
 * such as `~/.dsh/dsh-browser/node_modules/.pnpm/@vscode+ripgrep-...`.
 *
 * @param {string} platform
 * @param {Record<string, string|undefined>} env
 * @param {boolean} explicitEnv true when a test passed a synthetic `options.env`
 * @returns {string[]}
 */
function dshHomeScanners(platform, env, explicitEnv) {
  const explicitHome = env.DSH_HOME || env.USERPROFILE || env.HOME || ''
  let dshHome = env.DSH_HOME || ''
  if (!dshHome) {
    if (explicitEnv && !explicitHome) return []
    const baseHome = env.USERPROFILE || env.HOME || homedir()
    if (!baseHome) return []
    dshHome = join(baseHome, '.dsh')
  }
  const binName = platform === 'win32' ? 'rg.exe' : 'rg'
  const pkgNames = platform === 'win32'
    ? ['ripgrep-win32-x64', 'ripgrep-win32-arm64', 'ripgrep']
    : ['ripgrep']
  const found = []
  for (const sub of ['dsh-browser', 'profiles/desktop', 'profiles/web', '.']) {
    const nmRoot = sub === '.'
      ? join(dshHome, 'node_modules')
      : join(dshHome, ...sub.split('/'), 'node_modules')
    for (const pkg of pkgNames) {
      found.push(join(nmRoot, '@vscode', pkg, 'bin', binName))
    }
    const pnpmDir = join(nmRoot, '.pnpm')
    try {
      const entries = readdirSync(pnpmDir)
      for (const entry of entries) {
        if (!entry.startsWith('@vscode+ripgrep')) continue
        for (const pkg of pkgNames) {
          found.push(join(pnpmDir, entry, 'node_modules', '@vscode', pkg, 'bin', binName))
        }
      }
    } catch {
      /* directory may not exist */
    }
  }
  return found
}

/**
 * The ripgrep of an own `@vscode/ripgrep` installation.
 * @param {string} platform the platform
 * @returns {string[]} the candidates
 */
function nodeModuleScanners(platform) {
  const require = createRequire(import.meta.url)
  const names = platform === 'win32'
    ? ['@vscode/ripgrep-win32-x64/bin/rg.exe']
    : ['@vscode/ripgrep/bin/rg']
  const found = []
  for (const name of names) {
    try {
      const resolved = require.resolve(name)
      if (typeof resolved === 'string' && resolved !== '') found.push(resolved)
    } catch {
      // Not installed: the built-in walk is the fallback.
    }
  }
  return found
}

/** The binary of the last lookup (`null` when there is none). */
let cachedBinary = null
/** Whether the lookup already ran. */
let binaryResolved = false

/**
 * The ripgrep binary of this machine, or `null` when there is none.
 *
 * The lookup is done once: the search runs on every keystroke of the query,
 * and the PATH does not change while the IDE is open.
 *
 * @param {{exists?: (path: string) => boolean, cache?: boolean}} [options]
 * @returns {string|null} the absolute path of the binary
 */
export function resolveScannerBinary(options = {}) {
  const cache = options.cache !== false
  if (cache && binaryResolved) return cachedBinary
  const exists = options.exists ?? existsSync
  let found = null
  for (const candidate of scannerCandidates(options)) {
    if (!exists(candidate)) continue
    found = candidate
    break
  }
  if (cache) {
    cachedBinary = found
    binaryResolved = true
  }
  return found
}

/** Forget the cached binary (the tests resolve it again). */
export function resetScannerCache() {
  cachedBinary = null
  binaryResolved = false
}

/**
 * The arguments of one scanner run.
 *
 * The flags mirror the built-in walk, so both paths find the same files:
 * the hidden files are searched (the walk searches them), the ignore rules
 * are off outside a repository (the walk honours none) and on inside one (the
 * git path honours the .gitignore), and the generated/vendor directories are
 * skipped at any depth.
 *
 * @param {string} query the search term
 * @param {{caseSensitive?: boolean, wholeWord?: boolean, regexp?: boolean,
 *   isRepo?: boolean, excludes?: string[], contextLines?: number}} [options]
 * @returns {string[]} the argv after the executable
 */
export function buildScannerArgs(query, options = {}) {
  const args = [
    '--color=never',
    '--line-number',
    '--column',
    '--no-heading',
    '--with-filename',
    '--context', String(options.contextLines ?? SCANNER_CONTEXT_LINES),
    // The path is separated from the rest of the line by a NUL byte: the
    // parser then knows the path exactly, and the shape of the rest tells a
    // hit from a context line - without asking the pattern.
    '--null',
    // A long line must not be cut: the client shows the whole hit. The value
    // belongs to the flag (`--flag=value`): ripgrep reads a separate word as
    // a file name.
    '--max-columns=0',
    // The noise of an unreadable directory must not reach the answer.
    '--no-messages',
    '--hidden',
    // Disable UTF-16 BOM auto-transcoding so ripgrep answers the exact same
    // UTF-8 file set as `git grep` and the built-in walk (PRD-v8 FIND-04).
    '--encoding=none',
  ]
  if (options.caseSensitive !== true) args.push('--ignore-case')
  if (options.wholeWord === true) args.push('--word-regexp')
  if (options.regexp !== true) args.push('--fixed-strings')
  // Outside a repository the walk honours no ignore file, so the scanner must
  // not either; inside one the git path honours the .gitignore, so the
  // scanner does too.
  if (options.isRepo !== true) args.push('--no-ignore')
  for (const dir of Array.isArray(options.excludes) ? options.excludes : []) {
    if (typeof dir !== 'string' || dir === '') continue
    args.push('--glob', `!**/${dir}/**`)
  }
  for (const pattern of Array.isArray(options.userExcludes) ? options.userExcludes : []) {
    if (typeof pattern !== 'string' || pattern === '') continue
    const normalized = pattern.split('\\').join('/').replace(/\/+$/, '')
    if (normalized === '') continue
    if (/[*?[\]]/.test(normalized)) {
      args.push('--glob', normalized.includes('/') ? `!${normalized}` : `!**/${normalized}`)
    } else {
      args.push('--glob', `!${normalized}`)
      args.push('--glob', `!${normalized}/**`)
    }
  }
  for (const pattern of Array.isArray(options.userIncludes) ? options.userIncludes : []) {
    if (typeof pattern !== 'string' || pattern === '') continue
    const normalized = pattern.split('\\').join('/').replace(/\/+$/, '')
    if (normalized === '') continue
    if (/[*?[\]]/.test(normalized)) {
      args.push('--glob', normalized.includes('/') ? normalized : `**/${normalized}`)
    } else {
      args.push('--glob', normalized)
      args.push('--glob', `${normalized}/**`)
    }
  }
  // `-e` and not the positional form: a query that starts with a dash is a
  // query, not a flag.
  args.push('-e', String(query))
  // The path is explicit: without one ripgrep searches STDIN when it is not
  // a terminal (and waits for the input of a pipe for ever).
  args.push('.')
  return args
}

/**
 * Run the scanner and hand its output line by line to the caller.
 *
 * The output is not collected: the caller decides what to keep, and a scan
 * that is stopped (the result cap, an aborted request) never reads the rest
 * of a multi-megabyte output.
 *
 * @param {string} binary the absolute path of the scanner
 * @param {string[]} args the argv after the executable
 * @param {{cwd: string, signal?: AbortSignal, timeoutMs?: number,
 *   onLine?: (line: string) => boolean}} options
 * @returns {Promise<{code: number, stderr: string, stopped: boolean,
 *   aborted: boolean, timedOut: boolean}>}
 */
export function runScanner(binary, args, options = {}) {
  const { cwd, signal, timeoutMs = SCANNER_TIMEOUT_MS, onLine } = options
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(binary, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' },
      })
    } catch (error) {
      resolve({
        code: -1,
        stderr: error instanceof Error ? error.message : String(error),
        stopped: false,
        aborted: false,
        timedOut: false,
        failed: true,
      })
      return
    }
    let stderr = ''
    let stopped = false
    let aborted = false
    let timedOut = false
    let settled = false
    let timer = null
    const finish = (code) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (signal !== undefined && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
      resolve({ code, stderr, stopped, aborted, timedOut })
    }
    const onAbort = () => {
      if (settled) return
      aborted = true
      child.kill()
      finish(-1)
    }
    timer = setTimeout(() => {
      if (settled) return
      // A scan that ran into the timeout did not answer: the caller has to
      // know that the answer is missing, not that it is complete.
      timedOut = true
      child.kill()
      finish(-1)
    }, timeoutMs)
    if (signal !== undefined) {
      if (signal.aborted === true) {
        onAbort()
        return
      }
      if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    let pending = ''
    child.stdout.on('data', (chunk) => {
      // A scan that was stopped reads nothing more: the child may still have
      // written before the kill reached it.
      if (stopped) return
      pending += chunk
      let at = pending.indexOf('\n')
      while (at !== -1) {
        const line = pending.slice(0, at)
        pending = pending.slice(at + 1)
        if (onLine !== undefined && onLine(line) === false) {
          stopped = true
          child.kill()
          return
        }
        at = pending.indexOf('\n')
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      stderr += error instanceof Error ? error.message : String(error)
      finish(-1)
    })
    child.on('close', (code) => { finish(code ?? -1) })
  })
}
