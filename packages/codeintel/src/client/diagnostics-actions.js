/**
 * JetBrains Tier-3 Real-Time Diagnostics, Quick Fix (`Alt+Enter`),
 * Project-Wide Semantic Rename (`Shift+F6`), and Format (`Ctrl+Alt+L`).
 *
 * IMPORTANT (PRD-v6 §3.5 / B1 DEG-01):
 * Zero CodeMirror classes or values may be evaluated at module top-level,
 * because `dsh-ide-codeintel` aliases `@codemirror/*` to lazy runtime proxies
 * and must load cleanly in a sandbox even when `dsh-ide-workbench` is absent.
 */
import { ViewPlugin, keymap } from '@codemirror/view'
import { lintGutter, nextDiagnostic, previousDiagnostic, setDiagnostics } from '@codemirror/lint'
import { isCodemirrorBound } from './cm-runtime.js'
import { lspLibrary } from './lsp-lib.js'
import { pathOfFileUri } from './lsp-uri.js'

let lastActiveView = null
const liveViewsByUri = new Map()
let cachedLifecyclePlugin = null

export function activeLiveEditorView() {
  if (lastActiveView !== null) return lastActiveView
  for (const view of liveViewsByUri.values()) return view
  return null
}

function toCmSeverity(lspSeverity) {
  if (lspSeverity === 1) return 'error'
  if (lspSeverity === 2) return 'warning'
  if (lspSeverity === 3) return 'info'
  return 'hint'
}

function clampOffset(doc, offset) {
  const len = doc?.length ?? 0
  if (!Number.isFinite(offset)) return 0
  return Math.max(0, Math.min(len, Math.trunc(offset)))
}

export function lspPositionToOffset(doc, pos) {
  if (!doc || !pos || !Number.isFinite(pos.line)) return 0
  const lineNum = Math.max(1, Math.min(doc.lines, Math.trunc(pos.line) + 1))
  const line = doc.line(lineNum)
  const ch = Number.isFinite(pos.character) ? Math.max(0, Math.trunc(pos.character)) : 0
  return Math.min(line.to, line.from + ch)
}

export function pushDiagnosticsToView(view, plugin, rawDiagnostics) {
  if (!view || !plugin) return
  const list = Array.isArray(rawDiagnostics) ? rawDiagnostics : []
  const doc = view.state.doc
  const baseDoc = plugin.syncedDoc ?? doc
  const cmItems = list.map((item) => {
    let from = lspPositionToOffset(baseDoc, item?.range?.start)
    let to = lspPositionToOffset(baseDoc, item?.range?.end)
    if (plugin.unsyncedChanges) {
      try {
        from = plugin.unsyncedChanges.mapPos(from)
        to = plugin.unsyncedChanges.mapPos(to)
      } catch { /* fallback to unmapped */ }
    }
    from = clampOffset(doc, from)
    to = clampOffset(doc, Math.max(from, to))
    const sourceTag = typeof item?.source === 'string' && item.source !== ''
      ? (item.code !== undefined ? `${item.source}(${item.code})` : item.source)
      : (item?.code !== undefined ? String(item.code) : '')
    return {
      from,
      to,
      severity: toCmSeverity(item?.severity ?? 1),
      source: sourceTag || undefined,
      message: String(item?.message ?? ''),
    }
  })
  try {
    view.dispatch(setDiagnostics(view.state, cmItems))
  } catch {
    /* view may be mid-unmount */
  }
}

function ensureLifecyclePlugin(getStore, hooks) {
  if (cachedLifecyclePlugin !== null) return cachedLifecyclePlugin
  cachedLifecyclePlugin = ViewPlugin.fromClass(class CodeIntelViewTracker {
    constructor(view) {
      this.view = view
      this.uri = ''
      this.syncTimer = null
      lastActiveView = view
      this.#bindUri()
    }

    #bindUri() {
      const library = lspLibrary()
      const plugin = library ? library.LSPPlugin.get(this.view) : null
      if (!plugin || typeof plugin.uri !== 'string' || plugin.uri === '') return
      if (this.uri !== plugin.uri) {
        if (this.uri !== '') {
          hooks?.unregisterEditorView?.(this.uri, this.view)
          if (liveViewsByUri.get(this.uri) === this.view) liveViewsByUri.delete(this.uri)
        }
        this.uri = plugin.uri
        liveViewsByUri.set(this.uri, this.view)
        hooks?.registerEditorView?.(this.uri, this.view)
        const cached = getStore?.()?.diagnosticsForUri?.(this.uri)
        if (Array.isArray(cached) && cached.length > 0) {
          setTimeout(() => pushDiagnosticsToView(this.view, plugin, cached), 0)
        }
      }
    }

    update(update) {
      if (update.focusChanged && update.view.hasFocus) {
        lastActiveView = update.view
      }
      this.#bindUri()
      if (update.docChanged) {
        if (this.syncTimer !== null) clearTimeout(this.syncTimer)
        this.syncTimer = setTimeout(() => {
          this.syncTimer = null
          const library = lspLibrary()
          const plugin = library ? library.LSPPlugin.get(this.view) : null
          if (plugin) {
            try { plugin.client.sync() } catch { /* disconnected */ }
          }
        }, 350)
      }
    }

    destroy() {
      if (this.syncTimer !== null) clearTimeout(this.syncTimer)
      if (this.uri !== '') {
        hooks?.unregisterEditorView?.(this.uri, this.view)
        if (liveViewsByUri.get(this.uri) === this.view) liveViewsByUri.delete(this.uri)
      }
      if (lastActiveView === this.view) lastActiveView = null
    }
  })
  return cachedLifecyclePlugin
}

/**
 * Build the `LSPClientExtension` passed into `new LSPClient({ extensions })`.
 * Handles `textDocument/publishDiagnostics` across all workspace files and
 * mounts the view lifecycle & debounced incremental sync plugin.
 */
export function createDiagnosticsClientExtension(getStore, hooks = {}) {
  return {
    clientCapabilities: {
      workspace: {
        configuration: true,
      },
      textDocument: {
        publishDiagnostics: {
          relatedInformation: true,
          versionSupport: true,
          codeDescriptionSupport: true,
        },
        codeAction: {
          codeActionLiteralSupport: {
            codeActionKind: {
              valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports'],
            },
          },
        },
        rename: {
          prepareSupport: true,
        },
      },
    },
    notificationHandlers: {
      'textDocument/publishDiagnostics': (client, params) => {
        if (!params || typeof params.uri !== 'string') return false
        const diagnostics = Array.isArray(params.diagnostics) ? params.diagnostics : []
        const store = getStore?.()
        store?.setFileDiagnostics?.(params.uri, diagnostics)
        const file = client.workspace.getFile(params.uri)
        const view = file?.getView?.() ?? liveViewsByUri.get(params.uri) ?? null
        const library = lspLibrary()
        const plugin = view && library ? library.LSPPlugin.get(view) : null
        if (view && plugin) {
          pushDiagnosticsToView(view, plugin, diagnostics)
        }
        return true
      },
    },
    editorExtension: (() => {
      try {
        return [
          lintGutter(),
          keymap.of([
            { key: 'F2', run: view => nextDiagnosticCommand(view) },
            { key: 'Shift-F2', run: view => prevDiagnosticCommand(view) },
          ]),
          ensureLifecyclePlugin(getStore, hooks),
        ]
      } catch {
        return []
      }
    })(),
  }
}

/**
 * Normalize an LSP `WorkspaceEdit` (`changes` and/or `documentChanges`) into a
 * `Map<uri, Array<{ range: { start, end }, newText: string }>>`.
 */
export function collectWorkspaceTextEdits(workspaceEdit) {
  const byUri = new Map()
  if (!workspaceEdit || typeof workspaceEdit !== 'object') return byUri

  const addEdits = (uri, edits) => {
    if (typeof uri !== 'string' || uri === '' || !Array.isArray(edits) || edits.length === 0) return
    const list = byUri.get(uri) ?? []
    for (const edit of edits) {
      if (edit && edit.range && typeof edit.newText === 'string') {
        list.push(edit)
      }
    }
    if (list.length > 0) byUri.set(uri, list)
  }

  if (Array.isArray(workspaceEdit.documentChanges)) {
    for (const change of workspaceEdit.documentChanges) {
      if (change && change.textDocument?.uri && Array.isArray(change.edits)) {
        addEdits(change.textDocument.uri, change.edits)
      }
    }
  }
  if (workspaceEdit.changes && typeof workspaceEdit.changes === 'object') {
    for (const [uri, edits] of Object.entries(workspaceEdit.changes)) {
      if (!byUri.has(uri)) addEdits(uri, edits)
    }
  }
  return byUri
}

/**
 * Apply an LSP `WorkspaceEdit` across all affected open and unopened project
 * files, signing transactions with `userEvent` so `fidelityGuard()` permits them
 * and `Ctrl+Z` undoes them cleanly.
 */
export async function applyWorkspaceEdit(client, workspaceEdit, userEvent = 'lsp.edit') {
  if (!client) return 0
  const byUri = collectWorkspaceTextEdits(workspaceEdit)
  if (byUri.size === 0) return 0

  let filesUpdated = 0
  for (const [uri, lspEdits] of byUri.entries()) {
    let targetView = client.workspace.getFile(uri)?.getView?.() ?? liveViewsByUri.get(uri) ?? null
    if (!targetView) {
      targetView = await client.workspace.displayFile(uri)
    }
    const doc = targetView?.state?.doc
      ?? client.workspace.getFile(uri)?.doc
      ?? (await client.workspace.requestFile(uri))?.doc
    if (!doc) continue

    const specs = lspEdits
      .map((edit) => {
        const from = lspPositionToOffset(doc, edit.range.start)
        const to = Math.max(from, lspPositionToOffset(doc, edit.range.end))
        return { from, to, insert: edit.newText }
      })
      .sort((a, b) => a.from - b.from || a.to - b.to)

    if (specs.length === 0) continue
    client.workspace.updateFile(uri, { changes: specs, userEvent })
    filesUpdated += 1
  }
  return filesUpdated
}

export function nextDiagnosticCommand(view) {
  const target = view ?? activeLiveEditorView()
  if (!target) return false
  return nextDiagnostic(target)
}

export function prevDiagnosticCommand(view) {
  const target = view ?? activeLiveEditorView()
  if (!target) return false
  return previousDiagnostic(target)
}

export function formatDocumentCommand(view) {
  const target = view ?? activeLiveEditorView()
  const library = lspLibrary()
  if (!target || !library) return false
  return library.formatDocument(target)
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  if (aStart.line > bEnd.line || bStart.line > aEnd.line) return false
  if (aStart.line === bEnd.line && aStart.character > bEnd.character) return false
  if (bStart.line === aEnd.line && bStart.character > aEnd.character) return false
  return true
}

export function quickFixCommand(view, getStore) {
  const target = view ?? activeLiveEditorView()
  const library = lspLibrary()
  if (!target || !library) return false
  const plugin = library.LSPPlugin.get(target)
  if (!plugin || plugin.client.hasCapability?.('codeActionProvider') === false) return false

  plugin.client.sync()
  const sel = target.state.selection.main
  const range = {
    start: plugin.toPosition(sel.from),
    end: plugin.toPosition(sel.to),
  }
  const store = getStore?.()
  const rawDiagnostics = store?.diagnosticsForUri?.(plugin.uri) ?? []
  const overlapping = rawDiagnostics.filter(d => d?.range && rangesOverlap(range.start, range.end, d.range.start, d.range.end))

  void plugin.client.request('textDocument/codeAction', {
    textDocument: { uri: plugin.uri },
    range,
    context: { diagnostics: overlapping },
  }).then((result) => {
    const actions = (Array.isArray(result) ? result : [])
      .filter(item => item && typeof item.title === 'string' && (item.edit || item.command))
    if (actions.length === 0) {
      store?.toast?.('info', store.t('codeintel.noQuickFixes'))
      return
    }
    store?.openQuickFixPopup?.({
      uri: plugin.uri,
      path: pathOfFileUri(plugin.uri) ?? '',
      client: plugin.client,
      actions,
    })
  }).catch((err) => {
    plugin.reportError('Code actions failed', err)
  })
  return true
}

export function renameSymbolCommand(view, getStore, wordHelper) {
  const target = view ?? activeLiveEditorView()
  const library = lspLibrary()
  if (!target || !library) return false
  const plugin = library.LSPPlugin.get(target)
  if (!plugin || plugin.client.hasCapability?.('renameProvider') === false) return false

  const head = target.state.selection.main.head
  const currentWord = typeof wordHelper === 'function'
    ? wordHelper(target.state, head)
    : (() => {
        const w = target.state.wordAt(head)
        return w ? target.state.sliceDoc(w.from, w.to) : null
      })()
  if (!currentWord) return false

  const store = getStore?.()
  store?.openRenamePopup?.({
    uri: plugin.uri,
    pos: plugin.toPosition(head),
    initialName: currentWord,
    client: plugin.client,
  })
  return true
}
