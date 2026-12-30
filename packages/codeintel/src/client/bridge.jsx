/**
 * The contract bridge of the code intelligence plugin.
 *
 * The core renders this component in its `editorBridge` slot and hands it the
 * contract as a prop (PRD-v6 §3.2). The bridge is the ONLY place where the
 * plugin meets the editor of the core:
 *
 *   - the extensions are registered through `contract.editor.registerExtensions`
 *     (the three slots of the implementation contract §4.1);
 *   - the key bindings and the commands are registered through the two other
 *     methods of the seam;
 *   - the documents are read through `contract.editor.onDocument(...)`;
 *   - the session of the browser is started when the contract arrives and
 *     released when it goes away.
 *
 * The component renders nothing: it is a seam, not a surface.
 */
import React, { useEffect, useMemo } from 'react'
import { codeintelCommands, codeintelExtensionSlots, codeintelKeymap } from './extensions.js'
import { bindCodemirror } from './cm-runtime.js'
import { loadLspLibrary } from './lsp-lib.js'
import { configureLsp, lspSessionVersion, onLspSessionChange } from './lsp-session.js'
import { storeOf } from './registry.js'

/**
 * The bridge of one session of the IDE workbench.
 *
 * @param {{contract: any, t?: (key: string) => string, onContract?: (contract: any) => void}} props
 *   the contract of the core, the translator of the plugin and the callback
 *   that tells the entry that the core is there
 * @returns {React.ReactElement} nothing at all
 */
export function CodeIntelBridge({ contract, t, onContract }) {
  const store = useMemo(() => storeOf(contract, t ?? (key => key)), [contract, t])

  useEffect(() => {
    if (store === null || store === undefined || contract === null || contract === undefined) return undefined
    // The core is there: the plugin is not degraded any more.
    onContract?.(contract)
    // The contract is the only channel to the core: the project root, the
    // documents and the files all come from it.
    const hasScopedDispose = typeof contract?.editor?.onDispose === 'function'
    store.attachContract(contract)
    store.activate()
    // The extensions are a PROVIDER: the core asks for them on every
    // refresh, so the semantic extensions (and per-file LSPPlugin) appear as
    // soon as the client session exists or the active document switches.
    let lastActivePath = store.activeDocumentPath?.() ?? ''
    const extensions = contract.editor.registerExtensions(() => codeintelExtensionSlots(store.activeDocumentPath?.() ?? '', store))
    const offCommands = contract.editor.registerCommands(codeintelCommands(store))
    const offDocument = contract.editor.onDocument((document) => {
      store.setDocument(document)
      const nextPath = store.activeDocumentPath?.() ?? ''
      if (nextPath !== lastActivePath) {
        lastActivePath = nextPath
        extensions.refresh()
      }
    })
    // Refresh editor compartments immediately whenever any primary or pooled
    // LSPClient connects, re-handshakes, switches scope, or disconnects.
    const offSession = onLspSessionChange(() => {
      extensions.refresh()
    })
    // Bootstrap settings, language server registry, and lazy file-driven LSP
    // readiness after `onDocument` seeded the initial open tab (if any).
    void store.bootstrapSession?.()
    // The session of the browser belongs to the contract: it starts with it
    // and ends when the workspace store is evicted (or switched away).
    //
    // The library of the language-server client needs the CodeMirror runtime
    // of the core, so it is loaded HERE - after the contract arrived, and
    // after the runtime was published (the contract carries it).
    bindCodemirror(contract.editor?.codemirror)
    /** The undo of the key bindings, once they were registered. */
    let offKeymap = null
    void loadLspLibrary().then(() => {
      // The semantic keys are bound after the library: `jumpToDefinition` and
      // `findReferences` belong to it.
      offKeymap = contract.editor.registerKeymap(codeintelKeymap(store))
      configureLsp(store, { lazyActivation: true })
      extensions.refresh()
    }, error => {
      console.warn('[codeintel] the client library could not be loaded:', error instanceof Error ? error.message : error)
    })
    // The semantic extensions are empty while there is no client, so the
    // editor has to be reconfigured when the session comes up.
    let version = lspSessionVersion()
    const unsubscribe = store.subscribe(() => {
      const next = lspSessionVersion()
      if (next === version) return
      version = next
      extensions.refresh()
    })
    return () => {
      offSession()
      unsubscribe()
      offDocument()
      offCommands()
      if (offKeymap !== null) offKeymap()
      extensions.dispose()
      store.suspendPolling?.()
      // Only tear down the warm LSP session on React unmount when the contract
      // lacks workspace-store disposal hooks (e.g. standalone test doubles).
      // In DSH, collapsing the sidebar or switching between Sessions inside the
      // same workspace keeps the warm LSP session alive for instant 0ms resume.
      if (!hasScopedDispose) {
        store.detachContract()
      }
    }
  }, [contract, store, onContract])

  return null
}
