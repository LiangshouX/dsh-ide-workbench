/**
 * Client-side Hybrid Cold/Hot Code Intelligence Router (`cold-intel.js`).
 *
 * Bridges CodeMirror 6 interactions (Go to Definition, Find Usages, Hover
 * signature/docstring cards, and Project Symbol Completions) seamlessly
 * between:
 *
 *   1. Hot Tier — Active focused `LSPClient` WebSocket when connected & ready;
 *   2. Cold Tier — Persistent disk-backed `SqliteCodeIndex` (`CodeGraph`
 *      `.codegraph/codegraph.db` or native `node:sqlite`) whenever the target
 *      language's LSP is lazy-idle, booting, hibernating (`suspended`),
 *      degraded under tight RAM, or not installed.
 *
 * Rule (PRD-v6 §3.5, R1): Never evaluate CodeMirror classes/facets at module
 * top-level scope; all extensions are constructed inside functions called
 * after the core contract binds the shared CodeMirror runtime.
 */
import { completionStatus, startCompletion } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { EditorView, hoverTooltip } from '@codemirror/view'
import { call } from './api.js'
import { identifierAt, identifierRangeAt } from './ctrl-hover.js'
import { completionBoostFor } from './lsp-completion.js'
import { fileUriOf, pathOfFileUri } from './lsp-uri.js'
import { lspLibrary } from './lsp-lib.js'
import { clientForFile, clientSessionForFile, semanticDefinitionAvailable } from './lsp-session.js'
import { sameScopePath } from './workspace-scope.js'

const COLD_HOVER_SKIP_WORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'const', 'let', 'var',
  'function', 'class', 'interface', 'enum', 'type', 'import', 'export',
  'from', 'default', 'async', 'await', 'new', 'this', 'super', 'true',
  'false', 'null', 'undefined', 'void', 'typeof', 'instanceof', 'in', 'of',
  'def', 'elif', 'pass', 'lambda', 'yield', 'None', 'True', 'False', 'self',
  'pub', 'fn', 'mut', 'impl', 'struct', 'trait', 'match', 'package', 'func',
])

/**
 * Plain word range around `pos` when a file lacks a syntax tree node.
 * @param {any} state
 * @param {number} pos
 * @returns {{ from: number, to: number, text: string } | null}
 */
export function plainWordRangeAt(state, pos) {
  if (!state || !Number.isInteger(pos) || pos < 0 || pos > state.doc.length) return null
  const line = state.doc.lineAt(pos)
  const text = line.text
  let start = Math.min(pos - line.from, text.length)
  let end = start
  while (start > 0 && /[\w$]/.test(text[start - 1])) start -= 1
  while (end < text.length && /[\w$]/.test(text[end])) end += 1
  if (end <= start) return null
  const word = text.slice(start, end)
  if (/^\d+$/.test(word)) return null
  return { from: line.from + start, to: line.from + end, text: word }
}

/**
 * Extract symbol identifier and range at `pos`.
 * @param {any} state
 * @param {number} pos
 * @returns {{ from: number, to: number, text: string } | null}
 */
export function symbolRangeAt(state, pos) {
  const astRange = identifierRangeAt(state, pos)
  if (astRange !== null && astRange.to > astRange.from) {
    const text = state.doc.sliceString(astRange.from, astRange.to)
    if (text && !/^\d+$/.test(text)) {
      return { from: astRange.from, to: astRange.to, text }
    }
  }
  return plainWordRangeAt(state, pos)
}

/**
 * Check whether the active file's Hot LSP is connected, attached to `view` (if
 * provided), and exposes `capabilityName`.
 * @param {any} store
 * @param {string} activePath
 * @param {string} capabilityName
 * @param {any} [view]
 * @returns {boolean}
 */
export function isHotLspCapabilityReady(store, activePath, capabilityName, view = null) {
  const client = activePath ? clientForFile(activePath) : null
  if (!client || client.connected !== true) return false
  const caps = client.serverCapabilities
  if (!caps || !caps[capabilityName]) return false
  const fileSession = activePath ? clientSessionForFile(activePath) : null
  if (fileSession?.pooled === true) {
    if (fileSession.state !== 'ready' || fileSession.connected !== true) return false
  } else {
    const hostState = store?.state?.lsp?.state ?? 'idle'
    if (hostState !== 'ready') return false
    if (fileSession && fileSession.state !== 'ready') return false
  }
  if (view !== null) {
    const library = lspLibrary()
    if (!library || library.LSPPlugin?.get?.(view) === null) return false
  }
  return true
}

/**
 * Map SQLite/CodeGraph symbol kind to CodeMirror `@codemirror/autocomplete` type
 * so our 1-letter colored JetBrains badges render consistently.
 * @param {string} kind
 * @returns {string}
 */
function cmTypeOfKind(kind) {
  switch (kind) {
    case 'function': return 'function'
    case 'method': return 'method'
    case 'class':
    case 'struct':
    case 'component': return 'class'
    case 'interface':
    case 'trait':
    case 'protocol': return 'interface'
    case 'type_alias':
    case 'union': return 'type'
    case 'enum':
    case 'enum_member': return 'enum'
    case 'constant': return 'constant'
    case 'property':
    case 'field': return 'property'
    case 'module':
    case 'namespace': return 'namespace'
    default: return 'variable'
  }
}

/**
 * Normalize an LSP `textDocument/definition` answer (`Location | Location[] | LocationLink[]`)
 * into `{ uri, line1, column1 }` items.
 * @param {any} raw
 * @returns {Array<{ uri: string, line1: number, column1: number }>}
 */
function normalizeDefinitionLocations(raw) {
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const uri = typeof item.targetUri === 'string'
      ? item.targetUri
      : (typeof item.uri === 'string' ? item.uri : '')
    const range = item.targetSelectionRange ?? item.targetRange ?? item.range ?? null
    const start = range?.start ?? null
    if (!uri || !start || !Number.isFinite(start.line)) continue
    out.push({
      uri,
      line1: Math.max(1, Math.trunc(start.line) + 1),
      column1: Math.max(1, (Number.isFinite(start.character) ? Math.trunc(start.character) : 0) + 1),
    })
  }
  return out
}

const HOT_DEFINITION_RACE_MS = 1200
const HOT_SAME_BUFFER_RACE_MS = 320

const STATEMENT_HEAD_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
  'break', 'continue', 'return', 'throw', 'try', 'catch', 'finally',
  'new', 'delete', 'typeof', 'void', 'instanceof', 'in', 'of',
  'await', 'yield', 'import', 'from', 'package', 'goto', 'assert',
  'raise', 'del', 'elif', 'except', 'with', 'pass', 'synchronized',
])

const BUILTIN_RECEIVER_MEMBERS = Object.freeze({
  atomicinteger: [
    { label: 'get', kind: 'method', detail: 'int get()' },
    { label: 'set', kind: 'method', detail: 'void set(int newValue)' },
    { label: 'incrementAndGet', kind: 'method', detail: 'int incrementAndGet()' },
    { label: 'decrementAndGet', kind: 'method', detail: 'int decrementAndGet()' },
    { label: 'getAndIncrement', kind: 'method', detail: 'int getAndIncrement()' },
    { label: 'addAndGet', kind: 'method', detail: 'int addAndGet(int delta)' },
    { label: 'compareAndSet', kind: 'method', detail: 'boolean compareAndSet(int expect, int update)' },
  ],
  atomicboolean: [
    { label: 'get', kind: 'method', detail: 'boolean get()' },
    { label: 'set', kind: 'method', detail: 'void set(boolean newValue)' },
    { label: 'compareAndSet', kind: 'method', detail: 'boolean compareAndSet(boolean expect, boolean update)' },
  ],
  atomiclong: [
    { label: 'get', kind: 'method', detail: 'long get()' },
    { label: 'set', kind: 'method', detail: 'void set(long newValue)' },
    { label: 'incrementAndGet', kind: 'method', detail: 'long incrementAndGet()' },
    { label: 'compareAndSet', kind: 'method', detail: 'boolean compareAndSet(long expect, long update)' },
  ],
  string: [
    { label: 'format', kind: 'method', detail: 'String format(String fmt, Object... args)' },
    { label: 'valueOf', kind: 'method', detail: 'String valueOf(Object obj)' },
    { label: 'length', kind: 'method', detail: 'int length()' },
    { label: 'trim', kind: 'method', detail: 'String trim()' },
    { label: 'split', kind: 'method', detail: 'String[] split(String regex)' },
    { label: 'substring', kind: 'method', detail: 'String substring(int beginIndex)' },
    { label: 'contains', kind: 'method', detail: 'boolean contains(CharSequence s)' },
    { label: 'startsWith', kind: 'method', detail: 'boolean startsWith(String prefix)' },
    { label: 'endsWith', kind: 'method', detail: 'boolean endsWith(String suffix)' },
    { label: 'equals', kind: 'method', detail: 'boolean equals(Object anObject)' },
  ],
  system: [
    { label: 'out', kind: 'field', detail: 'PrintStream System.out' },
    { label: 'err', kind: 'field', detail: 'PrintStream System.err' },
    { label: 'currentTimeMillis', kind: 'method', detail: 'long currentTimeMillis()' },
    { label: 'nanoTime', kind: 'method', detail: 'long nanoTime()' },
    { label: 'getenv', kind: 'method', detail: 'String getenv(String name)' },
  ],
  out: [
    { label: 'println', kind: 'method', detail: 'void println(Object x)' },
    { label: 'print', kind: 'method', detail: 'void print(Object x)' },
    { label: 'printf', kind: 'method', detail: 'PrintStream printf(String format, Object... args)' },
  ],
  console: [
    { label: 'log', kind: 'method', detail: 'console.log(...data)' },
    { label: 'warn', kind: 'method', detail: 'console.warn(...data)' },
    { label: 'error', kind: 'method', detail: 'console.error(...data)' },
    { label: 'info', kind: 'method', detail: 'console.info(...data)' },
  ],
  json: [
    { label: 'parse', kind: 'method', detail: 'JSON.parse(text)' },
    { label: 'stringify', kind: 'method', detail: 'JSON.stringify(value)' },
  ],
  object: [
    { label: 'keys', kind: 'method', detail: 'Object.keys(obj)' },
    { label: 'values', kind: 'method', detail: 'Object.values(obj)' },
    { label: 'entries', kind: 'method', detail: 'Object.entries(obj)' },
    { label: 'assign', kind: 'method', detail: 'Object.assign(target, ...sources)' },
    { label: 'freeze', kind: 'method', detail: 'Object.freeze(obj)' },
  ],
  promise: [
    { label: 'all', kind: 'method', detail: 'Promise.all(iterable)' },
    { label: 'race', kind: 'method', detail: 'Promise.race(iterable)' },
    { label: 'resolve', kind: 'method', detail: 'Promise.resolve(value)' },
    { label: 'reject', kind: 'method', detail: 'Promise.reject(reason)' },
  ],
  math: [
    { label: 'max', kind: 'method', detail: 'Math.max(...values)' },
    { label: 'min', kind: 'method', detail: 'Math.min(...values)' },
    { label: 'floor', kind: 'method', detail: 'Math.floor(x)' },
    { label: 'ceil', kind: 'method', detail: 'Math.ceil(x)' },
    { label: 'round', kind: 'method', detail: 'Math.round(x)' },
    { label: 'abs', kind: 'method', detail: 'Math.abs(x)' },
  ],
})

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Resolve same-buffer declaration (`{ line, col, kind }`) in < 1 ms directly
 * from the live in-memory `EditorState.doc` (including unsaved edits, local
 * variables, parameters, fields, methods, functions, classes, and imports).
 *
 * @param {any} state CodeMirror EditorState
 * @param {string} symbol target identifier
 * @param {number} [clickPos]
 * @param {number} [clickLine1]
 * @returns {{ line: number, col: number, kind: string } | null}
 */
export function resolveSameBufferDefinition(state, symbol, clickPos = 0, clickLine1 = 0) {
  const clean = typeof symbol === 'string' ? symbol.trim() : ''
  if (!state?.doc || clean === '' || COLD_HOVER_SKIP_WORDS.has(clean)) return null
  if (state.doc.lines > 20000) return null

  const esc = escapeRegExp(clean)
  const topPatterns = [
    { kind: 'class', re: new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:public\\s+|protected\\s+|private\\s+|abstract\\s+|final\\s+|static\\s+)*(?:class|interface|enum|struct|record|trait)\\s+(${esc})\\b`) },
    { kind: 'type', re: new RegExp(`^\\s*(?:export\\s+)?type\\s+(${esc})\\b`) },
    { kind: 'function', re: new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:function\\s*\\*?|def|fn|func(?:\\s*\\([^)]*\\))?)\\s+(${esc})\\s*[([<]`) },
    { kind: 'method', re: new RegExp(`^\\s*(?:@[A-Za-z_]\\w*(?:\\([^)]*\\))?\\s+)*(?:public\\s+|protected\\s+|private\\s+|static\\s+|final\\s+|abstract\\s+|synchronized\\s+|virtual\\s+|inline\\s+|async\\s+|get\\s+|set\\s+)*(?:[A-Za-z_][\\w:<>,.\\[\\]\\s*&?]{0,96}\\s+)?(${esc})\\s*\\([^;]*?(?:\\{\\s*$|throws\\s+[A-Za-z_]|:\\s*[^;]+\\{\\s*$)`) },
    { kind: 'import', re: new RegExp(`^\\s*(?:import\\b.*\\b(${esc})\\b|from\\s+[.\\w]+\\s+import\\b.*\\b(${esc})\\b)`) },
  ]
  const varPatterns = [
    // JS/TS/Rust/Go `const/let/var foo =` or `foo: Type`
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var|mut)\\s+(?:mut\\s+)?(${esc})\\b\\s*(?::|=|;|,)`),
    // Java/C/C++/C# typed field or local variable `private final AtomicInteger running =` / `int currentRunning =`
    new RegExp(`^\\s*(?:public\\s+|protected\\s+|private\\s+|static\\s+|final\\s+|volatile\\s+|const\\s+|constexpr\\s+)*[A-Za-z_][\\w:<>,.\\[\\]*&?]{0,80}(?:\\s+[\\w:<>,.\\[\\]*&?]+)?\\s+(${esc})\\s*(?:=|;|\\))`),
    // Python assignment `foo = ...` / `self.foo = ...`
    new RegExp(`^\\s*(?:self\\.)?(${esc})\\s*(?::\\s*[^=]{1,80})?=(?!=)`),
  ]
  const paramRe = new RegExp(`\\([^)]*\\b(${esc})\\b[^)]*\\)\\s*(?:throws\\s+[^\\{]+)?(?:->\\s*[^\\{:]+)?[:\\{]`)

  let topCandidate = null
  let nearestLocalAbove = null
  let topVarCandidate = null
  let inTopLevelCallable = false
  const totalLines = state.doc.lines

  for (let ln = 1; ln <= totalLines; ln += 1) {
    const lineObj = state.doc.line(ln)
    const raw = lineObj.text
    if (raw.length === 0 || raw.length > 600) continue
    const trimmed = raw.trimStart()
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      continue
    }
    const lineIndent = raw.length - trimmed.length
    if (lineIndent === 0) {
      if (/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|def\b|fn\b|func\b)/.test(trimmed)) {
        inTopLevelCallable = true
      } else if (/^\}/.test(trimmed) || /^(?:export\s+)?(?:default\s+)?(?:public\s+|abstract\s+|final\s+)*(?:class|interface|enum|struct|record|trait|namespace)\b/.test(trimmed)) {
        inTopLevelCallable = false
      }
    }

    if (!raw.includes(clean)) continue

    let matchedDecl = false
    for (const { kind, re } of topPatterns) {
      const m = re.exec(raw)
      if (m) {
        const idx = raw.indexOf(clean)
        if (!JS_STOP_LIKE.has(clean)) {
          const hit = { line: ln, col: Math.max(1, idx + 1), kind, indent: lineIndent, isLocalScope: false }
          if (topCandidate === null || (topCandidate.kind === 'import' && kind !== 'import')) {
            topCandidate = hit
          }
          matchedDecl = true
        }
        break
      }
    }
    if (matchedDecl) continue

    const headWord = (/^[A-Za-z_$][\w$]*/.exec(trimmed))?.[0] ?? ''
    for (let pIdx = 0; pIdx < varPatterns.length; pIdx += 1) {
      if (pIdx === 1 && STATEMENT_HEAD_KEYWORDS.has(headWord)) continue
      const re = varPatterns[pIdx]
      if (re.test(raw)) {
        // Untyped assignment (`foo = ...`): do not let a later reassignment in
        // the same or deeper block clobber an earlier declaration above `clickLine1`.
        if (pIdx === 2 && !trimmed.startsWith('self.') && nearestLocalAbove !== null && nearestLocalAbove.indent <= lineIndent) {
          matchedDecl = true
          break
        }
        const idx = raw.indexOf(clean)
        const isExplicitMemberOrExport = /^(?:export|public|protected|private|static)\b/.test(trimmed) || trimmed.startsWith('self.')
        const isLocalScope = !isExplicitMemberOrExport && (lineIndent > 4 || (lineIndent >= 2 && inTopLevelCallable))
        const hit = {
          line: ln,
          col: Math.max(1, idx + 1),
          kind: isLocalScope ? 'variable' : (lineIndent <= 4 ? 'field' : 'variable'),
          indent: lineIndent,
          isLocalScope,
        }
        if (!isLocalScope && lineIndent <= 4 && topVarCandidate === null) {
          topVarCandidate = hit
        }
        if (clickLine1 > 0 && ln <= clickLine1) {
          nearestLocalAbove = hit
        }
        matchedDecl = true
        break
      }
    }
    if (matchedDecl) continue

    if (clickLine1 > 0 && ln <= clickLine1 && clickLine1 - ln <= 120 && (!STATEMENT_HEAD_KEYWORDS.has(headWord) || headWord === 'catch') && paramRe.test(raw)) {
      const idx = raw.indexOf(clean)
      nearestLocalAbove = {
        line: ln,
        col: Math.max(1, idx + 1),
        kind: 'parameter',
        indent: lineIndent,
        isLocalScope: true,
      }
    }
  }

  // Prefer a local/parameter declaration in the enclosing block above the click,
  // unless a class/method/function/top-level field is the true match.
  if (nearestLocalAbove !== null && nearestLocalAbove.isLocalScope) {
    // Verify no unindented closing brace closed that block before `clickLine1`
    const closeThreshold = nearestLocalAbove.indent > 4 ? 4 : 0
    let blockClosed = false
    for (let ln = nearestLocalAbove.line + 1; ln < clickLine1; ln += 1) {
      const t = state.doc.line(ln).text
      const closeRe = closeThreshold === 0 ? /^\}\s*$/ : /^\s{0,4}\}\s*$/
      if (closeRe.test(t)) {
        blockClosed = true
        break
      }
    }
    if (!blockClosed) return nearestLocalAbove
  }
  return topCandidate ?? topVarCandidate ?? nearestLocalAbove
}

const JS_STOP_LIKE = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'synchronized'])

/**
 * Hybrid Go-to-Definition command (`F12`, context menu, and `Ctrl+Click`):
 * - Syncs unsaved buffer edits before querying Hot LSP;
 * - Bounds Hot LSP `textDocument/definition` wait to `1,500 ms` (`Promise.race`)
 *   so slow/waking servers never block navigation for 30s–10m or fail with
 *   `Request timed out`;
 * - Falls back instantaneously (< 1 ms) to live in-memory same-buffer
 *   declarations (`resolveSameBufferDefinition`) and then to persistent
 *   SQLite / CodeGraph cold index (`store.jumpViaSqliteIndex`);
 * - Opens Find Usages automatically when `Ctrl+Click` / `F12` targets the
 *   declaration line itself.
 *
 * @param {any} view CodeMirror EditorView
 * @param {any} store CodeIntelStore
 * @returns {boolean}
 */
export function hybridGoToDefinition(view, store) {
  if (!view || !store) return false
  // Defer confirmCodeIntent to microtask so mousedown never triggers a
  // synchronous re-entrant EditorView compartment reconfiguration.
  queueMicrotask(() => {
    try { store.confirmCodeIntent?.() } catch { /* ignore */ }
  })
  const activePath = store.activeDocumentPath?.() ?? ''
  const head = view.state.selection.main.head
  const hit = symbolRangeAt(view.state, head)
  const sym = hit?.text ?? identifierAt(view.state, head) ?? null
  const lineObj = view.state.doc.lineAt(head)
  const line1 = lineObj.number
  const character0 = Math.max(0, head - lineObj.from)

  const localDef = (sym && !COLD_HOVER_SKIP_WORDS.has(sym))
    ? resolveSameBufferDefinition(view.state, sym, head, line1)
    : null

  // Fast-path 1 (< 1 ms, zero IPC): enclosing local variables and parameters
  // are lexically scoped to the current buffer — jump immediately or open
  // local-scoped Find Usages when clicking the declaration line itself.
  if (localDef !== null && activePath !== '' && localDef.isLocalScope === true) {
    if (localDef.line !== line1) {
      store.openFile?.(activePath, { line: localDef.line, column: localDef.col })
      return true
    }
    return hybridFindUsages(view, store, { localDef })
  }

  // Fast-path 2 (< 1 ms): clicking directly on a non-import declaration line
  // (`class`, `method`, `function`, `field`) opens Find Usages right away
  // without waiting for a redundant `textDocument/definition` round-trip.
  if (localDef !== null && localDef.line === line1 && localDef.kind !== 'import') {
    return hybridFindUsages(view, store, { localDef })
  }

  const runLocalAndColdFallback = async () => {
    if (!sym || COLD_HOVER_SKIP_WORDS.has(sym)) return false
    if (localDef !== null && activePath !== '') {
      if (localDef.line !== line1 && localDef.kind !== 'import') {
        store.openFile?.(activePath, { line: localDef.line, column: localDef.col })
        return true
      }
      if (localDef.kind === 'import') {
        const jumped = await store.jumpViaSqliteIndex?.(sym, line1)
        if (jumped) return true
      }
      if (localDef.line === line1) {
        hybridFindUsages(view, store, { localDef })
        return true
      }
    }
    const jumped = await store.jumpViaSqliteIndex?.(sym, line1)
    if (jumped) return true
    if (localDef !== null && activePath !== '' && localDef.line !== line1) {
      store.openFile?.(activePath, { line: localDef.line, column: localDef.col })
      return true
    }
    return false
  }

  const client = activePath ? clientForFile(activePath) : null
  if (semanticDefinitionAvailable()
    && isHotLspCapabilityReady(store, activePath, 'definitionProvider', view)
    && client !== null
    && typeof client.request === 'function') {
    const uri = store.state?.activeDocumentUri || fileUriOf(activePath)
    if (uri) {
      const raceMs = (localDef !== null && localDef.kind !== 'import')
        ? HOT_SAME_BUFFER_RACE_MS
        : HOT_DEFINITION_RACE_MS
      void (async () => {
        try {
          try {
            const library = lspLibrary()
            const plugin = library?.LSPPlugin?.get?.(view)
            if (plugin?.client?.sync) plugin.client.sync()
            else client.sync?.()
          } catch { /* ignore sync errors */ }

          const raw = await Promise.race([
            client.request('textDocument/definition', {
              textDocument: { uri },
              position: { line: line1 - 1, character: character0 },
            }),
            new Promise((_, rejectTimeout) => {
              const timer = setTimeout(() => rejectTimeout(new Error('definition-fast-race-timeout')), raceMs)
              timer.unref?.()
            }),
          ])
          const locs = normalizeDefinitionLocations(raw)
          if (locs.length > 0) {
            let chosen = locs[0]
            let absTarget = pathOfFileUri(chosen.uri)
            if (absTarget && activePath !== '' && sameScopePath(absTarget, activePath) && chosen.line1 === line1) {
              if (locs.length > 1) {
                chosen = locs[1]
                absTarget = pathOfFileUri(chosen.uri)
              } else {
                hybridFindUsages(view, store, { localDef })
                return
              }
            }
            if (absTarget && store.openFile) {
              store.openFile(absTarget, { line: chosen.line1, column: chosen.column1 })
              return
            }
          }
        } catch {
          /* fall through immediately to instant same-buffer + SQLite cold index */
        }
        await runLocalAndColdFallback()
      })()
      return true
    }
  }

  if (!sym || COLD_HOVER_SKIP_WORDS.has(sym)) return false
  void runLocalAndColdFallback()
  return true
}

/**
 * Unified 3-Source Hybrid Semantic Find Usages command (`Alt+F7` & context menu):
 * merges live in-memory open buffers (< 2 ms) + Hot LSP `textDocument/references`
 * + SQLite/CodeGraph AST reference graph + bounded workspace source-code usages
 * progressively into SearchPopup with exact `(line, column)` jump landing.
 *
 * @param {any} view CodeMirror EditorView
 * @param {any} store CodeIntelStore
 * @param {{ localDef?: { line: number, col: number, kind: string, isLocalScope?: boolean } | null }} [options]
 * @returns {boolean}
 */
export function hybridFindUsages(view, store, options = {}) {
  if (!view || !store) return false
  queueMicrotask(() => {
    try { store.confirmCodeIntent?.() } catch { /* ignore */ }
  })
  const activePath = store.activeDocumentPath?.() ?? ''
  const head = view.state.selection.main.head
  const hit = symbolRangeAt(view.state, head)
  const sym = hit?.text ?? identifierAt(view.state, head) ?? null
  if (!sym) return false
  const lineObj = view.state.doc.lineAt(hit ? hit.from : head)
  const line1 = lineObj.number
  const line0 = line1 - 1
  const character0 = Math.max(0, (hit ? hit.from : head) - lineObj.from)
  const uri = store.state?.activeDocumentUri || fileUriOf(activePath)
  const resolvedLocal = options.localDef !== undefined
    ? options.localDef
    : resolveSameBufferDefinition(view.state, sym, head, line1)
  const isLocalSymbol = Boolean(
    resolvedLocal
    && resolvedLocal.isLocalScope === true
    && resolvedLocal.line <= line1,
  )
  const liveContent = view.state.doc.length <= 2 * 1024 * 1024
    ? view.state.doc.toString()
    : ''
  if (typeof store.findSemanticUsages === 'function') {
    void store.findSemanticUsages({
      symbol: sym,
      uri,
      activePath,
      line0,
      character0,
      liveContent,
      isLocalSymbol,
    })
    return true
  }
  void store.findReferencesViaSqliteIndex?.(sym)
  return true
}

/**
 * Build the DOM card for a SQLite / CodeGraph cold hover result using XSS-safe
 * DOM nodes matching `.cm-lsp-hover-tooltip`.
 * @param {any} payload
 * @returns {HTMLElement}
 */
function renderColdHoverCard(payload) {
  const wrap = document.createElement('div')
  wrap.className = 'cm-lsp-hover-tooltip cm-lsp-documentation cm-sqlite-cold-hover'

  const header = document.createElement('div')
  header.className = 'cm-sqlite-hover-head'

  const loc = document.createElement('span')
  loc.className = 'cm-sqlite-hover-loc'
  loc.textContent = payload.path
    ? `${payload.kind || 'symbol'} · ${payload.path}:${payload.line}`
    : (payload.kind || 'symbol')
  header.appendChild(loc)

  const badge = document.createElement('span')
  badge.className = 'cm-sqlite-hover-badge'
  badge.textContent = payload.backend === 'codegraph' ? 'CodeGraph' : 'SQLite'
  header.appendChild(badge)
  wrap.appendChild(header)

  if (payload.signature) {
    const pre = document.createElement('pre')
    pre.className = 'cm-lsp-signature'
    const code = document.createElement('code')
    code.textContent = String(payload.signature)
    pre.appendChild(code)
    wrap.appendChild(pre)
  }

  if (payload.docstring) {
    const doc = document.createElement('p')
    doc.className = 'cm-sqlite-hover-doc'
    doc.textContent = String(payload.docstring)
    wrap.appendChild(doc)
  }

  return wrap
}

/**
 * CodeMirror 6 Hover Tooltip extension backed by SQLite / CodeGraph cold index
 * whenever Hot LSP hover is not currently live for the file.
 * @param {any} store
 * @returns {any}
 */
export function sqliteColdHoverExtension(store) {
  return hoverTooltip(async (view, pos) => {
    const root = store?.state?.root ?? ''
    if (!root || typeof document === 'undefined') return null
    const activePath = store?.activeDocumentPath?.() ?? ''
    if (isHotLspCapabilityReady(store, activePath, 'hoverProvider', view)) {
      return null
    }
    const hit = symbolRangeAt(view.state, pos)
    if (!hit || hit.text.length < 2 || COLD_HOVER_SKIP_WORDS.has(hit.text)) return null
    const line = view.state.doc.lineAt(hit.from).number
    try {
      const res = await call('index.hover', {
        root,
        filePath: activePath,
        symbol: hit.text,
        line,
      })
      if (!res?.found) return null
      return {
        pos: hit.from,
        end: hit.to,
        above: true,
        create() {
          return { dom: renderColdHoverCard(res) }
        },
      }
    } catch {
      return null
    }
  }, { hoverTime: 280 })
}

/**
 * Detect member-access completion context (`receiver.` / `receiver.prefix` /
 * `receiver::prefix` / `receiver->prefix`) immediately before `pos`.
 *
 * @param {any} state CodeMirror EditorState
 * @param {number} pos cursor offset
 * @returns {{ isMember: boolean, receiver: string, prefix: string, from: number, to: number } | null}
 */
export function extractMemberCompletionContext(state, pos) {
  if (!state?.doc || !Number.isInteger(pos) || pos < 0 || pos > state.doc.length) return null
  const line = state.doc.lineAt(pos)
  const before = line.text.slice(0, pos - line.from)
  if (before.length > 500) return null
  // Ignore number literals (`3.14`), ellipsis (`..`), and optional chaining without identifier
  if (/\d\.$|\.\.$/.test(before)) return null
  const memberMatch = /(?:([A-Za-z_$][\w$]*)(?:\s*\([^()]{0,80}\))?\s*(?:\?\.|\.|::|->))([A-Za-z_$][\w$]*)?$/.exec(before)
  if (memberMatch) {
    const receiver = memberMatch[1] ?? ''
    const prefix = memberMatch[2] ?? ''
    return {
      isMember: true,
      receiver,
      prefix,
      from: pos - prefix.length,
      to: pos,
    }
  }
  const wordMatch = /([A-Za-z_$][\w$]*)$/.exec(before)
  if (wordMatch) {
    const prefix = wordMatch[1]
    return {
      isMember: false,
      receiver: '',
      prefix,
      from: pos - prefix.length,
      to: pos,
    }
  }
  return null
}

/**
 * Infer the class/type name of `receiver` from the live editor buffer in < 1 ms.
 * Handles `this`/`self`/`cls`, `new Type(...)`, `var: Type`, `Type var = ...`,
 * and static `ClassName.`.
 *
 * @param {any} state CodeMirror EditorState
 * @param {string} receiver
 * @param {number} pos
 * @returns {string}
 */
export function inferReceiverTypeInBuffer(state, receiver, pos = 0) {
  const clean = typeof receiver === 'string' ? receiver.trim() : ''
  if (!state?.doc || clean === '') return ''
  const clickLine = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length))).number
  const maxScan = Math.min(state.doc.lines, 1500)

  if (clean === 'this' || clean === 'self' || clean === 'cls') {
    for (let ln = Math.min(clickLine, maxScan); ln >= 1; ln -= 1) {
      const text = state.doc.line(ln).text
      if (text.length > 400) continue
      const cls = /^\s*(?:export\s+)?(?:default\s+)?(?:public\s+|protected\s+|private\s+|abstract\s+|final\s+|static\s+)*(?:class|struct|record|impl(?:\s*<[^>]*>)?)\s+([A-Za-z_$][\w$]*)/.exec(text)
      if (cls) return cls[1]
    }
    return ''
  }

  const esc = escapeRegExp(clean)
  const newAssignRe = new RegExp(`\\b${esc}\\b\\s*(?::\\s*([A-Za-z_$][\\w$]*))?\\s*=\\s*(?:await\\s+)?new\\s+([A-Za-z_$][\\w$]*)`)
  const tsAnnotRe = new RegExp(`\\b${esc}\\s*\\??:\\s*([A-Za-z_$][\\w$]*)`)
  const cTypedRe = new RegExp(`\\b([A-Z][A-Za-z0-9_$]*)(?:\\s*<[^>]{1,80}>)?\\s+${esc}\\b\\s*(?:=|;|,|\\))`)
  const pyCallAssignRe = new RegExp(`^\\s*(?:self\\.)?${esc}\\s*=\\s*([A-Z][A-Za-z0-9_]*)\\s*\\(`)

  for (let ln = Math.min(clickLine, maxScan); ln >= 1; ln -= 1) {
    const text = state.doc.line(ln).text
    if (text.length === 0 || text.length > 500 || !text.includes(clean)) continue
    let m = newAssignRe.exec(text)
    if (m) return m[2] || m[1] || clean
    m = tsAnnotRe.exec(text)
    if (m) return m[1]
    m = cTypedRe.exec(text)
    if (m) return m[1]
    m = pyCallAssignRe.exec(text)
    if (m) return m[1]
  }
  return clean
}

/**
 * Extract methods & fields from the live active buffer (matching `targetContainer`
 * when specified, plus built-in JDK/JS stdlib members for instant offline/waking UX).
 *
 * @param {any} state
 * @param {string} targetContainer
 * @param {string} prefix
 * @returns {Array<{ label: string, kind: string, detail?: string, containerMatched?: boolean }>}
 */
export function extractLiveBufferMembers(state, targetContainer = '', prefix = '') {
  const lowerTarget = String(targetContainer ?? '').trim().toLowerCase()
  const lowerPrefix = String(prefix ?? '').trim().toLowerCase()
  const out = []
  const seen = new Set()

  const add = (label, kind, detail = '', containerMatched = false) => {
    if (!label || JS_STOP_LIKE.has(label) || label === 'constructor') return
    if (lowerPrefix !== '' && !label.toLowerCase().startsWith(lowerPrefix)) return
    const key = `${label}::${kind}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ label, kind, detail, containerMatched })
  }

  if (lowerTarget && BUILTIN_RECEIVER_MEMBERS[lowerTarget]) {
    for (const item of BUILTIN_RECEIVER_MEMBERS[lowerTarget]) {
      add(item.label, item.kind, item.detail, true)
    }
  }

  if (!state?.doc) return out
  const maxLines = Math.min(state.doc.lines, 1600)
  let currentContainer = ''
  for (let ln = 1; ln <= maxLines; ln += 1) {
    const raw = state.doc.line(ln).text
    if (raw.length === 0 || raw.length > 500) continue
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue
    if (/^\}/.test(raw)) { currentContainer = ''; continue }

    const cls = /^\s*(?:export\s+)?(?:default\s+)?(?:public\s+|protected\s+|private\s+|abstract\s+|final\s+|static\s+)*(?:class|interface|enum|struct|record|impl)\s+([A-Za-z_$][\w$]*)/.exec(raw)
    if (cls) {
      currentContainer = cls[1]
      continue
    }

    const containerMatched = lowerTarget !== '' && currentContainer.toLowerCase() === lowerTarget
    const pyMethod = /^\s+(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(raw)
    if (pyMethod) {
      add(pyMethod[1], 'method', currentContainer || 'method', containerMatched)
      continue
    }
    const selfProp = /^\s+self\.([A-Za-z_]\w*)\s*(?::[^=]+)?=/.exec(raw)
    if (selfProp) {
      add(selfProp[1], 'property', currentContainer || 'property', containerMatched)
      continue
    }
    const methodMatch = /^\s{2,16}(?:@[A-Za-z_]\w*(?:\([^)]*\))?\s+)*(?:public\s+|protected\s+|private\s+|static\s+|final\s+|abstract\s+|synchronized\s+|async\s+|get\s+|set\s+)*(?:[A-Za-z_][\w:<>,.\[\]\s*&?]{0,80}\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*?(?:\{\s*$|throws\s+[A-Za-z_]|\)\s*$)/.exec(raw)
    if (methodMatch) {
      add(methodMatch[1], 'method', currentContainer || 'method', containerMatched)
      continue
    }
    if (currentContainer !== '') {
      const fieldMatch = /^\s{2,16}(?:public\s+|protected\s+|private\s+|static\s+|final\s+|readonly\s+|volatile\s+)+(?:[A-Za-z_][\w:<>,.\[\]\s*&?]{0,80}\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*[^=;]+|=\s*[^;]+|;)/.exec(raw)
      if (fieldMatch) {
        add(fieldMatch[1], 'field', currentContainer, containerMatched)
      }
    }
  }

  if (out.some(item => item.containerMatched)) {
    return out.filter(item => item.containerMatched)
  }
  return out
}

/**
 * Proactively trigger CodeMirror autocomplete & wake hibernated LSP whenever the
 * user types a member-access operator (`.`, `::`, `->`) after an expression.
 *
 * @param {any} store
 * @returns {any}
 */
export function memberAccessCompletionTrigger(store) {
  return EditorView.updateListener.of((update) => {
    if (!update.docChanged) return
    const isTyping = update.transactions.some(tr => tr.isUserEvent('input.type') || tr.isUserEvent('input'))
    if (!isTyping) return
    const pos = update.state.selection.main.head
    if (!update.state.selection.main.empty || pos <= 1) return
    const ctx = extractMemberCompletionContext(update.state, pos)
    if (!ctx || !ctx.isMember || ctx.prefix !== '') return
    queueMicrotask(() => {
      try { store?.confirmCodeIntent?.() } catch { /* ignore */ }
      try {
        const status = completionStatus(update.view.state)
        if (status !== 'active' && status !== 'pending') {
          startCompletion(update.view)
        }
      } catch { /* view may be unmounted */ }
    })
  })
}

/**
 * CodeMirror 6 Completion source backed by live-buffer analysis + SQLite /
 * CodeGraph project symbols (including `class.method` member completions!)
 * whenever Hot LSP completion is not currently ready for the file.
 * @param {any} store
 * @returns {any}
 */
export function sqliteColdCompletionExtension(store) {
  const source = async (context) => {
    const activePath = store?.activeDocumentPath?.() ?? ''
    if (isHotLspCapabilityReady(store, activePath, 'completionProvider', context?.view ?? null)) {
      return null
    }
    const parsed = extractMemberCompletionContext(context.state, context.pos)
    if (!parsed) return null
    if (!parsed.isMember && parsed.prefix.length < 2 && !context.explicit) {
      return null
    }

    const prefix = parsed.prefix
    const inferredReceiver = parsed.isMember
      ? inferReceiverTypeInBuffer(context.state, parsed.receiver, context.pos)
      : ''
    const liveMembers = parsed.isMember
      ? extractLiveBufferMembers(context.state, inferredReceiver || parsed.receiver, prefix)
      : []

    const root = store?.state?.root ?? ''
    let indexItems = []
    if (root) {
      try {
        const res = await call('index.completions', {
          root,
          filePath: activePath,
          prefix,
          receiver: inferredReceiver || parsed.receiver,
          memberAccess: parsed.isMember,
          limit: 45,
        })
        if (Array.isArray(res?.items)) indexItems = res.items
      } catch {
        indexItems = []
      }
    }

    const hasExactIndexContainer = parsed.isMember && indexItems.some(i => i.containerMatched === true)
    const hasExactLiveContainer = parsed.isMember && liveMembers.some(i => i.containerMatched === true)
    const merged = new Map()

    for (const item of liveMembers) {
      if (hasExactIndexContainer && !item.containerMatched) continue
      const key = `${item.label}::${item.kind}`
      merged.set(key, {
        label: item.label,
        kind: item.kind,
        detail: item.detail || item.kind,
        sameFile: true,
        exported: true,
        containerMatched: item.containerMatched === true,
      })
    }
    for (const item of indexItems) {
      if (hasExactLiveContainer && !hasExactIndexContainer && !item.containerMatched) continue
      const key = `${item.label}::${item.kind}`
      if (!merged.has(key)) {
        merged.set(key, item)
      }
    }

    const finalItems = [...merged.values()]
    if (finalItems.length === 0) return null
    const options = finalItems.map((item) => {
      const rankHint = item.containerMatched ? 16 : (item.sameFile ? 12 : (item.exported ? 8 : 4))
      const option = {
        label: item.label,
        type: cmTypeOfKind(item.kind),
        detail: item.detail ? ` ${item.detail}` : undefined,
        info: item.docstring || item.signature || undefined,
      }
      return {
        ...option,
        boost: completionBoostFor(option, prefix, rankHint),
      }
    })
    return {
      from: parsed.from,
      to: parsed.to,
      options,
    }
  }
  return EditorState.languageData.of(() => [{ autocomplete: source }])
}
