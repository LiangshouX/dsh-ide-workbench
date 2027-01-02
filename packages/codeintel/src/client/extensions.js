/**
 * The editor contributions of the code intelligence plugin.
 *
 * The plugin does not own the editor: it hands its extensions, its key
 * bindings and its commands to the core through the contract (PRD-v6 §3.4),
 * and the core puts them into its own CodeMirror instance.
 *
 * Two rules shape this module:
 *
 * 1. **No CodeMirror class may be used at module scope.** The plugin does not
 *    bundle `@codemirror/*`: the packages are aliased to the Proxy shim of
 *    `vendor/`, and the shim resolves the runtime when the property is read.
 *    A class that is touched while the module is evaluated would therefore
 *    throw in a plugin that is installed alone (DEG-01) - so every extension
 *    is built inside a function that runs after the contract arrived
 *    (PRD-v6 §3.5, R1).
 * 2. **The slots are pinned.** The three slots below - `closeBrackets`,
 *    `autocomplete` and `lsp` - are the ones of the implementation contract
 *    (§4.1); the priority of 100 is what makes the codeintel win over the
 *    core when both are installed.
 */
import { CODEINTEL_PRIORITY } from '../contract/index.js'
import { autocompletion, closeBrackets, closeBracketsKeymap, startCompletion } from '@codemirror/autocomplete'
// The keymap facet comes from the shim of the view package (the runtime of the
// core), so the wrapping lives in the same CodeMirror instance as the editor.
import { keymap } from '@codemirror/view'
import { lspLibrary } from './lsp-lib.js'
import { ctrlHoverExtensions } from './ctrl-hover.js'
import {
  hybridFindUsages, hybridGoToDefinition,
  memberAccessCompletionTrigger,
  sqliteColdCompletionExtension, sqliteColdHoverExtension,
} from './cold-intel.js'
import { findUsagesText as runTextUsageSearch, keymapKeyFor, lspExtensions } from './lsp-session.js'
import {
  activeLiveEditorView, formatDocumentCommand, nextDiagnosticCommand,
  prevDiagnosticCommand, quickFixCommand, renameSymbolCommand,
} from './diagnostics-actions.js'

/**
 * The extension slots of the plugin.
 *
 * The core keeps a copy of the automatic closing of the brackets and the
 * plugin brings one too (decision D9): the slot with the higher priority
 * wins, and the loser is never installed - so there is no second state field
 * and no second input handler in the editor.
 *
 * The key bindings are wrapped in `keymap.of`: a raw list of key bindings is
 * NOT an extension, and handing it to the editor as one makes
 * `EditorState.create` throw ("Unrecognized extension value in extension
 * set"). With both plugins installed THIS slot wins, so the editor of a
 * double install crashed on its first mount and the workbench panel went
 * blank - the same failure the core had alone (see the core's
 * `editor-seam.js`). The core alone never hit this one.
 *
 * The call has to happen AFTER the contract arrived: the extensions are
 * built from the CodeMirror runtime of the core, and the runtime only exists
 * while the core is installed.
 *
 * @returns {Array<{key: string, priority: number, extensions: unknown[]}>} the slots
 */
export function codeintelExtensionSlots(activePath = '', store = null) {
  const hotLsp = lspExtensions(activePath, store ? (view => hybridGoToDefinition(view, store)) : null)
  const coldExtensions = (store !== null && activePath !== '')
    ? [
        sqliteColdHoverExtension(store),
        sqliteColdCompletionExtension(store),
        memberAccessCompletionTrigger(store),
        ...(hotLsp.length === 0
          ? ctrlHoverExtensions(view => hybridGoToDefinition(view, store))
          : []),
      ]
    : []
  return [
    {
      key: 'closeBrackets',
      priority: CODEINTEL_PRIORITY,
      extensions: [closeBrackets(), keymap.of(closeBracketsKeymap)],
    },
    {
      key: 'autocomplete',
      priority: CODEINTEL_PRIORITY,
      extensions: [autocompletion({ activateOnTyping: true, icons: true, maxRenderedOptions: 80 })],
    },
    {
      key: 'lsp',
      priority: CODEINTEL_PRIORITY,
      extensions: [...hotLsp, ...coldExtensions],
    },
  ]
}

/**
 * The word around one position, whatever the language is.
 *
 * The text version of "find usages" has to work in a file without a grammar
 * too, so it uses the plain word characters instead of the syntax tree.
 * @param {any} state the editor state
 * @param {number} pos the document offset
 * @returns {string | null} the word, or `null`
 */
export function wordAtCursor(state, pos) {
  if (state === null || state === undefined) return null
  if (!Number.isInteger(pos) || pos < 0 || pos > state.doc.length) return null
  const line = state.doc.lineAt(pos)
  const text = line.text
  let start = Math.min(pos - line.from, text.length)
  let end = start
  while (start > 0 && /[\w$]/.test(text[start - 1])) start -= 1
  while (end < text.length && /[\w$]/.test(text[end])) end += 1
  if (end <= start) return null
  return text.slice(start, end)
}

/**
 * The command of the text version of "find usages" (NAV-03).
 * @param {any} view the editor
 * @returns {boolean} true when a word was found
 */
export function findUsagesTextCommand(view) {
  if (view === null || view === undefined) return false
  const word = wordAtCursor(view.state, view.state.selection.main.head)
  if (word === null) return false
  runTextUsageSearch(word)
  return true
}

/**
 * The key bindings of the plugin.
 *
 * The keys come from the settings of the plugin (`goToDefinition`,
 * `findUsages`, `findUsagesText`, `complete`), so a user can move them.
 *
 * The rename and format keys of the language server stay free: `F2` renames
 * a file and `Shift-Alt-f` updates the references of the workbench.
 *
 * @returns {Array<{key: string, run: Function, preventDefault?: boolean}>} the bindings
 */
export function codeintelKeymap(store = null) {
  const entries = []
  // The library of the language-server client is loaded lazily (see
  // `lsp-lib.js`): the semantic commands are bound as soon as it is there.
  const library = lspLibrary()
  const goToDefinition = keymapKeyFor('goToDefinition')
  if (goToDefinition !== '') {
    if (store !== null) {
      entries.push({ key: goToDefinition, run: view => hybridGoToDefinition(view, store), preventDefault: true })
    } else if (library !== null) {
      entries.push({ key: goToDefinition, run: library.jumpToDefinition, preventDefault: true })
    }
  }
  const findUsages = keymapKeyFor('findUsages')
  if (findUsages !== '') {
    if (store !== null) {
      entries.push({ key: findUsages, run: view => hybridFindUsages(view, store), preventDefault: true })
    } else if (library !== null) {
      entries.push({ key: findUsages, run: library.findReferences, preventDefault: true })
    }
  }
  const findUsagesText = keymapKeyFor('findUsagesText')
  if (findUsagesText !== '') entries.push({ key: findUsagesText, run: findUsagesTextCommand, preventDefault: true })
  const complete = keymapKeyFor('complete')
  if (complete !== '') entries.push({ key: complete, run: startCompletion, preventDefault: true })

  // Phase 7 JetBrains Tier-3 semantic shortcuts:
  // Alt-Enter: Quick Fix / Code Actions
  // Shift-F6: Project-wide Semantic Rename Symbol
  // Mod-Alt-l: Reformat Code (LSP Formatting)
  // Alt-6: Toggle Problems panel
  // (F2 / Shift-F2 Next/Prev Diagnostic are bound via diagnostics editorExtension)
  entries.push({ key: 'Alt-Enter', run: view => quickFixCommand(view, () => store), preventDefault: true })
  entries.push({ key: 'Shift-F6', run: view => renameSymbolCommand(view, () => store, wordAtCursor), preventDefault: true })
  entries.push({ key: 'Mod-Alt-l', run: view => formatDocumentCommand(view), preventDefault: true })
  if (store !== null) {
    entries.push({ key: 'Alt-6', run: () => { store.toggleProblemsPanel?.(); return true }, preventDefault: true })
  }
  return entries
}

/**
 * The commands of the plugin (the context menu of the editor).
 *
 * The semantic entries need a language server; the text entry is always
 * available, so the user always has a way to find the usages of a symbol.
 * @param {{semanticNavigation: () => any, t: (key: string) => string}} store the store of the plugin
 * @returns {Array<{key: string, label: string, shortcut?: string, run: Function, enabled?: () => boolean}>} the commands
 */
export function codeintelCommands(store) {
  const isReady = () => store.semanticNavigation().findUsages.enabled
  const isNavReady = () => isReady() || store.sqliteFallbackAvailable?.() === true
  return [
    {
      key: 'codeintel.quickFix',
      label: store.t('codeintel.quickFix'),
      shortcut: 'Alt+Enter',
      run: () => {
        const view = activeLiveEditorView()
        if (view) quickFixCommand(view, () => store)
      },
      enabled: isReady,
    },
    {
      key: 'codeintel.goToDefinition',
      label: store.t('nav.goToDefinition'),
      shortcut: keymapKeyFor('goToDefinition'),
      run: () => {
        const view = activeLiveEditorView()
        if (view) hybridGoToDefinition(view, store)
      },
      enabled: isNavReady,
    },
    {
      key: 'codeintel.findUsages',
      label: store.t('nav.findUsages'),
      shortcut: keymapKeyFor('findUsages'),
      run: () => {
        const view = activeLiveEditorView()
        if (view) hybridFindUsages(view, store)
      },
      enabled: isNavReady,
    },
    {
      key: 'codeintel.findUsagesText',
      label: store.t('nav.findUsagesText'),
      shortcut: keymapKeyFor('findUsagesText'),
      run: () => {
        const view = activeLiveEditorView()
        if (view) findUsagesTextCommand(view)
      },
      enabled: () => true,
    },
    {
      key: 'codeintel.renameSymbol',
      label: store.t('codeintel.renameSymbol'),
      shortcut: 'Shift+F6',
      run: () => {
        const view = activeLiveEditorView()
        if (view) renameSymbolCommand(view, () => store, wordAtCursor)
      },
      enabled: isReady,
    },
    {
      key: 'codeintel.formatDocument',
      label: store.t('codeintel.formatDocument'),
      shortcut: 'Ctrl+Alt+L',
      run: () => {
        const view = activeLiveEditorView()
        if (view) formatDocumentCommand(view)
      },
      enabled: isReady,
    },
    {
      key: 'codeintel.problems',
      label: store.t('codeintel.problemsTitle'),
      shortcut: 'Alt+6',
      run: () => { store.toggleProblemsPanel?.() },
      enabled: () => true,
    },
  ]
}
