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
import { EditorState } from '@codemirror/state'
import { hoverTooltip } from '@codemirror/view'
import { call } from './api.js'
import { identifierAt, identifierRangeAt } from './ctrl-hover.js'
import { completionBoostFor } from './lsp-completion.js'
import { lspLibrary } from './lsp-lib.js'
import { clientForFile, semanticDefinitionAvailable, semanticUsagesAvailable } from './lsp-session.js'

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
  const hostState = store?.state?.lsp?.state ?? 'idle'
  if (hostState !== 'ready') return false
  const client = activePath ? clientForFile(activePath) : null
  if (!client || client.connected !== true) return false
  const caps = client.serverCapabilities
  if (!caps || !caps[capabilityName]) return false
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
 * Hybrid Go-to-Definition command (`F12`, context menu, and `Ctrl+Click` fallback):
 * prefers Hot LSP when ready or wakeable with capabilities; falls back
 * instantaneously to SQLite / CodeGraph cold index otherwise.
 *
 * @param {any} view CodeMirror EditorView
 * @param {any} store CodeIntelStore
 * @returns {boolean}
 */
export function hybridGoToDefinition(view, store) {
  if (!view || !store) return false
  store.confirmCodeIntent?.()
  const activePath = store.activeDocumentPath?.() ?? ''
  const library = lspLibrary()
  if (library !== null
    && semanticDefinitionAvailable()
    && isHotLspCapabilityReady(store, activePath, 'definitionProvider', view)) {
    return library.jumpToDefinition(view)
  }
  const head = view.state.selection.main.head
  const sym = identifierAt(view.state, head) ?? plainWordRangeAt(view.state, head)?.text ?? null
  if (!sym || COLD_HOVER_SKIP_WORDS.has(sym)) return false
  const line = view.state.doc.lineAt(head).number
  void store.jumpViaSqliteIndex?.(sym, line)
  return true
}

/**
 * Hybrid Find Usages command (`Alt+F7` and context menu):
 * uses Hot LSP `textDocument/references` when ready; falls back to SQLite /
 * CodeGraph AST reference graph (and then whole-word text search if empty).
 *
 * @param {any} view CodeMirror EditorView
 * @param {any} store CodeIntelStore
 * @returns {boolean}
 */
export function hybridFindUsages(view, store) {
  if (!view || !store) return false
  store.confirmCodeIntent?.()
  const activePath = store.activeDocumentPath?.() ?? ''
  const library = lspLibrary()
  if (library !== null
    && semanticUsagesAvailable()
    && isHotLspCapabilityReady(store, activePath, 'referencesProvider', view)) {
    return library.findReferences(view)
  }
  const head = view.state.selection.main.head
  const sym = identifierAt(view.state, head) ?? plainWordRangeAt(view.state, head)?.text ?? null
  if (!sym) return false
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
 * CodeMirror 6 Completion source backed by SQLite / CodeGraph project symbols
 * whenever Hot LSP completion is not currently live for the file.
 * @param {any} store
 * @returns {any}
 */
export function sqliteColdCompletionExtension(store) {
  const source = async (context) => {
    const root = store?.state?.root ?? ''
    if (!root) return null
    const activePath = store?.activeDocumentPath?.() ?? ''
    if (isHotLspCapabilityReady(store, activePath, 'completionProvider', context?.view ?? null)) {
      return null
    }
    const word = context.matchBefore(/[A-Za-z_$][\w$]*/)
    if (!word) return null
    if (word.to - word.from < 2 && !context.explicit) return null
    const prefix = word.text
    try {
      const res = await call('index.completions', {
        root,
        filePath: activePath,
        prefix,
        limit: 45,
      })
      const items = Array.isArray(res?.items) ? res.items : []
      if (items.length === 0) return null
      const options = items.map((item) => {
        const rankHint = item.sameFile ? 12 : (item.exported ? 8 : 4)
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
        from: word.from,
        to: word.to,
        options,
      }
    } catch {
      return null
    }
  }
  return EditorState.languageData.of(() => [{ autocomplete: source }])
}
