/**
 * The code surface (CodeMirror 6), used for both editing and read-only
 * viewing.
 *
 * A read-only CodeMirror still supports native selection, Ctrl+A and Ctrl+C,
 * which is exactly the baseline a code viewer must provide. The document is
 * seeded from the tab's draft; every change flows back through `onChange`.
 * The FindBar gets a small imperative controller instead of CodeMirror's
 * English default panel.
 *
 * The core knows NOTHING about code intelligence (PRD-v6 D8): there is no
 * completion, no language-server client and no navigation to a definition in
 * this file. What the editor offers the plugins is the SEAM: the extensions,
 * the key bindings and the commands they register arrive through
 * `contract.editor` and are installed into the compartments of this editor.
 *
 * The grammar of the open file is fetched on demand (PRD-v5 PERF-03): the
 * thirteen language packages are a quarter of the client bundle, and only one
 * of them is needed at a time. The editor therefore renders without
 * highlighting until the package of the file arrives.
 *
 * Two shortcuts of the language-server library are deliberately *not*
 * installed: `renameKeymap` (F2) and `formatKeymap` (Shift-Alt-f) would
 * collide with the workbench shortcuts (PRD §0.2 #6).
 *
 * The folding of the buffer (R3) belongs to the core as well: it is a general
 * editing ability like the automatic closing of the brackets, and not code
 * intelligence - the workbench alone must be able to fold a JSON file. The
 * folding APIs (`codeFolding`, `foldGutter`, `foldAll`, `unfoldAll`) are part
 * of `@codemirror/language` and therefore already in the bundle: installing
 * them costs nothing.
 *
 * The core also owns the PROMISE of the editing: in edit mode the content of
 * the file is 100 % faithful. The guard of that promise lives in
 * `editor-fidelity.js` and is installed with the other extensions - a plugin
 * that installs a destructive extension must not be able to rewrite the text
 * of the user behind the back of the workbench.
 */
import React, { useEffect, useRef, useState } from 'react'
import { EditorState, Compartment, StateEffect, StateField } from '@codemirror/state'
import {
  Decoration, EditorView, ViewPlugin, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars,
} from '@codemirror/view'
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab, insertNewline } from '@codemirror/commands'
import { forEachDiagnostic } from '@codemirror/lint'
import { SearchCursor, SearchQuery, setSearchQuery, search, selectNextOccurrence } from '@codemirror/search'
import {
  bracketMatching, codeFolding, foldEffect, foldGutter, foldKeymap, foldAll, foldedRanges, unfoldAll,
  indentOnInput, syntaxHighlighting, HighlightStyle, language,
} from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { findMatches, replaceAllMatches } from './find.js'
import { extensionCompartment, keymapCompartment } from './editor-seam.js'
import { fidelityGuard } from './editor-fidelity.js'
import { blameField, blameGutter, blameMapOf, setBlameAnnotations } from './blame-gutter.js'
import { vcsChangesField, vcsChangeGutter, setVcsChanges, computeVcsChanges, rollbackVcsHunk } from './vcs-gutter.js'
import {
  extendAstSelection, shrinkAstSelection, duplicateLineOrSelection, deleteLineJetBrains,
  moveLineDelta, startNewLineBelow, toggleLineComment,
} from './jetbrains-editor.js'
import { extractFileSymbols } from './file-symbols.js'
import { ChevronDown, ChevronUp, ContextMenu, ErrorBoundary } from './ui.jsx'
import { IconClose, IconRestore } from './icons.jsx'
import { SLOT_KEYS } from '../contract/index.js'

/**
 * The compartment that holds the grammar of the document.
 *
 * The grammar arrives asynchronously (it is fetched on demand, see
 * `LANGUAGE_PACKAGES`), so it lives in a compartment: the editor renders
 * without highlighting until the package arrives, and the compartment then
 * takes the grammar in place. A file that changes its language gets the
 * grammar of the new language - the old one is taken away first.
 */
/** Extract bounded error/warning diagnostics from a CodeMirror EditorState. */
function extractStateDiagnostics(editorState, filePath) {
  if (!editorState || typeof filePath !== 'string' || filePath === '') return []
  const out = []
  try {
    forEachDiagnostic(editorState, (diag, from) => {
      if (out.length >= 20) return
      const sev = String(diag?.severity ?? '')
      if (sev !== 'error' && sev !== 'warning') return
      const line = editorState.doc.lineAt(Math.max(0, Math.min(from, editorState.doc.length))).number
      out.push({
        path: filePath,
        line,
        severity: sev,
        message: String(diag.message ?? '').trim().slice(0, 240),
        source: String(diag.source ?? '').trim().slice(0, 40),
      })
    })
  } catch { /* ignore when lint field is absent */ }
  return out
}

const languageCompartment = new Compartment()

/**
 * The compartment that holds the inline annotate column.
 *
 * The annotation is switched on and off while the document is open, and it is
 * a gutter of its own (left of the line numbers, see `blame-gutter.js`), so it
 * lives in a compartment: reconfiguring it must not rebuild the document nor
 * touch the undo history.
 */
const blameCompartment = new Compartment()
const vcsCompartment = new Compartment()
const presetKeymapCompartment = new Compartment()

/**
 * Target-line arrival highlight pulse when jumping from Go to Definition,
 * Find Usages, Global Search, Problems, or Go to Line.
 */
export const setJumpArrivalLine = StateEffect.define()
const jumpArrivalMark = Decoration.line({ class: 'cm-jump-arrival-line' })
const jumpArrivalField = StateField.define({
  create: () => Decoration.none,
  update(decorations, tr) {
    let next = decorations.map(tr.changes)
    for (const effect of tr.effects) {
      if (!effect.is(setJumpArrivalLine)) continue
      const lineNum = effect.value
      if (!Number.isInteger(lineNum) || lineNum <= 0 || tr.state.doc.lines <= 0) {
        next = Decoration.none
      } else {
        const clamped = Math.min(Math.max(1, lineNum), tr.state.doc.lines)
        const lineObj = tr.state.doc.line(clamped)
        next = Decoration.set([jumpArrivalMark.range(lineObj.from)])
      }
    }
    return next
  },
  provide: field => EditorView.decorations.from(field),
})

const ASCII_WORD_CHAR = /[A-Za-z0-9_$]/
const ASCII_WORD_ONLY = /^[A-Za-z0-9_$]+$/
const MAX_SELECTION_MATCHES = 250
const selectionMatchMark = Decoration.mark({ class: 'cm-selectionMatch' })

function isAsciiWordBoundary(doc, from, to) {
  const before = from > 0 ? doc.sliceString(from - 1, from) : ''
  const after = to < doc.length ? doc.sliceString(to, to + 1) : ''
  return (before === '' || !ASCII_WORD_CHAR.test(before))
    && (after === '' || !ASCII_WORD_CHAR.test(after))
}

/**
 * Collect visible occurrences matching the active single-line selection
 * (Notepad++-style smart chunk/identifier highlighting).
 *
 * - Pure ASCII identifier selections bounded by word boundaries match whole
 *   identifiers only (so selecting `count` or `id` does not light up `account`
 *   or `void`).
 * - Arbitrary chunk sequences (`running.get()`, `count == 10`), sub-word
 *   slices, and CJK text match all identical character sequences.
 * - Pure whitespace, multi-line selections, and selections outside [2, 200]
 *   chars are ignored; scanning is strictly bounded to `visibleRanges`.
 *
 * @param {EditorState} state
 * @param {ReadonlyArray<{ from: number, to: number }>} [visibleRanges]
 * @param {number} [maxMatches]
 * @returns {Array<{ from: number, to: number }>}
 */
export function collectSelectionMatchRanges(state, visibleRanges, maxMatches = MAX_SELECTION_MATCHES) {
  if (!state?.selection || state.selection.ranges.length !== 1) return []
  const main = state.selection.main
  if (main.empty) return []
  const len = main.to - main.from
  if (len < 2 || len > 200) return []
  const query = state.sliceDoc(main.from, main.to)
  if (query.trim() === '' || query.includes('\n') || query.includes('\r')) return []
  const wholeAsciiWord = ASCII_WORD_ONLY.test(query) && isAsciiWordBoundary(state.doc, main.from, main.to)
  const ranges = Array.isArray(visibleRanges) && visibleRanges.length > 0
    ? visibleRanges
    : [{ from: 0, to: state.doc.length }]
  const matches = []
  let lastTo = -1
  for (const part of ranges) {
    const start = Math.max(0, part.from)
    const end = Math.min(state.doc.length, part.to)
    if (end <= start) continue
    const cursor = new SearchCursor(state.doc, query, start, end)
    while (!cursor.next().done) {
      const { from, to } = cursor.value
      if (from < lastTo) continue
      if (from < main.to && to > main.from) continue
      if (wholeAsciiWord && !isAsciiWordBoundary(state.doc, from, to)) continue
      matches.push({ from, to })
      lastTo = to
      if (matches.length > maxMatches) return []
    }
  }
  return matches
}

const selectionMatchHighlighter = ViewPlugin.fromClass(class {
  constructor(view) {
    this.decorations = this.compute(view)
  }
  update(update) {
    if (update.selectionSet || update.docChanged || update.viewportChanged) {
      this.decorations = this.compute(update.view)
    }
  }
  compute(view) {
    const hits = collectSelectionMatchRanges(view.state, view.visibleRanges)
    if (hits.length === 0) return Decoration.none
    return Decoration.set(hits.map(hit => selectionMatchMark.range(hit.from, hit.to)))
  }
}, {
  decorations: plugin => plugin.decorations,
})

/**
 * A callback that does nothing.
 *
 * The extension list is built by a function of its own (see
 * `editorExtensions`), and the function must work without the component - so
 * the callbacks it needs have a default that does nothing.
 */
const NOOP_REF = { current: () => {} }

/**
 * The language packages, loaded on demand.
 *
 * The thirteen packages and the parsers they pull in are about a quarter of
 * the client bundle, and a session uses one of them at a time (PRD-v5
 * PERF-03). Every entry is therefore a *loader*, not the package itself: a
 * static import of a package anywhere in the module graph would put all of
 * them back into the bundle.
 *
 * The key is the language of the file; the loader resolves to the CodeMirror
 * extension of that language.
 */
const LANGUAGE_PACKAGES = {
  javascript: () => import('@codemirror/lang-javascript').then(module => module.javascript()),
  'javascript-jsx': () => import('@codemirror/lang-javascript').then(module => module.javascript({ jsx: true })),
  'javascript-ts': () => import('@codemirror/lang-javascript').then(module => module.javascript({ typescript: true })),
  'javascript-tsx': () => import('@codemirror/lang-javascript').then(module => module.javascript({ typescript: true, jsx: true })),
  json: () => import('@codemirror/lang-json').then(module => module.json()),
  markdown: () => import('@codemirror/lang-markdown').then(module => module.markdown()),
  python: () => import('@codemirror/lang-python').then(module => module.python()),
  java: () => import('@codemirror/lang-java').then(module => module.java()),
  css: () => import('@codemirror/lang-css').then(module => module.css()),
  html: () => import('@codemirror/lang-html').then(module => module.html()),
  sql: () => import('@codemirror/lang-sql').then(module => module.sql()),
  yaml: () => import('@codemirror/lang-yaml').then(module => module.yaml()),
  xml: () => import('@codemirror/lang-xml').then(module => module.xml()),
  cpp: () => import('@codemirror/lang-cpp').then(module => module.cpp()),
  go: () => import('@codemirror/lang-go').then(module => module.go()),
  rust: () => import('@codemirror/lang-rust').then(module => module.rust()),
}

/**
 * The language of one file path.
 *
 * The key names the package of `LANGUAGE_PACKAGES`; `''` means "plain text" -
 * no package, no grammar, and the editor stays unhighlighted.
 *
 * @param {string} path the path of the file
 * @returns {string} the key of the language, or `''`
 */
export function languageKeyForPath(path) {
  const raw = String(path ?? '')
  const lower = raw.toLowerCase()
  const base = lower.split(/[\\/]/).pop() ?? lower
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'yaml'
  const dot = lower.lastIndexOf('.')
  const ext = dot < 0 ? '' : lower.slice(dot)
  switch (ext) {
    case '.js': case '.mjs': case '.cjs': case '.graphql': case '.gql': return 'javascript'
    case '.jsx': return 'javascript-jsx'
    case '.ts': case '.mts': case '.cts': return 'javascript-ts'
    case '.tsx': return 'javascript-tsx'
    case '.json': case '.jsonc': case '.json5': return 'json'
    case '.md': case '.markdown': case '.mdx': return 'markdown'
    case '.py': case '.pyw': case '.pyi': return 'python'
    case '.java': case '.cs': case '.kt': case '.kts': case '.gradle': case '.groovy': return 'java'
    case '.css': case '.scss': case '.less': return 'css'
    case '.html': case '.htm': case '.vue': case '.svelte': case '.astro': return 'html'
    case '.sql': return 'sql'
    case '.yml': case '.yaml': case '.toml': case '.ini': case '.cfg': case '.conf': return 'yaml'
    case '.xml': case '.svg': case '.xsl': case '.xsd': return 'xml'
    case '.c': case '.h': case '.cpp': case '.cc': case '.cxx': case '.hpp': case '.hh': case '.swift': case '.proto': return 'cpp'
    case '.go': return 'go'
    case '.rs': return 'rust'
    default: return ''
  }
}

/**
 * The grammar of one file path.
 *
 * The package is fetched on demand: the promise resolves when the grammar is
 * there, and the caller puts it into the language compartment. A file
 * without a known language resolves to an empty list - the editor then shows
 * the plain text.
 *
 * @param {string} path the path of the file
 * @returns {Promise<any[]>} the language extension of the file
 */
export async function loadLanguageForPath(path) {
  const key = languageKeyForPath(path)
  const loader = LANGUAGE_PACKAGES[key]
  if (loader === undefined) return []
  const extension = await loader()
  return Array.isArray(extension) ? extension : [extension]
}

/**
 * The syntax palette of the editor.
 *
 * Every colour is a token of the workbench stylesheet, and every token ends
 * in a `--dsw-alias-*` of the host design system - so the palette follows the
 * host theme instead of a fixed dark one. `prefers-color-scheme` is
 * deliberately not used: the host theme is not the system theme.
 */
const HIGHLIGHT = HighlightStyle.define([
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--iwb-syn-comment)', fontStyle: 'italic' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], color: 'var(--iwb-syn-string)' },
  { tag: tags.escape, color: 'var(--iwb-syn-number)', fontWeight: '550' },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
    ],
    color: 'var(--iwb-syn-keyword)',
    fontWeight: '550',
  },
  {
    tag: [
      tags.number,
      tags.integer,
      tags.float,
      tags.bool,
      tags.null,
      tags.atom,
      tags.constant(tags.variableName),
    ],
    color: 'var(--iwb-syn-number)',
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.standard(tags.typeName),
      tags.definition(tags.typeName),
      tags.definition(tags.className),
    ],
    color: 'var(--iwb-syn-type)',
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.definition(tags.function(tags.propertyName)),
      tags.standard(tags.variableName),
    ],
    color: 'var(--iwb-syn-function)',
  },
  {
    tag: [
      tags.propertyName,
      tags.attributeName,
      tags.definition(tags.propertyName),
      tags.labelName,
    ],
    color: 'var(--iwb-syn-property)',
  },
  {
    tag: [tags.self, tags.special(tags.variableName)],
    color: 'var(--iwb-syn-tag)',
    fontStyle: 'italic',
  },
  { tag: [tags.tagName, tags.angleBracket], color: 'var(--iwb-syn-tag)' },
  {
    tag: [tags.meta, tags.annotation, tags.processingInstruction],
    color: 'var(--iwb-syn-heading)',
  },
  { tag: tags.heading, color: 'var(--iwb-syn-heading)', fontWeight: 'bold' },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--iwb-syn-heading)', textDecoration: 'underline' },
  { tag: tags.invalid, color: 'var(--iwb-syn-invalid)' },
])

/**
 * The rules of the theme of the editor.
 *
 * They are exported so a test can read the contract: the promise of the
 * workbench is that the buffer shows EXACTLY what the user typed, and a font
 * that merges characters into one glyph breaks that promise.
 *
 * @type {Record<string, Record<string, string>>}
 */
export const EDITOR_THEME_RULES = {
  '&': { height: '100%', backgroundColor: 'var(--iwb-bg)', color: 'var(--iwb-fg)' },
  // The ligatures of the font are switched OFF on purpose.
  //
  // A programming font draws runs like `//`, `/*`, `**` as ONE glyph - and a
  // skin plugin (dsh-claude-style) loads JetBrains Mono as a web font, so the
  // editor inherits those ligatures even on a machine that never had the
  // font installed. The user then counts fewer characters than he typed and
  // the line moves: the file is right, the picture lies.
  //
  // The editor is the place where the text of the user has to be faithful -
  // one character, one character on the screen.
  '.cm-scroller': {
    fontFamily: 'var(--iwb-mono)',
    fontSize: '13px',
    lineHeight: '1.6',
    overflow: 'auto',
    fontVariantLigatures: 'none',
  },
  '.cm-content': { caretColor: 'var(--iwb-accent)', padding: '10px 0' },
  '.cm-line': { padding: '0 14px 0 6px' },
  '.cm-gutters': {
    backgroundColor: 'var(--iwb-bg)',
    color: 'var(--iwb-muted)',
    border: 'none',
    borderRight: '1px solid var(--iwb-border)',
    paddingLeft: '6px',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 8px 0 4px' },
  '.cm-activeLine': { backgroundColor: 'rgba(127,127,127,.075)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--iwb-fg)' },
  // The selection, the matching bracket and the search hits are mixed from the
  // theme tokens instead of fixed rgba values: a brand colour that is
  // light in a light host theme then still reads as a selection.
  '.cm-selectionBackground, ::selection': { backgroundColor: 'color-mix(in srgb, var(--iwb-accent) 24%, transparent) !important' },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--iwb-accent) 25%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--iwb-accent) 50%, transparent)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'color-mix(in srgb, var(--iwb-success) 26%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--iwb-success) 52%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--iwb-warn) 28%, transparent)' },
  '.cm-searchMatch .cm-selectionMatch, .cm-selectionMatch.cm-searchMatch': {
    backgroundColor: 'transparent',
    outline: 'none',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--iwb-accent) 45%, transparent)',
    outline: '1px solid var(--iwb-accent)',
  },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--iwb-accent)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-panels': { backgroundColor: 'var(--iwb-panel)', color: 'var(--iwb-fg)' },
  // The tooltips (completion, hover, signature) are themed in styles.js: one
  // stylesheet owns them, so the library's own light/dark rules cannot win a
  // precedence fight against a second set of rules here.
}

const THEME = EditorView.theme(EDITOR_THEME_RULES)

function selectionOf(view, match) {
  return { anchor: match.from, head: match.to }
}

/**
 * The CodeMirror keymap of the editor buffer.
 *
 * The global Find in Files view is reachable by shortcut only: `Ctrl+Shift+R`
 * (the document area intercepts it in the capture phase) and the
 * `Ctrl+Alt+F` fallback alias. The legacy `Ctrl+Shift+F` combo must never
 * open the global view: the document area does not match it, so the event
 * would sink into the buffer and hit the keymap below - which is exactly
 * how it used to slip through. It is therefore not bound here.
 *
 * The folding of the whole document is bound here as well, IntelliJ style:
 * `Ctrl+Shift+-` folds every top-level range, `Ctrl+Shift+=` unfolds them
 * again. The keys live in the keymap of the buffer (and not in a global
 * handler), so they fire exactly when the editor has the focus. On a Mac the
 * same gesture is bound to the command key (`Cmd+Shift+-` / `Cmd+Shift+=`).
 *
 * The keys are written the way CodeMirror reads them - `Ctrl-Shift-=`, NOT
 * `Ctrl+Shift++`:
 *
 *   - CodeMirror splits a binding on `-`, so a `+` in the key would be read
 *     as another (empty) part of the name;
 *   - the shortcut normalisation of the workbench (`normalizeShortcut` in
 *     `util.js`) splits on `+` and drops the empty parts, so a shortcut
 *     string with a `+` in it never matches an event.
 *
 * Exported so the bindings can be checked without a browser.
 * @param {{onSaveRef: object, onFindRef: object, onFindInFilesRef: object, readOnly: boolean}} refs
 * @returns {Array<{key: string, run: Function}>} the keymap entries
 */
export function editorKeymap({
  onSaveRef,
  onFindRef,
  onReplaceRef = NOOP_REF,
  onFindInFilesRef,
  onSendToChatRef = NOOP_REF,
  onGoToLineRef = NOOP_REF,
  pathRef = { current: '' },
  keymapPreset = 'jetbrains',
  readOnly,
}) {
  const jb = keymapPreset !== 'vscode'
  const presetEntries = jb
    ? [
        { key: 'Mod-w', run: view => extendAstSelection(view) },
        { key: 'Alt-w', run: view => extendAstSelection(view) },
        { key: 'Mod-Shift-w', run: view => shrinkAstSelection(view) },
        { key: 'Alt-Shift-w', run: view => shrinkAstSelection(view) },
        { key: 'Mod-d', run: view => duplicateLineOrSelection(view, readOnly === true) },
        { key: 'Mod-y', run: view => deleteLineJetBrains(view, readOnly === true) },
        { key: 'Alt-j', run: view => selectNextOccurrence(view) },
        { key: 'Mod-r', run: () => { onReplaceRef.current?.(); return true } },
      ]
    : [
        { key: 'Mod-d', run: view => selectNextOccurrence(view) },
        { key: 'Mod-h', run: () => { onReplaceRef.current?.(); return true } },
      ]

  return [
    { key: 'Mod-s', run: () => { if (readOnly !== true) onSaveRef.current(); return true } },
    { key: 'Mod-f', run: () => { onFindRef.current?.(); return true } },
    { key: 'Mod-g', run: () => { onGoToLineRef.current?.(); return true } },
    { key: 'Mod-Alt-f', run: () => { onFindInFilesRef.current?.(); return true } },
    { key: 'Mod-/', run: view => toggleLineComment(view, pathRef.current ?? '', readOnly === true) },
    { key: 'Shift-Enter', run: view => startNewLineBelow(view, readOnly === true) },
    { key: 'Alt-Shift-ArrowUp', run: view => moveLineDelta(view, -1, readOnly === true) },
    { key: 'Alt-Shift-ArrowDown', run: view => moveLineDelta(view, 1, readOnly === true) },
    ...presetEntries,
    // AI-Native Send Selection to Chat (Cursor standard Ctrl+L / Cmd+L)
    {
      key: 'Mod-l',
      run: (view) => {
        const range = view.state.selection.main
        const from = range.empty ? view.state.doc.lineAt(range.head).from : range.from
        const to = range.empty ? view.state.doc.lineAt(range.head).to : range.to
        const text = view.state.sliceDoc(from, to)
        if (text.trim() === '') return false
        const fromLine = view.state.doc.lineAt(from).number
        const toLine = view.state.doc.lineAt(Math.max(from, to)).number
        onSendToChatRef.current?.({ text, fromLine, toLine })
        return true
      },
    },
    { key: 'Ctrl-Shift--', mac: 'Cmd-Shift--', run: view => foldAll(view) },
    { key: 'Ctrl-Shift-=', mac: 'Cmd-Shift-=', run: view => unfoldAll(view) },
  ]
}

/**
 * Enter in a file WITHOUT a grammar must not move the indentation.
 *
 * The default of CodeMirror (`insertNewlineAndIndent`) copies the leading
 * whitespace of the current line onto the new one - and the whitespace the
 * user types afterwards lands on TOP of it, so the indentation grows with
 * every line: a list the user aligns by hand ("` ** 1`", "` ** 2`") comes out
 * as a staircase. That is exactly what the promise of the workbench forbids
 * ("no extension may change the indentation of what the user typed").
 *
 * A file WITH a grammar keeps the rules of its grammar (the languages ship
 * their own `indentOnInput`), so this binding steps aside for them: the
 * facet of the language is empty exactly when the file has no grammar.
 *
 * @returns {any} the CodeMirror key binding
 */
export function plainTextEnter() {
  return {
    key: 'Enter',
    run: view => {
      if (view.state.facet(language) !== null) return false
      return insertNewline(view)
    },
  }
}

/**
 * The rest of the keymap of the editor buffer.
 *
 * The core binds the default keymap of CodeMirror and its history; the
 * bindings of the plugins arrive through the seam and live in the keymap
 * compartment, so they can come and go without rebuilding the document.
 *
 * `foldKeymap` adds the folding of the range at the cursor (`Ctrl+Shift+[`
 * and `Ctrl+Shift+]`); the folding of the whole document is bound in
 * `editorKeymap` above.
 *
 * The Enter of a file without a grammar comes FIRST: the default keymap of
 * CodeMirror binds Enter to `insertNewlineAndIndent`, and the binding of the
 * core has to win over it.
 *
 * @returns {Array<any>} the keymap entries
 */
export function editorKeymapRest() {
  return [
    plainTextEnter(),
    ...defaultKeymap,
    ...historyKeymap,
    ...foldKeymap,
    indentWithTab,
  ]
}

/**
 * The position of one line and column inside a document.
 *
 * The column is 1-based, like the column the status bar shows.
 * @param {any} state the editor state
 * @param {number} line the 1-based line
 * @param {number | null} column the 1-based column, or `null`
 * @returns {number | null} the document offset
 */
export function revealPosition(state, line, column) {
  if (!Number.isInteger(line) || line <= 0) return null
  const doc = state.doc
  const target = doc.line(Math.min(line, doc.lines))
  if (!Number.isInteger(column) || column <= 0) return target.from
  // `Line.to` includes the line break, so the last position of the line is
  // reached through the length of its text.
  const lineEnd = target.from + target.text.length
  return Math.min(target.from + column - 1, lineEnd)
}

/**
 * The line a right-click on the line-number gutter points at.
 *
 * The gutter is not part of the document: the position under the pointer is
 * not a document position, so the number the gutter element renders is the
 * only exact answer. A folded range shows one gutter row carrying the first
 * line of the range - which is the line the click annotates. When the text is
 * not a line number (another gutter of the editor), the document position
 * under the pointer is used instead.
 * @param {any} view the CodeMirror view
 * @param {any} element the gutter element that was clicked
 * @param {{ x: number, y: number }} [point] the pointer, in viewport coordinates
 * @returns {number} the 1-based line, never 0
 */
export function gutterLineOf(view, element, point) {
  const text = typeof element?.textContent === 'string' ? element.textContent.trim() : ''
  const lines = view?.state?.doc?.lines ?? 0
  if (/^\d+$/.test(text)) {
    const line = Number(text)
    if (line > 0) return lines > 0 ? Math.min(line, lines) : line
  }
  const position = point !== undefined && typeof view?.posAtCoords === 'function' ? view.posAtCoords(point) : null
  if (typeof position === 'number' && position >= 0) return view.state.doc.lineAt(position).number
  return 1
}

/**
 * The extensions of the editor.
 *
 * The list lives in a function of its own - and not inside the component -
 * for one reason: **the list is the contract of the editor**, and a contract
 * that can only be read inside a React effect cannot be tested. The tests of
 * the editing fidelity mount a REAL editor with THIS list (see
 * `tests/editor-fidelity.test.mjs`), so the promise of the workbench ("the
 * content is 100 % faithful") is proved with the stack the client really
 * ships - and not with a copy of it that could drift away.
 *
 * The ORDER of the list is part of the contract:
 *
 *   - `codeFolding()` before `foldGutter()` (the gutter needs the field of the
 *     folding), and both right after the line numbers, so the fold arrows sit
 *     next to them;
 *   - the guard of the fidelity AFTER `indentOnInput()` and BEFORE the
 *     extensions of the seam: the filters of CodeMirror run from the last
 *     registered to the first one, and a filter that appends its own changes
 *     (that is what `indentOnInput` does with the indentation of the line)
 *     does it without running the other filters again.
 *
 * @param {{seam?: object|null, readOnly?: boolean, fontSize?: number,
 *   blameActive?: boolean, buildBlameGutter?: () => any,
 *   onSaveRef?: object, onFindRef?: object, onFindInFilesRef?: object,
 *   onChangeRef?: object, onCursorRef?: object}} [options] the parts of the editor
 * @returns {Array<any>} the extensions of the editor
 */
export function editorExtensions(options = {}) {
  const {
    seam = null,
    readOnly = false,
    fontSize = 13,
    keymapPreset = 'jetbrains',
    blameActive = false,
    buildBlameGutter = () => [],
    buildVcsGutter = () => [],
    pathRef = { current: '' },
    onSaveRef = NOOP_REF,
    onFindRef = NOOP_REF,
    onReplaceRef = NOOP_REF,
    onFindInFilesRef = NOOP_REF,
    onSendToChatRef = NOOP_REF,
    onGoToLineRef = NOOP_REF,
    onChangeRef = NOOP_REF,
    onCursorRef = NOOP_REF,
  } = options
  return [
    lineNumbers(),
    // The folding of the buffer (R3). Both extensions are installed ONCE,
    // here at mount time: `codeFolding()` adds the `foldState` field, and a
    // second copy of it would throw the state of the editor away - the
    // same warning as the one in `editor-seam.js`.
    //
    // The fold gutter sits next to the line numbers (the annotate column of
    // the blame is further to the left, it uses `Prec.high`), so the two
    // coexist: the arrows of the fold are where the eye already looks for
    // them.
    //
    // The markers appear once the grammar of the document arrives: the
    // folding needs the syntax tree of the language, and that tree is
    // fetched on demand (see the effect at the end of the mount hook).
    codeFolding(),
    foldGutter(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    EditorState.readOnly.of(readOnly === true),
    EditorView.editable.of(readOnly !== true),
    indentOnInput(),
    // The promise of the workbench: in edit mode the content of the file is
    // 100 % faithful - no extension may rewrite the text of the user.
    fidelityGuard(),
    bracketMatching(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    syntaxHighlighting(HIGHLIGHT),
    THEME,
    EditorView.theme({ '.cm-scroller': { fontSize: `${fontSize}px` } }),
    // The extension supplies match highlighting; its default panel is never
    // opened. FindBar drives the query through the controller below.
    search({ top: false }),
    selectionMatchHighlighter,
    // The extensions of the plugins (and the automatic closing of the
    // brackets of the core) live in their own compartment: they come and go
    // while the editor is open, and a reconfiguration must not rebuild the
    // document.
    extensionCompartment.of(seam?.extensionSlots ?? []),
    // The key bindings of the plugins. They come BEFORE the default keymap,
    // otherwise `Enter` and `Tab` would be swallowed by it and a registered
    // shortcut could never fire. `keymap.of` is what turns the flat binding
    // list of the seam into an extension (see the reconfigure effect above).
    keymapCompartment.of(keymap.of(seam?.keymap ?? [])),
    presetKeymapCompartment.of(keymap.of([
      ...editorKeymap({
        onSaveRef, onFindRef, onReplaceRef, onFindInFilesRef, onSendToChatRef, onGoToLineRef, pathRef, keymapPreset, readOnly,
      }),
      ...editorKeymapRest(),
    ])),
    // The grammar of the document (PERF-03). It is fetched on demand, so
    // the compartment starts empty and the editor renders without
    // highlighting until the package arrives.
    languageCompartment.of([]),
    vcsChangesField,
    vcsCompartment.of(buildVcsGutter()),
    // The annotate column: the field carries the annotation, the
    // compartment the gutter itself (it is switched on and off while the
    // document stays open, see `blame-gutter.js`).
    blameField,
    blameCompartment.of(blameActive ? buildBlameGutter() : []),
    jumpArrivalField,
    EditorView.updateListener.of((update) => {
      let nextCursor = undefined
      if (update.selectionSet || update.docChanged) {
        const head = update.state.selection.main.head
        const line = update.state.doc.lineAt(head)
        nextCursor = { line: line.number, col: head - line.from + 1 }
      }
      if (update.docChanged) {
        onChangeRef.current?.(update.state.doc.toString(), nextCursor)
      } else if (nextCursor !== undefined) {
        onCursorRef.current?.(nextCursor)
      }
    }),
  ]
}

/**
 * One editable or read-only buffer.
 * @param {{ value: string, path: string, fontSize?: number, resetToken?: number, readOnly?: boolean,
 *   revealLine?: number | null, revealColumn?: number | null,
 *   onFindRequest?: () => void, onReady?: (api: any) => void,
 *   onChange: (text: string) => void, onSave: () => void,
 *   onCursor?: (position: { line: number, col: number }) => void,
 *   onSendToChat?: (selection: { text: string, fromLine: number, toLine: number }) => void,
 *   onAnnotateBlame?: ((line: number) => void) | null, annotateLabel?: string,
 *   blame?: { open?: boolean, path?: string, lines?: object[] } | null,
 *   onBlameCommit?: ((hash: string) => void) | null,
 *   onBlameClose?: (() => void) | null, closeAnnotateLabel?: string,
 *   chatLabels?: { send?: string, copy?: string },
 *   contract?: object, renderSlot?: Function }} props
 */
export function CodeEditor({
  value, baseText = null, path, fontSize = 13, keymapPreset = 'jetbrains', resetToken = 0, readOnly = false, revealLine = null, revealColumn = null, revealTick = 0,
  sessionKey = null, getSession = null, saveSession = null, highlightEnabled = true,
  onFindRequest, onReplaceRequest, onFindInFiles, onReady, onChange, onSave, onCursor,
  onSendToChat, onCompareClipboard = null, onOpenStructure = null, onOpenLocalHistory = null,
  onAnnotateBlame = null, annotateLabel = 'Annotate with Git Blame',
  blame = null, onBlameCommit = null, onBlameClose = null, closeAnnotateLabel = 'Close Git Blame',
  chatLabels = {}, jbLabels = {}, contract = null, renderSlot = null, onScrollDom = null,
}) {
  // The seam of the editor: the extensions, the key bindings and the commands
  // of the plugins arrive through it.
  const seam = contract?.editor ?? null
  const hostRef = useRef(null)
  const stageRef = useRef(null)
  const viewRef = useRef(null)
  const jumpFlashTimerRef = useRef(null)
  const pathRef = useRef(path)
  const [menu, setMenu] = useState(null)
  const [vcsHunks, setVcsHunks] = useState([])
  const [searchLines, setSearchLines] = useState([])
  const [docLineCount, setDocLineCount] = useState(1)
  const [vcsPopover, setVcsPopover] = useState(null)
  const [goToOpen, setGoToOpen] = useState(false)
  const [goToValue, setGoToValue] = useState('')
  const goToInputRef = useRef(null)
  /** Bumped when the seam changes, so the context menu offers the new commands. */
  const [, setSeamVersion] = useState(0)
  const onSendToChatRef = useRef(onSendToChat)
  onSendToChatRef.current = onSendToChat
  const onCompareClipboardRef = useRef(onCompareClipboard)
  onCompareClipboardRef.current = onCompareClipboard
  const onOpenStructureRef = useRef(onOpenStructure)
  onOpenStructureRef.current = onOpenStructure
  const onOpenLocalHistoryRef = useRef(onOpenLocalHistory)
  onOpenLocalHistoryRef.current = onOpenLocalHistory
  // The annotate command belongs to the workbench, not to this buffer: the
  // ref keeps the menu of an already-open editor pointing at the current one.
  const onAnnotateBlameRef = useRef(onAnnotateBlame)
  onAnnotateBlameRef.current = onAnnotateBlame
  // The annotation column: the current document's blame (or null), the jump to
  // a commit and the way to switch the column off. The refs keep the gutter
  // that was built at mount time pointed at the live callbacks.
  const onBlameCommitRef = useRef(onBlameCommit)
  const onBlameCloseRef = useRef(onBlameClose)
  onBlameCommitRef.current = onBlameCommit
  onBlameCloseRef.current = onBlameClose
  const blameActive = blame !== null && blame !== undefined && blame.open === true && blame.path === path
  const blameLines = Array.isArray(blame?.lines) ? blame.lines : []
  /** Build the annotate gutter; the click always goes through the live ref. */
  const buildBlameGutter = () => blameGutter(hash => onBlameCommitRef.current?.(hash))
  const openVcsHunkPopover = (hunkIndex, markerRect) => {
    const stageRect = stageRef.current?.getBoundingClientRect()
    const top = stageRect && markerRect ? Math.max(8, Math.min(stageRect.height - 190, markerRect.top - stageRect.top - 6)) : 28
    setVcsPopover({ index: hunkIndex, top })
  }
  const buildVcsGutter = () => vcsChangeGutter((hunkIndex, rect) => openVcsHunkPopover(hunkIndex, rect))
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  const onCursorRef = useRef(onCursor)
  const onFindRef = useRef(onFindRequest)
  const onReplaceRef = useRef(onReplaceRequest ?? onFindRequest)
  const onFindInFilesRef = useRef(onFindInFiles)
  const onGoToLineRef = useRef(() => {
    const v = viewRef.current
    if (v) {
      const head = v.state.selection.main.head
      const ln = v.state.doc.lineAt(head)
      setGoToValue(`${ln.number}:${head - ln.from + 1}`)
    }
    setGoToOpen(true)
    setTimeout(() => { goToInputRef.current?.focus(); goToInputRef.current?.select?.() }, 0)
  })
  const onReadyRef = useRef(onReady)
  const onScrollDomRef = useRef(onScrollDom)
  onScrollDomRef.current = onScrollDom
  const getSessionRef = useRef(getSession)
  const saveSessionRef = useRef(saveSession)
  const highlightEnabledRef = useRef(highlightEnabled)
  getSessionRef.current = getSession
  saveSessionRef.current = saveSession
  highlightEnabledRef.current = highlightEnabled
  onChangeRef.current = onChange
  onSaveRef.current = onSave
  onCursorRef.current = onCursor
  onFindRef.current = onFindRequest
  onReplaceRef.current = onReplaceRequest ?? onFindRequest
  onFindInFilesRef.current = onFindInFiles
  onReadyRef.current = onReady
  pathRef.current = path

  // The extensions, the key bindings and the commands of the plugins arrive
  // through the seam. A change of them reconfigures the compartments of the
  // editor - the document itself stays untouched.
  //
  // The bindings go through `keymap.of`: a flat list of key bindings is NOT a
  // CodeMirror extension, and putting it into a compartment makes
  // `EditorState.create` throw ("Unrecognized extension value in extension
  // set") - which unmounts the whole workbench body. The core alone registers
  // no bindings, so the crash only appears when a contributor does (the
  // codeintel's semantic shortcuts); the real-machine dual-install acceptance
  // is what caught it.
  useEffect(() => {
    if (seam === null || seam === undefined) return undefined
    let disposed = false
    let pendingReconfig = false
    const applyReconfig = () => {
      pendingReconfig = false
      if (disposed) return
      const currentView = viewRef.current
      if (currentView === null) return
      try {
        currentView.dispatch({
          effects: [
            extensionCompartment.reconfigure(seam.extensionSlots),
            keymapCompartment.reconfigure(keymap.of(seam.keymap)),
          ],
        })
      } catch (err) {
        if (!disposed && !pendingReconfig && String(err?.message ?? '').includes('update is in progress')) {
          pendingReconfig = true
          queueMicrotask(applyReconfig)
        }
      }
    }
    const off = seam.subscribe(() => {
      const view = viewRef.current
      if (view !== null) {
        if (view.viewState?.updating || view.updating) {
          if (!pendingReconfig) {
            pendingReconfig = true
            queueMicrotask(applyReconfig)
          }
        } else {
          applyReconfig()
        }
      }
      setSeamVersion(version => version + 1)
    })
    return () => {
      disposed = true
      off()
    }
  }, [seam])

  // The commands of the plugins. They are ordinary menu entries; a plugin
  // that wants them greyed out says so itself.
  const commandItems = (seam?.commandItems ?? []).flat().filter(item => item !== null && typeof item === 'object')

  // A selection gets the workbench context menu (send to chat, copy); the
  // line-number gutter gets the annotate command (see `onAnnotateBlame`).
  // The commands of the plugins are offered in both cases; a right click on
  // plain text without a selection keeps the native menu of the browser.
  const onContextMenu = (event) => {
    const view = viewRef.current
    if (view === null) return
    const target = event?.target
    const gutter = target !== null && target !== undefined && typeof target.closest === 'function'
      ? target.closest('.cm-lineNumbers .cm-gutterElement')
      : null
    if (gutter !== null) {
      // A gutter click that has nothing to offer must not swallow the native
      // menu: only the annotate entry and the plugin commands live there.
      if (typeof onAnnotateBlameRef.current !== 'function' && commandItems.length === 0) return
      event.preventDefault()
      const selection = view.state.selection.main
      const hasSelection = selection.empty === false
      // The click must not move the caret or change the selection: it only
      // asks about the line under the pointer.
      const line = gutterLineOf(view, gutter, { x: event.clientX, y: event.clientY })
      setMenu({
        x: event.clientX,
        y: event.clientY,
        kind: 'gutter',
        hasSelection,
        line,
        text: hasSelection ? view.state.sliceDoc(selection.from, selection.to) : '',
        fromLine: hasSelection ? view.state.doc.lineAt(selection.from).number : line,
        toLine: hasSelection ? view.state.doc.lineAt(selection.to).number : line,
      })
      return
    }
    const range = view.state.selection.main
    const hasSelection = range.empty === false
    if (!hasSelection && typeof onCompareClipboardRef.current !== 'function' && typeof onOpenStructureRef.current !== 'function' && typeof onOpenLocalHistoryRef.current !== 'function' && commandItems.length === 0) return
    event.preventDefault()
    const fromLine = view.state.doc.lineAt(range.from).number
    const toLine = view.state.doc.lineAt(range.to).number
    setMenu({
      x: event.clientX,
      y: event.clientY,
      kind: 'selection',
      hasSelection,
      line: fromLine,
      text: view.state.sliceDoc(range.from, range.to),
      fromLine,
      toLine,
    })
  }

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined
    const extensions = editorExtensions({
      seam,
      readOnly,
      fontSize,
      keymapPreset,
      blameActive,
      buildBlameGutter,
      buildVcsGutter,
      pathRef,
      onSaveRef,
      onFindRef,
      onReplaceRef,
      onFindInFilesRef,
      onSendToChatRef,
      onGoToLineRef,
      onChangeRef,
      onCursorRef,
    })
    const savedSession = sessionKey !== null && typeof getSessionRef.current === 'function'
      ? getSessionRef.current(sessionKey)
      : null
    let initialState = null
    if (savedSession !== null && savedSession !== undefined && savedSession.json !== undefined) {
      try {
        const candidate = EditorState.fromJSON(
          savedSession.json,
          { extensions },
          { history: historyField },
        )
        if (candidate.doc.toString() === (value ?? '')) {
          initialState = candidate
        }
      } catch {
        initialState = null
      }
    }
    if (initialState === null) {
      initialState = EditorState.create({ doc: value ?? '', extensions })
    }
    const view = new EditorView({
      state: initialState,
      parent: host,
    })
    viewRef.current = view
    view.focus()
    const applySavedFolds = () => {
      if (!Array.isArray(savedSession?.folds) || savedSession.folds.length === 0) return
      const docLen = view.state.doc.length
      const effects = []
      for (const range of savedSession.folds) {
        if (Number.isInteger(range?.from) && Number.isInteger(range?.to)
          && range.from >= 0 && range.to > range.from && range.to <= docLen) {
          effects.push(foldEffect.of({ from: range.from, to: range.to }))
        }
      }
      if (effects.length > 0) {
        try { view.dispatch({ effects }) } catch { /* ignore stale fold range */ }
      }
    }
    applySavedFolds()
    const dispatchJumpReveal = (targetView, lineNum, colNum) => {
      const pos = revealPosition(targetView.state, lineNum, colNum)
      if (pos === null) return false
      const targetLine = Math.min(Math.max(1, lineNum), targetView.state.doc.lines)
      targetView.dispatch({
        selection: { anchor: pos },
        effects: [
          EditorView.scrollIntoView(pos, { y: 'center' }),
          setJumpArrivalLine.of(targetLine),
        ],
      })
      if (jumpFlashTimerRef.current !== null) clearTimeout(jumpFlashTimerRef.current)
      jumpFlashTimerRef.current = setTimeout(() => {
        jumpFlashTimerRef.current = null
        if (viewRef.current === targetView) {
          try { targetView.dispatch({ effects: setJumpArrivalLine.of(null) }) } catch { /* gone */ }
        }
      }, 1850)
      return true
    }
    const didRevealInitial = dispatchJumpReveal(view, revealLine, revealColumn)
    if (didRevealInitial) {
      // Re-center on next animation frame in case container dimensions or
      // saved folds settled after initial EditorView mount.
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (viewRef.current !== view) return
          const pos = revealPosition(view.state, revealLine, revealColumn)
          if (pos !== null) {
            try { view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'center' }) }) } catch { /* gone */ }
          }
        })
      }
    } else if (savedSession !== null && savedSession !== undefined && view.scrollDOM != null) {
      if (Number.isFinite(savedSession.scrollTop)) view.scrollDOM.scrollTop = savedSession.scrollTop
      if (Number.isFinite(savedSession.scrollLeft)) view.scrollDOM.scrollLeft = savedSession.scrollLeft
    }

    let matches = []
    let active = -1
    const clearQueryEffect = () => {
      try {
        view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: '' })) })
      } catch { /* nothing to clear */ }
    }
    const setHighlight = (query, options) => {
      try {
        view.dispatch({
          effects: setSearchQuery.of(new SearchQuery({
            search: query,
            caseSensitive: options.caseSensitive === true,
            regexp: options.regexp === true,
            wholeWord: options.wholeWord === true,
          })),
        })
      } catch { /* an invalid regex is surfaced by findMatches */ }
    }
    const api = {
      focus: () => view.focus(),
      getText: () => view.state.doc.toString(),
      getSelection: () => {
        const range = view.state.selection.main
        return view.state.sliceDoc(range.from, range.to)
      },
      /** The editor itself, so the workbench can drive it. */
      view,
      /** The document URI of the buffer. */
      uri: '',
      /** Recompute matches and select the first one. */
      find: (query, options = {}) => {
        try {
          matches = findMatches(view.state.doc.toString(), query, options)
        } catch (error) {
          matches = []
          active = -1
          setSearchLines([])
          clearQueryEffect()
          return { total: 0, active: -1, error: error instanceof Error ? error.message : String(error) }
        }
        active = matches.length > 0 ? 0 : -1
        setSearchLines([...new Set(matches.slice(0, 120).map(m => m.line))])
        if (active >= 0) {
          setHighlight(query, options)
          view.dispatch({ selection: selectionOf(view, matches[active]), scrollIntoView: true })
        } else {
          clearQueryEffect()
        }
        return { total: matches.length, active, error: null }
      },
      /** Move by `delta` (wraps), recompute against the current document. */
      go: (delta) => {
        if (matches.length === 0) return { total: 0, active: -1, error: null }
        active = (active + delta + matches.length) % matches.length
        view.dispatch({ selection: selectionOf(view, matches[active]), scrollIntoView: true })
        return { total: matches.length, active, error: null }
      },
      select: (index) => {
        if (matches.length === 0) return -1
        active = ((index % matches.length) + matches.length) % matches.length
        view.dispatch({ selection: selectionOf(view, matches[active]), scrollIntoView: true })
        return active
      },
      replaceCurrent: (replacement) => {
        if (readOnly === true) return { total: matches.length, active, replaced: false }
        if (active < 0 || matches[active] === undefined) return { total: matches.length, active, replaced: false }
        const match = matches[active]
        // The user event matters: the replacement of the find bar is a gesture
        // of the user (the Replace button), and the guard of the fidelity
        // (`editor-fidelity.js`) only refuses a change that no user made.
        view.dispatch({
          changes: { from: match.from, to: match.to, insert: String(replacement ?? '') },
          userEvent: 'input.replace',
        })
        return { total: matches.length, active, replaced: true }
      },
      replaceAll: (replacement, query, options) => {
        if (readOnly === true) return { count: 0 }
        const result = replaceAllMatches(view.state.doc.toString(), query, options, replacement)
        // The gesture of the user again - see `replaceCurrent`.
        if (result.count > 0) {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: result.text },
            userEvent: 'input.replace',
          })
        }
        return result
      },
      clear: () => {
        matches = []
        active = -1
        setSearchLines([])
        clearQueryEffect()
      },
      focusFind: () => view.focus(),
      openGoToLine: () => onGoToLineRef.current?.(),
      getSymbols: () => extractFileSymbols(view.state.doc.toString(), pathRef.current, view.state),
      getDiagnostics: () => extractStateDiagnostics(view.state, pathRef.current),
    }
    onReadyRef.current?.(api)
    onScrollDomRef.current?.(view.scrollDOM ?? null, view)
    // The grammar of the document is fetched on demand (PERF-03): the editor
    // renders without highlighting until the package arrives, and the
    // compartment then takes the grammar in place. The load belongs to this
    // view: a document that is rebuilt (a new path, a reset) starts with an
    // empty compartment again, so the grammar of the old language never stays
    // behind.
    let languageCancelled = false
    if (highlightEnabledRef.current !== false) {
      loadLanguageForPath(path).then(extension => {
        if (languageCancelled) return
        try {
          view.dispatch({ effects: languageCompartment.reconfigure(extension) })
          applySavedFolds()
        } catch {
          /* the editor may already be gone */
        }
      }).catch(() => {
        // The package could not be fetched: the file stays plain text.
      })
    }
    return () => {
      languageCancelled = true
      onReadyRef.current?.(null)
      if (sessionKey !== null && typeof saveSessionRef.current === 'function') {
        try {
          const folds = []
          const cursor = foldedRanges(view.state).iter()
          while (cursor.value !== null) {
            folds.push({ from: cursor.from, to: cursor.to })
            cursor.next()
          }
          saveSessionRef.current(sessionKey, {
            json: view.state.toJSON({ history: historyField }),
            folds,
            diagnostics: extractStateDiagnostics(view.state, pathRef.current),
            scrollTop: view.scrollDOM?.scrollTop ?? 0,
            scrollLeft: view.scrollDOM?.scrollLeft ?? 0,
          })
        } catch {
          /* best-effort session snapshot */
        }
      }
      if (jumpFlashTimerRef.current !== null) {
        clearTimeout(jumpFlashTimerRef.current)
        jumpFlashTimerRef.current = null
      }
      onScrollDomRef.current?.(null, null)
      viewRef.current = null
      view.destroy()
    }
    // The component is keyed by tab, so a path/read-only/reset change is the
    // only reason to rebuild the document; keystrokes flow through onChange.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, resetToken, readOnly, sessionKey])

  useEffect(() => {
    const view = viewRef.current
    if (view === null) return undefined
    let cancelled = false
    if (highlightEnabled === false) {
      try { view.dispatch({ effects: languageCompartment.reconfigure([]) }) } catch { /* gone */ }
      return undefined
    }
    loadLanguageForPath(path).then((extension) => {
      if (cancelled) return
      try { view.dispatch({ effects: languageCompartment.reconfigure(extension) }) } catch { /* gone */ }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [highlightEnabled, path])

  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    try {
      view.dispatch({
        effects: presetKeymapCompartment.reconfigure(keymap.of([
          ...editorKeymap({
            onSaveRef, onFindRef, onReplaceRef, onFindInFilesRef, onSendToChatRef, onGoToLineRef, pathRef, keymapPreset, readOnly,
          }),
          ...editorKeymapRest(),
        ])),
      })
    } catch { /* gone */ }
  }, [keymapPreset, readOnly])

  useEffect(() => {
    const view = viewRef.current
    if (view === null) return undefined
    const timer = setTimeout(() => {
      if (viewRef.current !== view) return
      const curText = view.state.doc.toString()
      setDocLineCount(Math.max(1, view.state.doc.lines))
      const computed = baseText === null || baseText === undefined
        ? { hunks: [], lineMap: new Map() }
        : computeVcsChanges(baseText, curText)
      setVcsHunks(computed.hunks)
      setVcsPopover(prev => (prev !== null && prev.index < computed.hunks.length ? prev : null))
      try {
        view.dispatch({ effects: setVcsChanges.of(computed) })
      } catch { /* gone */ }
    }, 65)
    return () => clearTimeout(timer)
  }, [baseText, value, path])

  // The annotation of the open document. The data arrives after the editor
  // mounted (the user right-clicks a line number, the host answers later), so
  // it is painted by an effect: the state field is replaced without touching
  // the document or the undo history, and the gutter itself is reconfigured
  // only when the annotate mode is switched on or off.
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    try {
      view.dispatch({
        effects: [
          setBlameAnnotations.of(blameMapOf(blameActive ? blameLines : [])),
          blameCompartment.reconfigure(blameActive ? buildBlameGutter() : []),
        ],
      })
    } catch {
      /* the editor may already be gone */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blameActive, blameLines, path])

  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    const position = revealPosition(view.state, revealLine, revealColumn)
    if (position === null) return
    const targetLine = Math.min(Math.max(1, revealLine), view.state.doc.lines)
    view.dispatch({
      selection: { anchor: position },
      effects: [
        EditorView.scrollIntoView(position, { y: 'center' }),
        setJumpArrivalLine.of(targetLine),
      ],
    })
    if (jumpFlashTimerRef.current !== null) clearTimeout(jumpFlashTimerRef.current)
    jumpFlashTimerRef.current = setTimeout(() => {
      jumpFlashTimerRef.current = null
      if (viewRef.current === view) {
        try { view.dispatch({ effects: setJumpArrivalLine.of(null) }) } catch { /* gone */ }
      }
    }, 1850)
  }, [revealLine, revealColumn, revealTick])

  const sendSelection = () => {
    const current = menu
    if (current === null) return
    onSendToChatRef.current?.({ text: current.text, fromLine: current.fromLine, toLine: current.toLine })
  }

  // A gutter click offers the annotate command first, then the entries of the
  // plugins; the chat entries need a selection, so they are only there when
  // one exists. A selection click keeps exactly the menu it always had.
  const items = []
  if (menu !== null) {
    if (menu.kind === 'gutter' && typeof onAnnotateBlameRef.current === 'function') {
      items.push({
        key: 'annotate',
        text: annotateLabel,
        action: () => { onAnnotateBlameRef.current?.(menu.line) },
      })
      // The column has to be switchable off from the same place it is switched
      // on; otherwise the reader has to close the file to remove it.
      if (blameActive && typeof onBlameCloseRef.current === 'function') {
        items.push({
          key: 'blame-close',
          text: closeAnnotateLabel,
          action: () => { onBlameCloseRef.current?.() },
        })
      }
      items.push(null)
    }
    if (menu.kind !== 'gutter' || menu.hasSelection === true) {
      if (menu.hasSelection === true) {
        items.push({ key: 'send', text: chatLabels.send ?? 'Send to chat', action: sendSelection })
        items.push({
          key: 'copy',
          text: chatLabels.copy ?? 'Copy',
          action: () => { void navigator.clipboard.writeText(menu.text).catch(() => {}) },
        })
      }
      if (typeof onCompareClipboardRef.current === 'function') {
        items.push({
          key: 'compare-clipboard',
          text: jbLabels.compareClipboard ?? 'Compare with Clipboard',
          action: () => {
            onCompareClipboardRef.current?.(menu.hasSelection ? { text: menu.text, label: `${pathRef.current}:${menu.fromLine}-${menu.toLine}` } : {})
          },
        })
      }
      if (typeof onOpenStructureRef.current === 'function') {
        items.push({
          key: 'file-structure',
          text: jbLabels.structure ?? 'File Structure',
          shortcut: 'Ctrl+F12',
          action: () => { onOpenStructureRef.current?.() },
        })
      }
      if (typeof onOpenLocalHistoryRef.current === 'function') {
        items.push({
          key: 'local-history',
          text: jbLabels.localHistory ?? 'Show Local History',
          action: () => { onOpenLocalHistoryRef.current?.() },
        })
      }
    }
    if (commandItems.length > 0) {
      items.push(null, ...commandItems.map(item => ({
        key: item.key,
        text: item.label,
        shortcut: item.shortcut,
        disabled: typeof item.enabled === 'function' ? item.enabled() !== true : item.enabled === false,
        action: () => { item.run?.() },
      })))
    }
  }

  const activeHunk = vcsPopover !== null ? vcsHunks[vcsPopover.index] ?? null : null
  const jumpToLine = (lineNum, colNum = 1) => {
    const view = viewRef.current
    if (!view) return
    const pos = revealPosition(view.state, lineNum, colNum)
    if (pos !== null) {
      const targetLine = Math.min(Math.max(1, lineNum), view.state.doc.lines)
      view.dispatch({
        selection: { anchor: pos },
        effects: [
          EditorView.scrollIntoView(pos, { y: 'center' }),
          setJumpArrivalLine.of(targetLine),
        ],
      })
      if (jumpFlashTimerRef.current !== null) clearTimeout(jumpFlashTimerRef.current)
      jumpFlashTimerRef.current = setTimeout(() => {
        jumpFlashTimerRef.current = null
        if (viewRef.current === view) {
          try { view.dispatch({ effects: setJumpArrivalLine.of(null) }) } catch { /* gone */ }
        }
      }, 1850)
      view.focus()
    }
  }

  return React.createElement('div', { className: 'iwb-codemirror-stage', ref: stageRef },
    React.createElement('div', { className: 'iwb-codemirror', ref: hostRef, onContextMenu }),
    (vcsHunks.length > 0 || searchLines.length > 0)
      ? React.createElement('div', { className: 'iwb-overview-ruler', 'aria-hidden': 'true' },
          vcsHunks.map(hunk => React.createElement('button', {
            key: `vcs:${hunk.id}:${hunk.startLine}`,
            type: 'button',
            tabIndex: -1,
            className: `iwb-ruler-tick iwb-ruler-${hunk.kind}`,
            style: { top: `${Math.min(98.5, Math.max(0.5, ((hunk.startLine - 1) / Math.max(1, docLineCount)) * 100))}%` },
            title: `L${hunk.startLine}`,
            onClick: () => jumpToLine(hunk.startLine),
          })),
          searchLines.map(ln => React.createElement('button', {
            key: `hit:${ln}`,
            type: 'button',
            tabIndex: -1,
            className: 'iwb-ruler-tick iwb-ruler-search',
            style: { top: `${Math.min(98.5, Math.max(0.5, ((ln - 1) / Math.max(1, docLineCount)) * 100))}%` },
            title: `L${ln}`,
            onClick: () => jumpToLine(ln),
          })),
        )
      : null,
    activeHunk !== null
      ? React.createElement('div', {
          className: 'iwb-vcs-popover',
          style: { top: `${vcsPopover.top}px` },
          role: 'dialog',
        },
          React.createElement('div', { className: 'iwb-vcs-popover-bar' },
            React.createElement('span', { className: `iwb-vcs-tag iwb-vcs-tag-${activeHunk.kind}` },
              activeHunk.kind === 'added'
                ? (jbLabels.vcsAdded ?? 'Added')
                : (activeHunk.kind === 'deleted' ? (jbLabels.vcsDeleted ?? 'Deleted') : (jbLabels.vcsModified ?? 'Modified')),
            ),
            React.createElement('span', { className: 'iwb-diff-nav-count' }, `${vcsPopover.index + 1}/${vcsHunks.length}`),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn',
              disabled: vcsHunks.length <= 1,
              onClick: () => {
                const nextIdx = (vcsPopover.index - 1 + vcsHunks.length) % vcsHunks.length
                setVcsPopover({ ...vcsPopover, index: nextIdx })
                jumpToLine(vcsHunks[nextIdx].startLine)
              },
            }, React.createElement(ChevronUp, { size: 11 })),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn',
              disabled: vcsHunks.length <= 1,
              onClick: () => {
                const nextIdx = (vcsPopover.index + 1) % vcsHunks.length
                setVcsPopover({ ...vcsPopover, index: nextIdx })
                jumpToLine(vcsHunks[nextIdx].startLine)
              },
            }, React.createElement(ChevronDown, { size: 11 })),
            React.createElement('span', { className: 'iwb-spacer' }),
            !readOnly
              ? React.createElement('button', {
                  type: 'button',
                  className: 'iwb-textbtn iwb-small',
                  onClick: () => {
                    if (viewRef.current) rollbackVcsHunk(viewRef.current, activeHunk)
                    setVcsPopover(null)
                  },
                }, React.createElement(IconRestore, { width: 11, height: 11 }), React.createElement('span', null, jbLabels.vcsRollback ?? 'Rollback'))
              : null,
            activeHunk.oldLines.length > 0
              ? React.createElement('button', {
                  type: 'button',
                  className: 'iwb-textbtn iwb-small',
                  onClick: () => {
                    void navigator.clipboard?.writeText(activeHunk.oldLines.join('\n')).catch(() => {})
                  },
                }, jbLabels.vcsCopyOld ?? 'Copy Original')
              : null,
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn',
              onClick: () => setVcsPopover(null),
            }, React.createElement(IconClose, { width: 12, height: 12 })),
          ),
          activeHunk.oldLines.length > 0
            ? React.createElement('pre', { className: 'iwb-vcs-popover-code' },
                activeHunk.oldLines.slice(0, 12).map(l => `- ${l}`).join('\n'),
              )
            : null,
        )
      : null,
    goToOpen
      ? React.createElement('div', { className: 'iwb-goto-bar', role: 'dialog', 'aria-label': jbLabels.goToLine ?? 'Go to Line' },
          React.createElement('span', { className: 'iwb-find-label' }, jbLabels.goToLine ?? 'Go to Line'),
          React.createElement('input', {
            ref: goToInputRef,
            type: 'text',
            className: 'iwb-find-input',
            value: goToValue,
            placeholder: jbLabels.goToLinePlaceholder ?? '120:8',
            onChange: event => setGoToValue(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Escape') {
                event.preventDefault()
                setGoToOpen(false)
                viewRef.current?.focus()
              } else if (event.key === 'Enter') {
                event.preventDefault()
                const m = /^\s*(\d+)(?::(\d+))?\s*$/.exec(goToValue)
                if (m) {
                  jumpToLine(Number.parseInt(m[1], 10), m[2] ? Number.parseInt(m[2], 10) : 1)
                }
                setGoToOpen(false)
              }
            },
          }),
          React.createElement('button', {
            type: 'button',
            className: 'iwb-iconbtn',
            onClick: () => { setGoToOpen(false); viewRef.current?.focus() },
          }, React.createElement(IconClose, { width: 12, height: 12 })),
        )
      : null,
    menu !== null
      ? React.createElement(ContextMenu, {
          x: menu.x,
          y: menu.y,
          onClose: () => setMenu(null),
          items,
          // The commands of the plugins that come through the slot of the
          // contract: the occupant draws its own entry (PRD-v6 §3.2).
          extra: renderSlot !== null && contract !== null
            ? React.createElement(ErrorBoundary, { fallback: null, resetKey: SLOT_KEYS.commandItem }, renderSlot(SLOT_KEYS.commandItem, { contract }))
            : null,
        })
      : null,
  )
}
