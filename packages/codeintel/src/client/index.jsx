/**
 * The client entry of the code intelligence plugin.
 *
 * The plugin is autonomous: it registers its own dictionaries and fills the
 * four slots of the contract (PRD-v6 §3.3):
 *
 *   - `editorBridge`    the component that receives the contract and hands
 *                        its extensions, its key bindings and its commands to
 *                        the editor of the core;
 *   - `statusItem`      the cell of the status bar that shows the state of
 *                        the semantic analysis;
 *   - `settingsSection` the group of the settings page;
 *   - `commandItem`     the entries of the editor menu.
 *
 * The plugin does NOT hard-inject the host service of the core: the core may
 * be absent, and a plugin that never starts cannot show the guidance that
 * says so (PRD-v6 §3.2). The degraded mode (DEG-01 / DEG-02) is therefore
 * the normal path of a plugin that is installed alone: no language server is
 * started, a toast says what is missing, and the settings page explains it.
 */
import React, { useState } from 'react'
import { SLOT_KEYS } from '../contract/index.js'
import { NS, en, zh } from './i18n.js'
import { CodeIntelBridge } from './bridge.jsx'
import { CodeIntelSettings } from './settings.jsx'
import { IndexDecision, MemoryDecision } from './decision.jsx'
import { SearchPopup } from './SearchPopup.jsx'
import {
  ImportToolchainModal, LspDiagnosticsModal, LspStatus, MissingToolchainPrompt,
  ProblemsModal, ProblemsStatusBadge, QuickFixModal, RenameSymbolModal, Toast,
} from './status.jsx'
import { codeintelCommands } from './extensions.js'
import { useStoreState } from './hooks.js'
import { storeOf } from './registry.js'
import { CodeIntelStore } from './store.js'
import { CSS as CODEINTEL_CSS } from './styles.js'

/** The services the plugin needs from the host. */
export const inject = ['slots', 'locale']

/** The id of the plugin as an occupant of the slots of the contract. */
const PLUGIN_ID = 'dsh-ide-codeintel'
const WORKBENCH_CM_SYMBOL = Symbol.for('dsh.ide-workbench.codemirror')
const EXTENSION_SETTINGS_SYMBOL = Symbol.for('dsh.ide-workbench.extension-settings')
const EXTENSION_SETTINGS_LISTENERS_SYMBOL = Symbol.for('dsh.ide-workbench.extension-settings-listeners')
const CODEINTEL_STYLE_ID = 'dsh-ide-codeintel-styles'

function notifyExtensionSettingsListeners() {
  const listeners = globalThis[EXTENSION_SETTINGS_LISTENERS_SYMBOL]
  if (!(listeners instanceof Set)) return
  for (const listener of [...listeners]) {
    try { listener() } catch { /* ignore */ }
  }
}
let codeintelStyleMounts = 0

function mountCodeIntelStylesheet() {
  if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
    return () => {}
  }
  codeintelStyleMounts += 1
  let el = typeof document.getElementById === 'function' ? document.getElementById(CODEINTEL_STYLE_ID) : null
  if (el === null) {
    el = document.createElement('style')
    el.id = CODEINTEL_STYLE_ID
    el.setAttribute('data-dsh-ide-codeintel', '')
    el.textContent = CODEINTEL_CSS
    document.head.appendChild(el)
  }
  return () => {
    codeintelStyleMounts = Math.max(0, codeintelStyleMounts - 1)
    if (codeintelStyleMounts === 0) {
      const active = typeof document.getElementById === 'function' ? document.getElementById(CODEINTEL_STYLE_ID) : el
      active?.remove?.()
    }
  }
}

export function CodeIntelStyles() {
  if (
    codeintelStyleMounts > 0
    && typeof document !== 'undefined'
    && typeof document.getElementById === 'function'
    && document.getElementById(CODEINTEL_STYLE_ID) !== null
  ) {
    return null
  }
  return React.createElement('style', { 'data-dsh-ide-codeintel': '' }, CODEINTEL_CSS)
}

/**
 * How long the plugin waits for the contract before it calls the IDE
 * workbench missing.
 *
 * The core declares its slots when it starts, and the plugin is injected
 * into them - the callback runs at that moment, and the contract arrives
 * with the first render of the bridge. The wait is short enough for the
 * guidance to be seen right away and long enough for a slow start of the
 * core not to be taken for a missing plugin.
 */
const DEGRADE_GRACE_MS = 1500

let cachedModalBoundary = null

function getModalBoundary() {
  if (cachedModalBoundary !== null) return cachedModalBoundary
  const Base = React?.Component
  if (typeof Base !== 'function' || Base.prototype === undefined) {
    cachedModalBoundary = ({ children }) => children ?? null
    return cachedModalBoundary
  }
  cachedModalBoundary = class CodeIntelModalBoundary extends Base {
    constructor(props) {
      super(props)
      this.state = { failed: false }
    }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    componentDidUpdate(prevProps) {
      if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
        this.setState({ failed: false })
      }
    }
    componentDidCatch(error) {
      console.error('[dsh-ide-codeintel] popup boundary caught error:', error)
    }
    render() {
      if (this.state.failed) return null
      return this.props.children
    }
  }
  return cachedModalBoundary
}

/**
 * The status item of the plugin.
 *
 * @param {{contract: any, t: (key: string) => string}} props the contract
 *   and the translator of the plugin
 * @returns {React.ReactElement} the item
 */
function CodeIntelStatusItem({ contract, t }) {
  const store = storeOf(contract, t)
  const state = useStoreState(store)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  if (store === null || state === null) return null
  const ModalBoundary = getModalBoundary()
  const searchResetKey = `${state.searchPopup?.open === true ? '1' : '0'}:${state.searchPopup?.generation ?? 0}`
  const modalsResetKey = `${state.problemsOpen === true ? '1' : '0'}:${state.quickFixModal ? '1' : '0'}:${state.renameModal ? '1' : '0'}:${state.root ?? ''}`
  return React.createElement(React.Fragment, null,
    React.createElement(ProblemsStatusBadge, { store, state }),
    React.createElement(LspStatus, {
      store,
      state,
      onOpenDiagnostics: () => setDiagnosticsOpen(true),
    }),
    diagnosticsOpen
      ? React.createElement(ModalBoundary, { resetKey: 'diag-open' },
          React.createElement(LspDiagnosticsModal, {
            store,
            state,
            onClose: () => setDiagnosticsOpen(false),
          }),
        )
      : null,
    React.createElement(ModalBoundary, { resetKey: searchResetKey },
      React.createElement(SearchPopup, { store, state }),
    ),
    React.createElement(Toast, { store, state }),
    React.createElement(ModalBoundary, { resetKey: modalsResetKey },
      React.createElement(ProblemsModal, { store, state }),
      React.createElement(QuickFixModal, { store, state }),
      React.createElement(RenameSymbolModal, { store, state }),
      React.createElement(MissingToolchainPrompt, { store, state }),
      React.createElement(ImportToolchainModal, { store, state }),
      // The two questions of the plugin (the index decision and the memory
      // warning) are drawn by the plugin's own surfaces.
      React.createElement(IndexDecision, { store, state }),
      React.createElement(MemoryDecision, { store, state }),
    ))
}

/**
 * The menu entries of the plugin.
 *
 * The core renders them in the context menu of the editor.
 *
 * @param {{contract: any, t: (key: string) => string}} props the contract
 *   and the translator of the plugin
 * @returns {React.ReactElement} the entries
 */
function CodeIntelCommandItems({ contract, t }) {
  const store = storeOf(contract, t)
  const state = useStoreState(store)
  if (store === null || state === null) return null
  // CodeIntelBridge already registers semantic commands on contract.editor,
  // which CodeEditor renders directly as structured ContextMenu rows. Avoid
  // rendering a duplicate horizontal command strip in the extra slot.
  if (Array.isArray(contract?.editor?.commandItems) && contract.editor.commandItems.length > 0) {
    return null
  }
  const commands = codeintelCommands(store)
  return React.createElement('div', { className: 'iwb-codeintel-commands' },
    commands.map(command => React.createElement('button', {
      key: command.key,
      type: 'button',
      className: 'iwb-menu-item',
      disabled: command.enabled !== undefined && command.enabled() !== true,
      onClick: () => { command.run() },
    },
      React.createElement('span', { className: 'iwb-menu-check' }, ''),
      React.createElement('span', { className: 'iwb-menu-icon' }, null),
      React.createElement('span', { className: 'iwb-menu-text' }, command.label),
      React.createElement('span', { className: 'iwb-menu-shortcut' }, command.shortcut ?? ''),
    )))
}

/**
 * Install the plugin into the host.
 *
 * @param {any} ctx the client context of the host
 * @returns {void}
 */
export function apply(ctx) {
  const t = ctx.locale.bind(NS)

  ctx.effect(() => mountCodeIntelStylesheet(), 'dsh-ide-codeintel: stylesheet')

  // The dictionaries of the plugin: the `lsp.*` / `settings.lsp*` /
  // `index.*` families and the labels of the four semantic shortcuts.
  ctx.effect(() => {
    const offZh = ctx.locale.register(NS, 'zh', zh)
    const offEn = ctx.locale.register(NS, 'en', en)
    return () => { offZh(); offEn() }
  }, 'dsh-ide-codeintel: dictionaries')

  const isWorkbenchBundleLoaded = () => globalThis[WORKBENCH_CM_SYMBOL] !== undefined

  let contractSeen = false
  /** @type {CodeIntelStore | null} standalone store for DSH native settings.section */
  let standaloneStore = null
  let settingsSectionRegistered = false
  /** @type {any} */
  let degradeTimer = null

  const ensureStandaloneStore = (degraded) => {
    if (standaloneStore === null) {
      standaloneStore = new CodeIntelStore({ t })
    }
    if (degraded) {
      standaloneStore.set({ degraded: true, degradedReason: 'workbench-missing' })
    } else {
      if (standaloneStore.state.degraded === true) {
        standaloneStore.set({ degraded: false, degradedReason: '' })
      }
      void standaloneStore.init()
      void standaloneStore.loadLspServers()
    }
    return standaloneStore
  }

  const registerNativeSettingsSection = (degraded) => {
    const store = ensureStandaloneStore(degraded)
    if (settingsSectionRegistered) return
    settingsSectionRegistered = true
    ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: PLUGIN_ID, order: 61, label: () => t('codeintel.settingsTitle'),
    }, () => React.createElement(React.Fragment, null,
      React.createElement(CodeIntelStyles),
      React.createElement(CodeIntelSettings, { contract: null, t, store, standalonePage: true }),
    ))), 'dsh-ide-codeintel: settings section')
  }

  // Contribute CodeIntel settings directly into IDE Workbench's settings surface
  // (both the in-workbench modal category bar and DSH's native `IDE 工作台`
  // settings page) so two plugins do not occupy two separate DSH settings rows.
  // A standalone DSH `settings.section` entry is only registered below when the
  // IDE Workbench plugin is absent (degraded standalone mode).
  ctx.effect(() => {
    let registry = globalThis[EXTENSION_SETTINGS_SYMBOL]
    if (!(registry instanceof Map)) {
      registry = new Map()
      globalThis[EXTENSION_SETTINGS_SYMBOL] = registry
    }
    registry.set(PLUGIN_ID, {
      id: PLUGIN_ID,
      label: () => t('codeintel.settingsTitle'),
      count: 14,
      keywords: () => [
        t('codeintel.settingsTitle'),
        t('settings.lspTitle'),
        t('settings.lspServers'),
        t('settings.lspShortcuts'),
        t('settings.lspWorkspaceRules'),
        'lsp', 'python', 'typescript', 'javascript', 'java', 'go', 'rust', 'clangd', 'yaml',
        'codeintel', 'index', '语义', '索引', '语言服务器', '代码智能', '跳转', '补全',
      ],
      render: () => React.createElement(React.Fragment, null,
        React.createElement(CodeIntelStyles),
        React.createElement(CodeIntelSettings, {
          contract: null,
          t,
          store: ensureStandaloneStore(false),
          standalonePage: false,
        }),
      ),
    })
    notifyExtensionSettingsListeners()
    return () => {
      registry.delete(PLUGIN_ID)
      notifyExtensionSettingsListeners()
    }
  }, 'dsh-ide-codeintel: embedded workbench settings contributor')

  const enterDegradedMode = () => {
    if (contractSeen) return
    if (isWorkbenchBundleLoaded()) {
      ensureStandaloneStore(false)
      return
    }
    ensureStandaloneStore(true).toast('error', t('codeintel.workbenchMissing'), t('codeintel.workbenchMissingHint'))
    registerNativeSettingsSection(true)
  }

  degradeTimer = setTimeout(() => { enterDegradedMode() }, DEGRADE_GRACE_MS)

  /**
   * The contract arrived: the plugin is not degraded any more.
   * @param {any} contract the contract of the core
   */
  const onContract = (contract) => {
    if (contract === null || contract === undefined) return
    contractSeen = true
    if (degradeTimer !== null) {
      clearTimeout(degradeTimer)
      degradeTimer = null
    }
    if (standaloneStore !== null && standaloneStore.state.degraded === true) {
      standaloneStore.set({ degraded: false, degradedReason: '' })
      void standaloneStore.init()
      void standaloneStore.loadLspServers()
    }
  }

  ctx.effect(() => () => {
    if (degradeTimer !== null) {
      clearTimeout(degradeTimer)
      degradeTimer = null
    }
    if (standaloneStore !== null) {
      standaloneStore.dispose()
      standaloneStore = null
    }
  }, 'dsh-ide-codeintel: standalone teardown')

  // ── the four slots of the contract ───────────────────────────────────────

  ctx.effect(() => ctx.slots.inject(SLOT_KEYS.editorBridge, () => ctx.slots.register({
    name: SLOT_KEYS.editorBridge, id: PLUGIN_ID,
  }, props => React.createElement(CodeIntelBridge, { ...props, t, onContract }))), 'dsh-ide-codeintel: editor bridge')

  ctx.effect(() => ctx.slots.inject(SLOT_KEYS.statusItem, () => ctx.slots.register({
    name: SLOT_KEYS.statusItem, id: PLUGIN_ID,
  }, props => React.createElement(CodeIntelStatusItem, { ...props, t }))), 'dsh-ide-codeintel: status item')

  ctx.effect(() => ctx.slots.inject(SLOT_KEYS.settingsSection, () => ctx.slots.register({
    name: SLOT_KEYS.settingsSection, id: PLUGIN_ID,
  }, props => React.createElement(CodeIntelSettings, { ...props, t }))), 'dsh-ide-codeintel: settings section')

  ctx.effect(() => ctx.slots.inject(SLOT_KEYS.commandItem, () => ctx.slots.register({
    name: SLOT_KEYS.commandItem, id: PLUGIN_ID,
  }, props => React.createElement(CodeIntelCommandItems, { ...props, t }))), 'dsh-ide-codeintel: commands')
}
