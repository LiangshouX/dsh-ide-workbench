/**
 * The workbench store: one shared repository snapshot behind all four tool
 * windows (Project / Commit / Git / Terminal).
 *
 * The store lives for the lifetime of the plugin fiber (created in `apply`),
 * not for the lifetime of the rendered panel, so switching back to the
 * Conversation and returning keeps tabs, expanded folders and layout.
 */
import { call as hostCall, rawUrl as hostRawUrl } from './api.js'
import { formatTemplate } from './i18n.js'
import {
  DEFAULT_CHANGELIST, assignChangelist, changelistOf, isEntryChecked, splitCommitGroups, checkedPathsOf,
} from './commit-model.js'
import { baseName, debounce, dirName, formatGitDate } from './util.js'
import {
  fileAddressFor, fileUrlForPath, isAmbiguousLinkPath, parseFileAddress, relativeLinkCandidateEntries, resolveFileAddress,
} from './file-address.js'
import { openInDefaultSidebar } from './file-link.js'
import {
  composeAiReviewComposerPrompt, composeCodeReference, formatFileMention, hasChatInput, insertChatText,
} from './chat-bridge.js'
import { isPathWithin, relativePathWithin, sameScopePath, sessionCwdOf } from './workspace-scope.js'
import { pasteRefusal } from './tree-clipboard.js'
import { languageIdForPath } from './languages.js'
import { createEditorSeamForStore } from './contract.js'
import {
  nextId, extOf, isMarkdownPath, parentPath, joinPath, errorMessage,
  isAborted, sameGitStatus, isPlainRelativeLinkPath, normalizeNewlines, countWords,
  documentStats, relativeSegments, emptyBlame, initialState,
} from './doc-stats.js'
import { EditorSessionPool } from './editor-session-pool.js'
import { StoreCache as BaseStoreCache } from './store-cache.js'
import { NavigationHistory, isSvgPath } from './nav-history.js'
import { buildClipboardUnifiedDiff } from './file-symbols.js'

export const perfCounters = process.env.NODE_ENV !== 'production'
  ? { notify: 0, git: 0, gitSubprocesses: 0, fs: 0, stores: 0 }
  : null

if (process.env.NODE_ENV !== 'production' && typeof window !== 'undefined') {
  window.__iwbPerf = perfCounters
}

export class StoreCache extends BaseStoreCache {
  constructor(options = {}) {
    super({
      ...options,
      onResize: (size) => {
        if (process.env.NODE_ENV !== 'production' && perfCounters !== null) perfCounters.stores = size
        options.onResize?.(size)
      },
    })
  }
}

export {
  nextId, extOf, isMarkdownPath, normalizeNewlines,
  countWords, documentStats, relativeSegments,
}

const RESTORED_TREE_DELAY_MS = 200
const EXPAND_CONCURRENCY = 8

/**
 * One host call, counted for the development metrics.
 * @param {string} method
 * @param {Record<string, unknown>} [payload]
 * @param {AbortSignal} [signal]
 */
function call(method, payload = {}, signal) {
  if (process.env.NODE_ENV !== 'production' && perfCounters !== null) {
    if (method.startsWith('fs.')) perfCounters.fs += 1
    else if (method.startsWith('git.')) perfCounters.git += 1
  }
  return hostCall(method, payload, signal)
}


export class WorkbenchStore {
  /**
   * @param {any} ctx client cordis context
   * @param {() => string} t bound translate function
   * @param {string} [preferredRoot] workspace root this store belongs to
   */
  constructor(ctx, t, preferredRoot = '') {
    this.ctx = ctx
    this.t = t
    /**
     * Identity of this page's store. It scopes terminal clientIds (and is sent
     * to the host) so a refreshed page can never resume a PTY left behind by
     * a previous page; within one store - including across DSH Session
     * switches, which keep the store - it stays the same and the persistent
     * PTY is reused.
     */
    this.instanceId = typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `iwb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    this.preferredRoot = typeof preferredRoot === 'string' ? preferredRoot : ''
    this.state = initialState()
    this.listeners = new Set()
    this.pollTimer = null
    /** Timer of the background listing of the restored folders (PERF-07). */
    this.restoredTimer = null
    this.polling = false
    /**
     * The controller of the paste that is running.
     *
     * The copy of a big folder happens in the host and may take a while: the
     * user has to be able to stop it, and the abort has to reach the host
     * that is doing the copying.
     */
    this.pasteController = null
    /**
     * The revision of the git snapshot the client holds.
     *
     * The host gives every snapshot a revision and answers "nothing changed"
     * when the client names the one it already has. The revision is a token
     * of the protocol and not a part of the state: keeping it out of the
     * state is what lets an unchanged poll write NOTHING at all - a poll that
     * writes wakes every subscriber of the workbench and re-renders the whole
     * panel every two seconds.
     * @type {number}
     */
    this.statusRevision = 0
    this.persist = debounce(() => { void this.#persist() }, 700)
    this.toastTimer = null
    /** Per-folder request generation, so a stale listing cannot win. */
    this.treeTokens = new Map()
    /** Per-tab content read generation, so forced reloads and project switches stay race-free. */
    this.tabLoadTokens = new Map()
    /** Bounded LRU pool of CodeMirror editor states and PDF page positions across tab switches. */
    this.sessionPool = new EditorSessionPool(20)
    /** Cross-file / jump navigation history stack (Alt+Left / Alt+Right). */
    this.navHistory = new NavigationHistory(60)
    this.autoSaveTimers = new Map()
    this.activeEditorApi = null
    this.symbolsToken = 0
    this.runDiscoverToken = 0
    this.historyToken = 0
    this.shelfDetailCache = new Map()
    this.gitRequestToken = 0
    this.gitDetailToken = 0
    /** Request generation of the blame panel, so a stale answer cannot win. */
    this.blameToken = 0
    this.searchToken = 0
    /**
     * The abort controller of the running global search.
     *
     * A new search aborts the previous one: the answer of an outdated scan is
     * dropped anyway, and a scan that keeps reading the whole workspace while
     * the user is still typing is what makes the search feel stuck.
     */
    this.searchAbort = null
    this.settingsFile = ''
    this.initPromise = null
    this.unsubscribers = []
    /** Layout hidden by Ctrl+Shift+F12, restored by a second press. */
    this.hiddenLayout = null
    /** The dock group the user last opened ('left' or 'bottom'). */
    this.lastToolGroup = 'left'
    /**
     * The editor seam of the client contract (PRD-v6 §4).
     *
     * The seam belongs to the store: the extensions, the key bindings and the
     * commands of one session must never leak into another one.
     */
    this.editorSeam = createEditorSeamForStore(this)
    /**
     * Whether the document visibility listener is registered.
     *
     * The listener belongs to the document and not to the panel, so it is
     * registered once for the lifetime of the store and removed again in
     * `dispose()`.
     */
    this.visibilityBound = false
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.#onVisibilityChange)
      this.visibilityBound = true
    }
  }

  // ── subscription ──────────────────────────────────────────────────────
  subscribe = (listener) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * The listener of the document visibility.
   *
   * A hidden page cannot keep its cadence: the browser throttles the timers
   * of a background page to once a minute. A window that was minimised
   * therefore showed the status of a minute ago for up to a minute - and the
   * status bar said "unknown (retrying…)" even though the server was healthy.
   * The listener gives the window its status back as soon as it comes to
   * the front, instead of waiting for the throttled interval.
   */
  #onVisibilityChange = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
    // The work a poll tick would have done: the git status. It is a FRESH
    // one: the page was hidden, and a hidden page does not keep the cadence
    // of the host - the watch of the host may also have missed a change that
    // happened while the page was in the background.
    void this.pollStatus({ fresh: true })
  }

  getSnapshot = () => this.state

  /**
   * The repository every git call works on (GIT-01).
   *
   * The Git window may read another repository than the Project tree, but the
   * two stay independent: only the git calls follow this root.
   */
  get gitRoot() {
    return this.state.gitRepoRoot || this.state.root
  }

  /**
   * Point the Git window at another repository.
   *
   * Only the Git window follows: the file tree, the project root and the open
   * tabs stay exactly as they are (PRD-v4 §4.1).
   * @param {string} path absolute repository root
   */
  async setGitRepoRoot(path) {
    if (typeof path !== 'string' || path === '') return
    if (sameScopePath(path, this.state.gitRepoRoot)) return
    this.set({
      gitRepoRoot: path,
      // The commit selection belongs to the repository it was made in
      // (PRD-v4 review M3): the old repository's paths must not be added to
      // the new one.
      commit: this.#resetCommitSelection(),
    })
    // The diff tabs belong to the old repository: they would show its
    // content against the new one (PRD-v4 review L3).
    this.#closeRepositoryTabs()
    // The Git window now reads another repository: its log, branches and
    // status are reloaded.
    await this.refreshStatus({ initial: true })
  }

  /** Close the tabs that belong to the repository the Git window reads. */
  #closeRepositoryTabs() {
    const index = this.state.tabs.findIndex(tab => tab.kind === 'diff')
    if (index < 0) return
    const ids = new Set(this.state.tabs.filter(tab => tab.kind === 'diff').map(tab => tab.id))
    const tabs = this.state.tabs.filter(tab => !ids.has(tab.id))
    let activeId = this.state.activeId
    if (ids.has(activeId)) {
      const next = tabs[Math.min(index, tabs.length - 1)]
      activeId = next?.id ?? null
    }
    this.set({ tabs, activeId })
  }

  /**
   * The repository the Git window reads by default.
   *
   * The Project root when it is a repository, otherwise the first candidate
   * repository of the workspace (PRD-v4 §4.1).
   * @param {string} projectRoot
   */
  #defaultGitRepoRoot(projectRoot) {
    const repos = this.state.gitRepos ?? []
    if (repos.some(repo => sameScopePath(repo.path, projectRoot))) return projectRoot
    const first = repos[0]
    return first?.path ?? projectRoot
  }

  /**
   * Replace state and notify (one render per change).
   *
   * A patch whose values are all `===` to the current state changes nothing,
   * so it neither replaces the state object nor wakes the subscribers: one
   * `set` costs one render only when something really changed. Reference
   * types (`Set`, `Map`, arrays) compare by reference, as they always did.
   * @param {Record<string, unknown>} patch
   */
  set(patch) {
    if (patch === null || typeof patch !== 'object') {
      this.state = { ...this.state, ...patch }
      this.#notify()
      return
    }
    let changed = false
    for (const key of Object.keys(patch)) {
      if (this.state[key] !== patch[key]) {
        changed = true
        break
      }
    }
    if (!changed) return
    const previousLeft = this.state.layout?.left
    this.state = { ...this.state, ...patch }
    this.#notify()
    // The Commit window shows the per-file line counts, and those are only
    // fetched while it is visible: switching to it refreshes the status right
    // away instead of waiting for the next poll (PRD-v4 review L7).
    if (patch.layout?.left === 'commit' && previousLeft !== 'commit') {
      void this.refreshStatus({ silent: true, force: true })
      void this.loadShelves()
    }
  }

  /** Wake every subscriber (one render). */
  #notify() {
    for (const listener of this.listeners) listener()
    if (process.env.NODE_ENV !== 'production' && perfCounters !== null) perfCounters.notify += 1
  }

  /**
   * Subscribe to one slice of the state.
   *
   * The callback runs only when the selected slice really changed, so a
   * panel that reads a few fields is not woken by every unrelated change.
   * @param {(state: any) => unknown} selector picks the slice
   * @param {(slice: unknown) => void} notify called with the new slice
   * @param {(left: unknown, right: unknown) => boolean} [isEqual]
   * @returns {() => void} unsubscribe
   */
  subscribeSlice(selector, notify, isEqual = Object.is) {
    let current = selector(this.state)
    const listener = () => {
      const next = selector(this.state)
      if (isEqual(current, next)) return
      current = next
      notify(next)
    }
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Patch one nested slice. */
  patch(key, patch) {
    this.set({ [key]: { ...this.state[key], ...patch } })
  }

  /** Show a transient toast. */
  toast(kind, text, detail, action) {
    const id = nextId('toast')
    this.set({ toast: { id, kind, text, detail: detail ?? '', action: action ?? null } })
    if (this.toastTimer !== null) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      if (this.state.toast?.id === id) this.set({ toast: null })
    }, kind === 'error' ? 9000 : 4500)
  }

  /** Ask the user to confirm one destructive action. */
  askConfirm(title, body, confirmLabel, onConfirm, danger = true) {
    this.set({
      confirm: {
        title,
        body,
        confirmLabel,
        cancelLabel: this.t('common.cancel'),
        danger,
        onConfirm,
      },
    })
  }

  /**
   * A dialog with an explicit action list (save / discard / cancel, etc.).
   * The first action is focused, so `Enter` never triggers the destructive one.
   * @param {string} title
   * @param {string} body
   * @param {Array<{key: string, label: string, action: Function, primary?: boolean, danger?: boolean}>} actions
   */
  askChoice(title, body, actions) {
    this.set({
      confirm: {
        title,
        body,
        actions: Array.isArray(actions) ? actions : [],
      },
    })
  }

  dismissConfirm() {
    this.set({ confirm: null })
  }

  // ── boot ──────────────────────────────────────────────────────────────
  /**
   * Load settings and the workspace once. Concurrent callers share the same
   * promise; a failed boot is retried by the Workbench's Retry action.
   * @returns {Promise<void>}
   */
  init() {
    if (this.initPromise !== null && this.state.fatal === null) return this.initPromise
    if (this.state.fatal !== null) this.set({ phase: 'booting', fatal: null })
    this.initPromise = this.#runInit()
    return this.initPromise
  }

  async #runInit() {
    this.unsubscribers.push(this.ctx.locale.subscribe(() => {
      this.set({ localeTick: this.state.localeTick + 1 })
    }))
    try {
      const settingsResult = await call('settings.get')
      this.settingsFile = settingsResult.file
      const workspaces = await call('workspace.list')
      const settings = settingsResult.value
      // A workspace-scoped store boots at the active Session's cwd, so the
      // conversation and the IDE show the same project. Without one (the
      // settings page store, or an older host) fall back to the old policy.
      const preferred = this.preferredRoot !== '' ? this.preferredRoot : this.#pickRoot(settings, workspaces)
      const savedProject = preferred !== undefined ? settings?.projectRoots?.[preferred] : undefined
      this.set({
        settings,
        workspaces: workspaces.items,
        home: workspaces.defaultDirectory ?? '',
        workspaceRoot: preferred ?? '',
      })
      const initialRoot = typeof savedProject === 'string' && savedProject !== '' ? savedProject : (preferred ?? '')
      this.set({ root: initialRoot, phase: 'ready' })
      if (preferred !== undefined && preferred !== '') {
        await this.loadProjects(preferred)
        const projectRoot = this.#projectRootFor(preferred)
        this.set({ root: projectRoot, gitRepoRoot: this.#defaultGitRepoRoot(projectRoot) })
        this.#restoreWorkspace(projectRoot)
        void this.loadRestoredTree({ lazy: true })
        this.patch('commit', { mode: settings?.editor?.sideBySide === false ? 'unified' : 'side' })
        void this.refreshStatus({ initial: true })
        void this.refreshShells()
        if (settings?.lastRoot === undefined || settings.lastRoot === '') {
          // First run: remember the chosen root so the next launch opens the
          // same workspace. Later activations must NOT rewrite lastRoot: an
          // in-flight init from a hot reload could otherwise overwrite a root
          // the user just switched to.
          this.state = { ...this.state, settings: { ...(this.state.settings ?? settings), lastRoot: preferred } }
          void call('settings.update', { patch: { lastRoot: preferred } })
            .then((result) => {
              if (result?.value != null) this.state = { ...this.state, settings: result.value }
            })
            .catch(() => {})
        }
      } else {
        this.set({ rootPicker: true })
      }
    } catch (error) {
      this.set({ phase: 'ready', fatal: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Ensure the store is booted; safe to call from a chat file-link bridge. */
  async ensureInit() {
    if (this.state.phase === 'ready' && this.state.root !== '') return true
    await this.init()
    return this.state.phase === 'ready' && this.state.root !== ''
  }

  /**
   * Resolve and open one `dsh-resource://file/…` link in the workbench.
   *
   * A chat link can name three places:
   * - a file inside the selected IDE project → open it;
   * - a file inside the DSH workspace but outside the selected IDE project
   *   (for example the IDE project is a first-level sub-folder) → report
   *   `needs-project-switch` so the caller can ask before widening the IDE
   *   project to the workspace root;
   * - a file outside the workspace → report `outside-workspace`; the caller
   *   hands it to DSH's own sidebar instead of erroring.
   *
   * A relative link may also name a file of the IDE project root without
   * saying so (PRD-v4 §7.6.2): the absolute reading is tried first and the
   * relative candidates → project root, Session cwd, workspace root → get
   * their turn when the link does not resolve.
   *
   * The chat's own file opener resolves a path against the viewing Session's
   * workspace and hands the address to `sidebarRight.openResource`; this method
   * turns that address into an absolute path and reveals it in the Project tree
   * at the requested line.
   *
   * @param {string} address the resource address
   * @param {{ line?: number, switchProject?: boolean }} [options] `switchProject`
   *   agrees to widen the IDE project to the workspace root
   * @returns {Promise<{
   *   status: 'opened' | 'needs-project-switch' | 'outside-workspace' | 'dirty' | 'failed',
   *   absolute?: string,
   * }>}
   */
  async openExternalFile(address, options = {}) {
    const parsed = parseFileAddress(address)
    if (parsed === undefined) return { status: 'failed' }
    if (!(await this.ensureInit())) return { status: 'failed' }
    const linkCwd = parsed.scope === 'session'
      ? sessionCwdOf(this.ctx, parsed.sessionId)
      : ''
    const cwd = linkCwd || this.state.workspaceRoot
    const absolute = resolveFileAddress(parsed, cwd)
    if (absolute === undefined) return { status: 'failed' }
    const workspace = this.state.workspaceRoot || cwd
    // Not inside the DSH workspace at all: this window must not claim it. The
    // caller falls back to DSH's own sidebar, which keeps its own security and
    // preview rules for files that live outside the project.
    if (workspace === '' || !isPathWithin(workspace, absolute)) {
      // One leading slash is the ambiguous shape: the link may name a file
      // relative to the project root, the Session cwd or the workspace root.
      // The absolute reading landed outside the workspace, so the relative
      // candidates get their turn → always inside the workspace fence.
      if (isAmbiguousLinkPath(parsed.path, this.state.workspaceRoot)) {
        const candidate = await this.#firstExistingCandidate(parsed)
        if (candidate !== undefined) return this.#openResolved(candidate, workspace, options)
      }
      return { status: 'outside-workspace', absolute }
    }
    if (this.#insideRoot(absolute)) {
      this.#revealInProject(absolute, options.line)
      return { status: 'opened', absolute }
    }
    // Inside the workspace but outside the current IDE project (the project is
    // a sub-folder). A plain relative link may still name a file of the
    // project root, so the candidates are tried before the project is widened.
    if (isPlainRelativeLinkPath(parsed.path)) {
      const candidate = await this.#firstExistingCandidate(parsed)
      if (candidate !== undefined) return this.#openResolved(candidate, workspace, options)
    }
    if (this.state.tabs.some(tab => tab.dirty === true)) {
      return { status: 'dirty', absolute }
    }
    if (options.switchProject !== true) {
      return { status: 'needs-project-switch', absolute }
    }
    // The carrier tab asks for the switch from a surface where no workbench
    // is mounted, so the switch happens without a dialog.
    const switched = await this.selectProject(workspace)
    if (switched === false || !this.#insideRoot(absolute)) {
      return { status: 'failed', absolute }
    }
    this.#revealInProject(absolute, options.line)
    return { status: 'opened', absolute }
  }

  /**
   * The fallback candidates of one chat link, in the order of PRD-v4 §7.4:
   * the IDE project root, then the Session cwd, then the workspace root.
   * @param {{ scope: string, sessionId?: string, path: string }} parsed
   * @returns {{ base: string, rel: string, absolute: string }[]}
   */
  #linkCandidates(parsed) {
    return relativeLinkCandidateEntries(parsed.path, [
      this.state.root,
      parsed.scope === 'session' ? sessionCwdOf(this.ctx, parsed.sessionId) : '',
      this.state.workspaceRoot,
    ])
  }

  /**
   * The first fallback candidate that exists on disk.
   *
   * Every candidate is fenced by the DSH workspace: a file outside it is never
   * opened here, whatever the link says. The host route is the second barrier →
   * it refuses a path that leaves its root again after `..` is resolved.
   * @param {{ scope: string, sessionId?: string, path: string }} parsed
   * @returns {Promise<string | undefined>} the absolute path of the winner
   */
  async #firstExistingCandidate(parsed) {
    const workspace = this.state.workspaceRoot
    if (workspace === '') return undefined
    for (const candidate of this.#linkCandidates(parsed)) {
      if (!isPathWithin(workspace, candidate.absolute)) continue
      try {
        // The host fence is the workspace, the same one the client uses: a
        // candidate that leaves its own base but stays inside the workspace
        // must not be rejected by the host (PRD-v4 review L2).
        await call('fs.stat', { root: workspace, path: candidate.absolute })
        return candidate.absolute
      } catch {
        // This candidate does not exist (or is not reachable): try the next
        // base. A link that names nothing at all stays with DSH's sidebar.
      }
    }
    return undefined
  }

  /**
   * Route one resolved absolute path to the workbench.
   * @param {string} absolute
   * @param {string} workspace the DSH workspace root
   * @param {{ line?: number, switchProject?: boolean }} options
   */
  async #openResolved(absolute, workspace, options) {
    if (this.#insideRoot(absolute)) {
      this.#revealInProject(absolute, options.line)
      return { status: 'opened', absolute }
    }
    if (this.state.tabs.some(tab => tab.dirty === true)) {
      return { status: 'dirty', absolute }
    }
    if (options.switchProject !== true) {
      return { status: 'needs-project-switch', absolute }
    }
    // No dialog here either: the caller cannot answer one.
    const switched = await this.selectProject(workspace)
    if (switched === false || !this.#insideRoot(absolute)) {
      return { status: 'failed', absolute }
    }
    this.#revealInProject(absolute, options.line)
    return { status: 'opened', absolute }
  }

  /** Reveal one file the workbench already accepted (tree + preview tab). */
  #revealInProject(absolute, line) {
    this.showTool('project')
    this.openFile(absolute, { preview: true, line })
  }

  /** The session-scoped resource address for one absolute path. */
  #sidebarAddressOf(path) {
    const sessionId = this.ctx.sidebarRight?.mounted?.getSnapshot()
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const cwd = sessionCwdOf(this.ctx, sessionId) || this.state.workspaceRoot
    return fileAddressFor(sessionId, cwd, path)
  }

  /**
   * Open one file in DSH's own sidebar as a separate tab.
   *
   * The built-in `text` document preview renders text, Markdown, images, PDFs,
   * Office documents and HTML; naming it avoids the better-sidebar editor and
   * gives the product's own preview for HTML, which this workbench does not
   * render.
   * @param {string} path absolute file path
   * @returns {boolean} true when the sidebar accepted the open
   */
  openInSidebar(path) {
    if (typeof path !== 'string' || path === '') return false
    const address = this.#sidebarAddressOf(path)
    const opened = address !== undefined
      && openInDefaultSidebar(this.ctx, address, { kind: 'text', ownKind: 'ide-workbench' })
    if (!opened) {
      this.toast('error', this.t('sidebar.openFailed'), path)
      return false
    }
    return true
  }

  /** Open one file in the OS default browser (the Chrome button). */
  async openInDefaultBrowser(path) {
    if (typeof path !== 'string' || path === '') return false
    try {
      await call('shell.openExternal', { url: fileUrlForPath(path), root: this.state.root })
      return true
    } catch (error) {
      this.toast('error', this.t('browser.openFailed'), errorMessage(error))
      return false
    }
  }

  // ── send to chat ─────────────────────────────────────────────────────
  /** The Session whose chat composer is on screen. */
  #chatSessionId() {
    try {
      const id = this.ctx?.sidebarRight?.mounted?.getSnapshot?.()
      return typeof id === 'string' ? id : ''
    } catch {
      return ''
    }
  }

  /** Workspace-relative path for an @ reference (forward slashes). */
  #chatRelPath(path) {
    const workspace = this.state.workspaceRoot
    if (workspace !== '' && isPathWithin(workspace, path)) {
      return String(path).slice(workspace.length).replace(/^[\\/]+/, '').split('\\').join('/')
    }
    return String(path).split('\\').join('/')
  }

  /** Insert one composed message into the composer, with feedback on failure. */
  #sendChatText(text, detail) {
    const sessionId = this.#chatSessionId()
    const sent = sessionId !== '' && insertChatText(sessionId, text)
    if (!sent) {
      this.toast('error', this.t('chat.unavailable'))
      return false
    }
    this.toast('success', this.t('chat.sent'), detail)
    return true
  }

  /**
   * Send one or more files / folders from the Project tree to the chat composer
   * as `@path` references.
   * @param {Array<{ path: string, isDir?: boolean }>} entries
   * @returns {boolean} whether the composer accepted the references
   */
  sendToChat(entries) {
    const list = Array.isArray(entries) ? entries : []
    const mentions = []
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') continue
      const mention = formatFileMention(this.#chatRelPath(entry.path), entry.isDir === true)
      if (mention !== undefined) mentions.push(mention)
    }
    if (mentions.length === 0) return false
    return this.#sendChatText(`${mentions.join(' ')} `, mentions.join(' '))
  }

  /**
   * Send a code selection to the chat composer: the file reference, the line
   * range and the selected code in a fenced block.
   * @param {{ path: string, rel?: string, text: string, fromLine: number, toLine: number }} selection
   * @returns {boolean}
   */
  sendSelectionToChat(selection) {
    const path = selection?.path
    if (typeof path !== 'string' || path === '') return false
    const mention = formatFileMention(this.#chatRelPath(path), false)
    if (mention === undefined) return false
    const text = composeCodeReference({
      mention,
      text: selection.text,
      fromLine: selection.fromLine,
      toLine: selection.toLine,
      path,
    })
    const name = selection.rel !== undefined && selection.rel !== '' ? selection.rel : baseName(path)
    return this.#sendChatText(text, `${name}:${selection.fromLine}-${selection.toLine}`)
  }

  /** Whether one absolute path is inside the selected IDE project root. */
  #insideRoot(path) {
    return isPathWithin(this.state.root, path)
  }

  /** Choose the durable root: last used → most recent workspace → default dir. */
  #pickRoot(settings, workspaces) {
    const candidates = [settings?.lastRoot, workspaces.defaultRoot, workspaces.defaultDirectory]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
    return workspaces.items[0]?.path
  }

  /**
   * Load the IDE project candidates (workspace root + first-level folders).
   * A failure is non-fatal: the workspace root is always a usable candidate.
   * @param {string} [workspaceRoot]
   */
  async loadProjects(workspaceRoot = this.state.workspaceRoot) {
    if (typeof workspaceRoot !== 'string' || workspaceRoot === '') return []
    let projects = []
    try {
      const result = await call('workspace.projects', { root: workspaceRoot })
      projects = Array.isArray(result?.projects)
        ? result.projects
            .filter(project => project !== null && typeof project === 'object' && typeof project.path === 'string')
            .map(project => ({
              path: project.path,
              name: typeof project.name === 'string' && project.name !== '' ? project.name : baseName(project.path),
              isRepo: project.isRepo === true,
              isRoot: project.isRoot === true || project.path === workspaceRoot,
            }))
        : []
    } catch {
      projects = []
    }
    if (!projects.some(project => project.path === workspaceRoot)) {
      projects.unshift({
        path: workspaceRoot,
        name: baseName(workspaceRoot),
        isRepo: false,
        isRoot: true,
      })
    }
    // The Git window offers the repositories of the workspace (GIT-01); the
    // file tree keeps its own project list.
    const gitRepos = projects
      .filter(project => project.isRepo === true)
      .map(project => ({ path: project.path, name: project.name }))
    this.set({ projects, gitRepos })
    return projects
  }

  /** The persisted project root for a workspace, when the folder still exists. */
  #projectRootFor(workspaceRoot) {
    const saved = this.state.settings?.projectRoots?.[workspaceRoot]
    if (typeof saved === 'string' && this.state.projects.some(project => project.path === saved)) return saved
    return workspaceRoot
  }

  /** Persist the selected project immediately (does not wait for debounce). */
  #rememberProjectRoot(projectRoot) {
    const workspaceRoot = this.state.workspaceRoot
    if (workspaceRoot === '' || projectRoot === '') return
    const projectRoots = { ...(this.state.settings?.projectRoots ?? {}), [workspaceRoot]: projectRoot }
    this.state = { ...this.state, settings: { ...(this.state.settings ?? {}), projectRoots } }
    void call('settings.update', { patch: { projectRoots: { [workspaceRoot]: projectRoot } } })
      .then((result) => {
        // The host answers with the whole document. An answer without one
        // must not empty the settings of the store - the decision of the
        // workbench about the semantic analysis lives in them.
        if (result !== null && typeof result === 'object' && result.value !== null && typeof result.value === 'object') {
          this.state = { ...this.state, settings: result.value }
        }
      })
      .catch(() => {})
  }

  /** Switch the DSH workspace; its project root is restored from settings. */
  async setRoot(workspaceRoot) {
    if (typeof workspaceRoot !== 'string' || workspaceRoot === '') return
    if (workspaceRoot === this.state.workspaceRoot) return
    if (this.state.tabs.some(tab => tab.dirty === true)) {
      this.askConfirm(
        this.t('editor.unsavedTitle'),
        this.t('editor.unsavedSwitchRoot'),
        this.t('editor.discardChanges'),
        () => { void this.#switchWorkspace(workspaceRoot) },
      )
      return
    }
    await this.#switchWorkspace(workspaceRoot)
  }

  async #switchWorkspace(workspaceRoot) {
    this.searchAbort?.abort()
    this.searchAbort = null
    this.searchToken += 1
    this.sessionPool.clear()
    this.navHistory.clear()
    this.tabLoadTokens.clear()
    await this.loadProjects(workspaceRoot)
    const projectRoot = this.#projectRootFor(workspaceRoot)
    this.set({
      workspaceRoot,
      root: projectRoot,
      gitRepoRoot: this.#defaultGitRepoRoot(projectRoot),
      projectPicker: false,
      dirs: new Map(),
      expanded: new Set(),
      selectedPath: '',
      filter: '',
      fileIndex: [],
      fileIndexRoot: '',
      quickOpen: false,
      tabs: [],
      activeId: null,
      status: initialState().status,
      git: { ...initialState().git },
      search: initialState().search,
      // The popup belongs to the project it was opened in: a switch closes it
      // instead of leaving the hits of the old project on screen.
      searchPopup: initialState().searchPopup,
      blame: emptyBlame(),
      // The commit selection belongs to the repository it was made in
      // (PRD-v4 §3.2): it must not survive the switch.
      commit: this.#resetCommitSelection(),
    })
    this.#rememberProjectRoot(projectRoot)
    this.#restoreWorkspace(projectRoot)
    void this.loadRestoredTree({ lazy: true })
    await this.refreshStatus({ initial: true })
    void this.refreshShells()
    void this.loadLog(true)
    void this.discoverRunConfigs()
    void this.loadShelves()
    void this.persistNow()
  }

  /**
   * Switch the IDE project root inside the current workspace.
   *
   * Unsaved drafts ask first, and the question has THREE ways out (B12):
   * cancel, discard the drafts, or save them and switch. The dialog is above
   * the project picker (LAYER-01), so it covers it.
   *
   * @param {string} projectRoot
   * @returns {Promise<boolean>} whether the project was switched
   */
  async selectProject(projectRoot) {
    if (typeof projectRoot !== 'string' || projectRoot === '') return false
    // Compare through `normalizeScopePath` so a session cwd spelled with a
    // different separator or drive-letter case still matches the project list.
    const project = this.state.projects.find(item => sameScopePath(item.path, projectRoot))
    if (project === undefined) return false
    if (sameScopePath(project.path, this.state.root)) {
      this.set({ projectPicker: false })
      return true
    }
    if (this.state.tabs.some(tab => tab.dirty === true)) {
      const dirty = this.state.tabs.filter(tab => tab.dirty === true).length
      const target = typeof project.name === 'string' && project.name !== '' ? project.name : baseName(project.path)
      this.askChoice(
        this.t('editor.unsavedTitle'),
        this.#tpl('editor.unsavedSwitchRoot', { target, count: dirty }),
        [
          { key: 'cancel', label: this.t('common.cancel'), action: () => {} },
          {
            key: 'discard', label: this.t('editor.discardAndSwitch'), danger: true,
            action: () => { void this.#switchProject(project.path) },
          },
          {
            key: 'save', label: this.t('editor.saveAndSwitch'), primary: true,
            action: () => {
              void this.saveDirtyTabs().then(() => {
                // A save that failed must not lose the edits: the switch only
                // happens when every draft was written.
                if (this.state.tabs.some(tab => tab.dirty === true)) return
                void this.#switchProject(project.path)
              })
            },
          },
        ],
      )
      return false
    }
    return this.#switchProject(project.path)
  }

  /**
   * Translate with `{placeholder}` substitution.
   *
   * The harness translate function does not interpolate, so the placeholders
   * of the code-intelligence texts are filled in here.
   * @param {string} key
   * @param {Record<string, string|number>} values
   * @returns {string}
   */
  #tpl(key, values) {
    return formatTemplate(this.t(key), values)
  }

  async #switchProject(projectRoot) {
    this.searchAbort?.abort()
    this.searchAbort = null
    this.searchToken += 1
    this.sessionPool.clear()
    this.navHistory.clear()
    this.tabLoadTokens.clear()
    this.set({
      root: projectRoot,
      gitRepoRoot: this.#defaultGitRepoRoot(projectRoot),
      projectPicker: false,
      dirs: new Map(),
      expanded: new Set(),
      selectedPath: '',
      filter: '',
      fileIndex: [],
      fileIndexRoot: '',
      quickOpen: false,
      tabs: [],
      activeId: null,
      status: initialState().status,
      git: { ...initialState().git },
      search: initialState().search,
      // The popup belongs to the project it was opened in: a switch closes it
      // instead of leaving the hits of the old project on screen.
      searchPopup: initialState().searchPopup,
      blame: emptyBlame(),
      // The checked paths and the group pins belong to the repository they
      // were made in (PRD-v4 §3.2): a path of repository A must not stay
      // pinned in the Unversioned group of repository B.
      commit: this.#resetCommitSelection(),
    })
    this.#rememberProjectRoot(projectRoot)
    this.#restoreWorkspace(projectRoot)
    void this.loadRestoredTree({ lazy: true })
    await this.refreshStatus({ initial: true })
    void this.refreshShells()
    void this.loadLog(true)
    void this.discoverRunConfigs()
    void this.loadShelves()
    void this.persistNow()
  }

  /** The commit slice without the selection of the previous repository. */
  #resetCommitSelection() {
    return {
      ...this.state.commit,
      checked: new Set(),
      unchecked: new Set(),
      buckets: {},
      pendingStage: new Set(),
      selectedPath: '',
    }
  }

  openProjectPicker() {
    if (this.state.workspaceRoot === '') {
      this.openRootPicker()
      return
    }
    this.set({ projectPicker: true })
    void this.loadProjects()
  }

  closeProjectPicker() {
    this.set({ projectPicker: false })
  }

  #restoreWorkspace(root) {
    const saved = this.state.settings?.workspaceState?.[root]
    if (saved === null || typeof saved !== 'object') {
      this.set({ expanded: new Set(), tabs: [], activeId: null })
      return
    }
    const expanded = new Set(Array.isArray(saved.expanded) ? saved.expanded.filter(item => typeof item === 'string') : [])
    const tabs = Array.isArray(saved.tabs)
      ? saved.tabs
          .filter(tab => tab !== null && typeof tab === 'object' && typeof tab.path === 'string')
          .slice(-24)
          .map(tab => ({
            id: `file:${tab.path}`,
            kind: 'file',
            path: tab.path,
            name: baseName(tab.path),
            rel: tab.rel ?? tab.path,
            preview: tab.preview === true,
            pinned: tab.pinned !== false,
            loading: false,
            content: null,
            // The counts of the status bar; they arrive with the buffer (A1).
            stats: null,
            error: null,
            scrollTop: typeof tab.scrollTop === 'number' ? tab.scrollTop : 0,
            editing: this.defaultEditing(undefined, tab.path),
            editingUserSet: false,
            view: isMarkdownPath(tab.path) && this.state.settings?.editor?.markdownPreview !== false ? 'preview' : 'code',
            draft: null,
            dirty: false,
            saving: false,
            conflict: null,
          }))
      : []
    const activeId = typeof saved.activePath === 'string' && tabs.some(tab => tab.path === saved.activePath)
      ? `file:${saved.activePath}`
      : (tabs[0]?.id ?? null)
    const layout = {
      left: saved.layout?.left === undefined ? 'project' : saved.layout.left,
      leftWidth: typeof saved.layout?.leftWidth === 'number' ? saved.layout.leftWidth : 300,
      bottom: saved.layout?.bottom === 'terminal' ? null : (saved.layout?.bottom === undefined ? null : saved.layout.bottom),
      bottomHeight: typeof saved.layout?.bottomHeight === 'number' ? saved.layout.bottomHeight : 270,
      gitDrawerWidth: typeof saved.layout?.gitDrawerWidth === 'number' ? saved.layout.gitDrawerWidth : 420,
    }
    this.set({ expanded, tabs, activeId, layout })
    // Only the focused tab is read from disk. The others wait until the user
    // focuses them, so a cold workspace does not replay every open file
    // (PRD-v4 §1.2 PERF-07).
    if (activeId !== null) void this.ensureTabContent(activeId)
  }

  async #persist() {
    const state = this.state
    if (state.workspaceRoot === '' || state.root === '') return
    const fileTabs = state.tabs
      .filter(tab => tab.kind === 'file')
      .map(tab => ({
        path: tab.path,
        rel: tab.rel,
        preview: tab.preview,
        pinned: tab.pinned,
        scrollTop: tab.scrollTop ?? 0,
      }))
    const active = state.tabs.find(tab => tab.id === state.activeId)
    const workspaceState = {
      expanded: [...state.expanded].slice(0, 3000),
      tabs: fileTabs.slice(-24),
      activePath: active?.kind === 'file' ? active.path : undefined,
      layout: state.layout,
    }
    try {
      const patch = {
        projectRoots: { [state.workspaceRoot]: state.root },
        workspaceState: { [state.root]: workspaceState },
      }
      // Workspace-scoped stores share one settings document. A background
      // store's debounce must not steal `lastRoot` from the active workspace;
      // only the visible workbench updates it.
      if (state.active === true) patch.lastRoot = state.workspaceRoot
      const result = await call('settings.update', { patch })
      // The host answers with the WHOLE document. An answer without a
      // document must not empty the settings of the store: the decision of
      // the workbench about the semantic analysis lives in them, and a
      // store without them would decide everything again from scratch.
      const answer = result !== null && typeof result === 'object' && result.value !== null && typeof result.value === 'object'
        ? result.value
        : null
      const next = answer === null ? { ...(state.settings ?? {}) } : { ...(state.settings ?? {}), ...answer }
      // Keep the in-memory document in sync without a render (the tree reads
      // settings.project.showHidden on every list call).
      this.state = { ...this.state, settings: next }
    } catch {
      // Persisting is best effort; the session keeps working in memory.
    }
  }

  async persistNow() {
    this.persist.cancel()
    await this.#persist()
  }

  // ── status polling ────────────────────────────────────────────────────
  activate() {
    this.set({ active: true })
    if (this.pollTimer === null) {
      this.pollTimer = setInterval(() => { void this.pollStatus() }, 2000)
      // A timer must not keep a Node process alive: the client bundle runs in
      // a browser, where `unref` does not exist (the host guards it the same
      // way).
      this.pollTimer?.unref?.()
    }
    if (this.state.root !== '') {
      if (this.state.statusAt === 0) {
        void this.refreshStatus({ initial: true })
      } else {
        // A hot workspace reuses its cached snapshot: coming back to it must
        // not spawn a git subprocess. The 2s poll refreshes the snapshot in
        // the background and clears the stale flag.
        this.set({ statusStale: true })
      }
    }
    if (this.state.root !== '' && !this.state.dirs.has(this.state.root)) void this.loadRestoredTree({ lazy: true })
    // Sessions survive a trip to the Conversation: the terminal view is kept
    // mounted by the sidebar, so only its visibility changes.
  }

  deactivate() {
    // Do not clear `terminal.sessions`: switching tabs must not kill the PTY
    // or the xterm scrollback. Explicit close still terminates the session.
    this.set({ active: false })
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.restoredTimer !== null) {
      clearTimeout(this.restoredTimer)
      this.restoredTimer = null
    }
    void this.persistNow()
  }

  /**
   * Drop the store for good.
   *
   * `deactivate()` only pauses the workbench. A store that is evicted from the
   * cache is gone for good, so its timers have to stop: otherwise every
   * visited workspace would keep a poll running for the rest of the session.
   */
  dispose() {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.restoredTimer !== null) {
      clearTimeout(this.restoredTimer)
      this.restoredTimer = null
    }
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
    this.searchAbort?.abort()
    this.searchAbort = null
    this.pasteController?.abort()
    this.pasteController = null
    // The visibility listener belongs to the document, not to the store: a
    // store that is dropped for good must not keep it, or it would refresh a
    // store that nobody reads any more.
    if (this.visibilityBound && typeof document !== 'undefined'
      && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.#onVisibilityChange)
    }
    this.visibilityBound = false
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try { unsubscribe() } catch { /* ignore teardown error */ }
    }
    this.editorSeam?.dispose?.()
    this.sessionPool.clear()
    this.tabLoadTokens.clear()
    if (this.state.root !== '') {
      for (const session of this.state.terminal?.sessions ?? []) {
        void call('terminal.close', { id: `${this.state.root}::${this.instanceId}::${session.key}` }).catch(() => {})
      }
    }
    this.deactivate()
    this.listeners.clear()
  }

  async pollStatus(options = {}) {
    if (!this.state.active || this.state.root === '' || this.polling) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    await this.refreshStatus({ silent: true, ...options })
    await this.#checkActiveFileOnDisk()
  }

  /**
   * Cheap mtime probe for the active file; never reads the whole buffer.
   *
   * A timestamp difference alone is not an external edit: an atomic save can
   * publish a new mtime a moment after the poll took its sample, and other
   * tools touch files without changing them. Only a content difference may
   * surface the conflict chip; a same-content touch just refreshes the
   * baseline so the next poll stays quiet.
   */
  async #checkActiveFileOnDisk() {
    const active = this.state.tabs.find(tab => tab.id === this.state.activeId)
    if (active === undefined) return
    await this.#checkTabOnDisk(active.id)
  }

  /**
   * Probe one open file tab's mtime on disk.
   *
   * Only tabs with actual unsaved user edits (`dirty === true`) raise a
   * conflict prompt; clean tabs (even when opened in editable mode) reload
   * seamlessly so external AI or git edits never trigger false conflicts.
   * @param {string} tabId
   */
  async #checkTabOnDisk(tabId) {
    const target = this.state.tabs.find(tab => tab.id === tabId)
    if (target === undefined || target.kind !== 'file' || target.loading === true) return
    if (!Number.isFinite(target.payload?.mtimeMs)) return
    const requestedRoot = this.state.root
    try {
      const info = await call('fs.stat', { root: requestedRoot, path: target.path })
      if (this.state.root !== requestedRoot) return
      if (!Number.isFinite(info.mtimeMs) || Math.abs(info.mtimeMs - target.payload.mtimeMs) <= 0.5) return
      const current = this.state.tabs.find(tab => tab.id === tabId)
      if (current === undefined) return
      if (current.dirty === true) {
        const result = await call('fs.read', { root: requestedRoot, path: current.path })
        if (this.state.root !== requestedRoot) return
        const latest = this.state.tabs.find(tab => tab.id === current.id)
        if (latest === undefined) return
        if (result.kind === 'text'
          && normalizeNewlines(result.content) === normalizeNewlines(latest.payload?.content)) {
          this.#updateTab(current.id, {
            payload: { ...(latest.payload ?? {}), ...result, content: normalizeNewlines(result.content) },
          })
          return
        }
        void hostCall('history.record', { root: requestedRoot, path: current.path, label: 'external-change' }).catch(() => {})
        this.#updateTab(current.id, { conflict: { at: Date.now(), message: this.t('editor.conflictBody') } })
      } else {
        void hostCall('history.record', { root: requestedRoot, path: current.path, label: 'external-change' }).catch(() => {})
        await this.ensureTabContent(current.id, { force: true })
      }
    } catch {
      // The file may be mid-rename; the next poll retries.
    }
  }

  /**
   * Whether the Commit window is on screen.
   *
   * Only the Commit window shows the per-file line counts, so the two
   * `git diff --numstat` calls behind them are only worth their subprocesses
   * while that window is visible.
   */
  #wantsNumstat() {
    return this.state.layout.left === 'commit'
  }

  async refreshStatus(options = {}) {
    if (this.state.root === '') return
    if (this.polling && options.silent === true && options.force !== true && options.initial !== true) return
    this.polling = true
    // The status belongs to the repository the Git window reads (GIT-01).
    const root = this.gitRoot
    // The BACKGROUND poll may take the snapshot the host already has: the
    // host watches the work tree and answers "nothing changed" without
    // running git and without shipping the snapshot again. Every explicit
    // refresh (a stage, a commit, a window that opens) asks for a new one,
    // because it wants the state of THIS moment and not the state of the
    // last tick.
    const background = options.silent === true && options.force !== true && options.fresh !== true
    try {
      const status = await call('git.status', {
        root,
        numstat: this.#wantsNumstat(),
        ...(background ? { since: this.statusRevision } : {}),
      })
      if (this.gitRoot !== root) return
      if (status !== null && typeof status === 'object' && status.unchanged === true) {
        // The work tree did not change: the snapshot on the screen is still
        // the truth. Nothing is written, so nothing is re-rendered - a poll
        // that writes wakes every subscriber of the workbench, and the whole
        // panel is rebuilt every two seconds for nothing.
        if (typeof status.revision === 'number') this.statusRevision = status.revision
        return
      }
      const previous = this.state.status
      // The panels read the whole status object (`ProjectPanel`) or its entry
      // list (`CommitPanel`), so a brand new object on every poll woke them
      // every two seconds - even in an empty repository that did not change
      // by a single byte (PRD-v5 §7.2 PERF-01). The old object stays while
      // the snapshot says the same thing: its identity is what the panel
      // slices compare.
      const changed = !sameGitStatus(previous, status)
      if (typeof status.revision === 'number') this.statusRevision = status.revision
      this.set({
        status: changed ? status : previous,
        statusError: null,
        // The snapshot is as old as this poll says it is. The timestamp moves
        // on every successful poll, but it does not touch the status object,
        // so it cannot defeat the short-circuit above.
        statusAt: Date.now(),
        statusStale: false,
      })
      if (process.env.NODE_ENV !== 'production' && perfCounters !== null && Number.isFinite(status.subprocesses)) {
        perfCounters.gitSubprocesses += status.subprocesses
      }
      // Default the history to the current branch once; the user can then pick
      // "All branches" or another branch without the poll resetting it.
      if (!this.state.git.branchInitialized && status.isRepo === true && status.detached !== true && typeof status.branch === 'string' && status.branch !== '') {
        this.patch('git', {
          branchInitialized: true,
          filters: { ...this.state.git.filters, branch: status.branch },
        })
      }
      if (changed || options.initial === true) {
        if (changed && this.state.fileIndexRoot !== '') {
          this.set({ fileIndexRoot: '' })
        }
        this.#invalidateChangedDirs(status)
        this.#refreshOpenFiles(status)
        if (changed && options.initial !== true && this.state.followAgent === true) {
          this.#followExternalChange(previous, status)
        }
        if (this.state.layout.bottom === 'git') void this.loadLog(true, { silent: true })
      }
      if (options.initial === true) {
        void this.loadLog(true, { silent: true })
        void this.loadBranches()
        void this.loadCommitMessages()
        void this.loadStashes()
      }
    } catch (error) {
      this.set({ statusError: error instanceof Error ? error.message : String(error) })
    } finally {
      this.polling = false
    }
  }

  /**
   * The key of one file inside the git status snapshot.
   *
   * The status belongs to the repository the Git window reads (PRD-v4 §4.1),
   * so its paths are relative to that repository. A file outside it has no
   * status entry at all.
   * @param {string} absolutePath the absolute path of the file
   * @returns {string | null} the repository-relative path
   */
  #statusKeyOf(absolutePath) {
    return relativePathWithin(this.gitRoot, absolutePath)
  }

  /** Reload only the expanded directories that contain a changed path. */
  #invalidateChangedDirs(status) {
    const dirtyParents = new Set()
    for (const entry of status.entries) {
      // The status paths are relative to the repository the Git window reads.
      dirtyParents.add(parentPath(joinPath(this.gitRoot, entry.path)))
    }
    const opened = [...this.state.expanded]
    for (const dir of opened) {
      if (dirtyParents.has(dir)) void this.loadDir(dir, { force: true })
    }
    // The root level itself changed (new/deleted top-level entries).
    if (status.entries.some(entry => !entry.path.includes('/') && !entry.path.includes('\\'))) {
      void this.loadDir(this.state.root, { force: true })
    }
  }

  /** Refresh open file tabs (both active and background) when changed on disk. */
  #refreshOpenFiles(status) {
    const entries = Array.isArray(status?.entries) ? status.entries : []
    if (entries.length === 0) return
    for (const tab of this.state.tabs) {
      if (tab.kind !== 'file' || tab.content === null) continue
      const key = this.#statusKeyOf(tab.path)
      if (key === null) continue
      const entry = entries.find(item => item.path === key)
      if (entry === undefined) continue
      if (tab.dirty === true) {
        const requestedRoot = this.state.root
        void call('fs.read', { root: requestedRoot, path: tab.path }).then((result) => {
          if (this.state.root !== requestedRoot) return
          const latest = this.state.tabs.find(item => item.id === tab.id)
          if (latest === undefined || result.kind !== 'text') return
          if (normalizeNewlines(result.content) !== normalizeNewlines(latest.payload?.content)) {
            this.#updateTab(tab.id, { conflict: { at: Date.now(), message: this.t('editor.conflictBody') } })
          }
        }).catch(() => {})
      } else {
        void this.ensureTabContent(tab.id, { force: true })
      }
    }
  }

  // ── file tree ─────────────────────────────────────────────────────────
  async loadDir(path, options = {}) {
    if (this.state.root === '') return
    const root = this.state.root
    const existing = this.state.dirs.get(path)
    // A forced request (refresh / project switch) supersedes an in-flight one;
    // a plain request shares it. Never return while a folder is stuck loading:
    // a stale generation must not keep the row on "loading" forever.
    if (existing !== undefined && existing.loading === true && options.force !== true) return
    if (existing !== undefined && existing.entries !== undefined && options.force !== true) return
    const token = (this.treeTokens.get(path) ?? 0) + 1
    this.treeTokens.set(path, token)
    const dirs = new Map(this.state.dirs)
    dirs.set(path, { ...(existing ?? {}), loading: true, error: null })
    this.set({ dirs })
    try {
      const listing = await call('fs.tree', { root, path })
      // A newer request for this folder, or a project switch, wins.
      if (this.state.root !== root || this.treeTokens.get(path) !== token) return
      const next = new Map(this.state.dirs)
      next.set(path, { loading: false, entries: listing.entries, truncated: listing.truncated, error: null })
      this.set({ dirs: next })
    } catch (error) {
      if (this.state.root !== root || this.treeTokens.get(path) !== token) return
      const next = new Map(this.state.dirs)
      next.set(path, { loading: false, entries: existing?.entries, error: errorMessage(error) })
      this.set({ dirs: next })
    }
  }

  /**
   * Load the persisted tree.
   *
   * By default the root and every expanded folder are listed, so a restored
   * tree never keeps a "loading" row under an expanded folder. The cold entry
   * uses `{ lazy: true }` instead: it lists the root only (one request) and
   * fills the deeper levels in the background, so switching to a big workspace
   * no longer replays its whole tree (PRD-v4 §1.2 PERF-07).
   * @param {{ lazy?: boolean }} [options]
   */
  async loadRestoredTree(options = {}) {
    if (this.state.root === '') return
    const root = this.state.root
    await this.loadDir(root)
    if (this.state.root !== root) return
    if (options.lazy === true) {
      this.#scheduleRestoredFolders(root)
      return
    }
    await Promise.all(this.#restoredFolders(root).map(dir => this.loadDir(dir)))
  }

  /** The expanded folders of the workspace state that are not listed yet. */
  #restoredFolders(root) {
    const separator = root.includes('\\') ? '\\' : '/'
    return [...this.state.expanded]
      .filter(dir => dir !== root && dir.startsWith(`${root}${separator}`) && this.state.dirs.get(dir)?.entries === undefined)
      .slice(0, 200)
  }

  /**
   * List the folders the workspace state had expanded, one after the other.
   * @param {string} root the project root the folders belong to
   */
  async #loadRestoredFolders(root) {
    for (const dir of this.#restoredFolders(root)) {
      if (this.state.root !== root) return
      await this.loadDir(dir)
    }
  }

  /** Start the background listing of the restored folders. */
  #scheduleRestoredFolders(root) {
    if (this.restoredTimer !== null) clearTimeout(this.restoredTimer)
    this.restoredTimer = setTimeout(() => {
      this.restoredTimer = null
      void this.#loadRestoredFolders(root)
    }, RESTORED_TREE_DELAY_MS)
  }

  async reloadTree() {
    const expanded = [...this.state.expanded]
    const dirs = new Map()
    this.set({ dirs })
    await this.loadDir(this.state.root, { root: true, force: true })
    for (const dir of expanded) {
      if (dir !== this.state.root) await this.loadDir(dir, { force: true })
    }
  }

  toggleDir(path) {
    const expanded = new Set(this.state.expanded)
    if (expanded.has(path)) {
      expanded.delete(path)
    } else {
      expanded.add(path)
      void this.loadDir(path)
    }
    this.set({ expanded })
    this.persist()
  }

  collapseAll() {
    this.set({ expanded: new Set([this.state.root]) })
    this.persist()
  }

  /**
   * Normalize any project-relative or differently-cased/slashed path (e.g.
   * `d:/Code/.../foo.py` from an LSP URI) onto the exact canonical spelling of
   * `this.state.root` (`D:\Code\...\foo.py`) so tabs and tree rows always match.
   * @param {string} rawPath
   * @returns {string}
   */
  #canonicalProjectPath(rawPath) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
    const trimmed = rawPath.trim()
    const root = typeof this.state.root === 'string' ? this.state.root.replace(/[\\/]+$/, '') : ''
    if (root === '') return trimmed
    const sep = root.includes('\\') ? '\\' : '/'
    const isAbs = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\\\')
    if (!isAbs) {
      const cleanRel = trimmed.replace(/^[\\/]+/, '').split(/[\\/]/).join(sep)
      return cleanRel === '' ? root : `${root}${sep}${cleanRel}`
    }
    const rel = relativePathWithin(root, trimmed)
    if (rel === null) return trimmed
    if (rel === '') return root
    return `${root}${sep}${rel.split('/').join(sep)}`
  }

  setSelectedPath(rawPath) {
    const path = this.#canonicalProjectPath(rawPath)
    const selection = typeof path === 'string' && path !== '' ? new Set([path]) : new Set()
    this.set({ selectedPath: path, selectedPaths: selection, anchorPath: path })
    if (path === '' || this.state.root === '') return
    const expanded = new Set(this.state.expanded)
    let parent = parentPath(path)
    let guard = 0
    while (parent.length >= this.state.root.length && guard < 64) {
      const isRoot = sameScopePath(parent, this.state.root)
      if (!isRoot && !expanded.has(parent)) {
        expanded.add(parent)
      }
      if (this.state.dirs.get(parent)?.entries === undefined) {
        void this.loadDir(parent)
      }
      if (isRoot) break
      const nextParent = parentPath(parent)
      if (nextParent === parent) break
      parent = nextParent
      guard += 1
    }
    this.set({ expanded })
    this.persist()
  }

  setFilter(filter) {
    this.set({ filter })
    // BOTH modes need the whole-project index: the tree search looks the
    // target file up in it (and expands the chain that leads to it), the file
    // list filters it. The index is cached per project root, so the second
    // call of a session costs nothing.
    if (filter !== '') void this.loadFileIndex()
  }

  /**
   * Expand the folders that lead to a match, in ONE commit.
   *
   * The tree search has to show the whole chain of a target file, from the
   * project root down to the folder of the file. The `expanded` set is
   * committed once - so the panel re-renders one time and not once per level -
   * and the folders themselves are then loaded with a BOUNDED number of
   * requests at a time.
   *
   * The bound matters: a common prefix can match hundreds of files, and every
   * match may live in its own folder - hundreds of parallel directory
   * listings would drown the host (and the tree) on every keystroke
   * (PRD-v8 FIND-05). No folder is dropped: they are loaded in batches.
   * @param {string[]} dirs the absolute paths of the folders
   * @returns {Promise<void>}
   */
  async expandPaths(dirs) {
    const list = (Array.isArray(dirs) ? dirs : []).filter(path => typeof path === 'string' && path !== '')
    if (list.length === 0) return
    const expanded = new Set(this.state.expanded)
    const pending = []
    for (const path of list) {
      if (path === this.state.root) continue
      if (expanded.has(path)) continue
      expanded.add(path)
      pending.push(path)
    }
    // Everything is already open: the chain of a match that was found before.
    if (pending.length === 0) return
    this.set({ expanded })
    this.persist()
    await this.#loadDirs(pending)
  }

  /**
   * Load a few directories at a time.
   *
   * The tree search may hand over hundreds of folders; the host may only be
   * asked for a few of them at the same time.
   * @param {string[]} paths the absolute paths of the folders
   * @returns {Promise<void>}
   */
  async #loadDirs(paths) {
    const limit = EXPAND_CONCURRENCY
    let cursor = 0
    const workers = []
    const size = Math.max(1, Math.min(limit, paths.length))
    for (let worker = 0; worker < size; worker += 1) {
      workers.push((async () => {
        while (cursor < paths.length) {
          const index = cursor
          cursor += 1
          try {
            await this.loadDir(paths[index])
          } catch {
            // A folder that cannot be read is not a reason to stop the rest.
          }
        }
      })())
    }
    await Promise.all(workers)
  }

  setFilterMode(mode) {
    const value = mode === 'tree' ? 'tree' : 'files'
    this.set({ filterMode: value })
    if (value === 'files' && this.state.filter !== '') void this.loadFileIndex()
  }

  /** Load the whole-project file index (cached per root). */
  async loadFileIndex(force = false) {
    if (this.state.root === '') return []
    if (!force && this.state.fileIndexRoot === this.state.root && this.state.fileIndex.length > 0) {
      return this.state.fileIndex
    }
    if (this.state.fileIndexLoading && !force) return this.state.fileIndex
    const requestedRoot = this.state.root
    this.set({ fileIndexLoading: true, fileIndexError: null })
    try {
      const result = await call('fs.files', { root: requestedRoot })
      if (this.state.root !== requestedRoot) return this.state.fileIndex
      const files = Array.isArray(result.files) ? result.files : []
      this.set({ fileIndex: files, fileIndexRoot: requestedRoot, fileIndexLoading: false })
      return files
    } catch (error) {
      if (this.state.root !== requestedRoot) return this.state.fileIndex
      this.set({
        fileIndexLoading: false,
        fileIndexError: error instanceof Error ? error.message : String(error),
      })
      return []
    }
  }

  // ── quick open / search everywhere / recent files / structure ─────────
  keymapPreset() {
    return this.state.settings?.editor?.keymap === 'vscode' ? 'vscode' : 'jetbrains'
  }

  autoSaveMode() {
    const mode = this.state.settings?.editor?.autoSave
    return mode === 'focusChange' || mode === 'afterDelay' ? mode : 'off'
  }

  registerActiveEditorApi(api) {
    this.activeEditorApi = api ?? null
  }

  getActiveEditorSymbols() {
    try {
      return this.activeEditorApi?.getSymbols?.() ?? []
    } catch {
      return []
    }
  }

  openQuickOpen(initialQuery = '') {
    const query = typeof initialQuery === 'string' ? initialQuery : ''
    this.set({ quickOpen: true, quickOpenTab: 'files', quickOpenQuery: query, quickOpenIndex: 0 })
    void this.loadFileIndex()
  }

  openCommandPalette() {
    this.set({ quickOpen: true, quickOpenTab: 'actions', quickOpenQuery: '>', quickOpenIndex: 0 })
  }

  openSearchEverywhere(tab = 'all', initialQuery = '') {
    const validTab = ['all', 'files', 'symbols', 'actions'].includes(tab) ? tab : 'all'
    const query = typeof initialQuery === 'string' ? initialQuery : ''
    this.set({
      quickOpen: true,
      quickOpenTab: validTab,
      quickOpenQuery: query,
      quickOpenIndex: 0,
    })
    void this.loadFileIndex()
    if (validTab === 'all' || validTab === 'symbols') {
      void this.loadWorkspaceSymbols(query)
    }
  }

  setQuickOpenTab(tab) {
    const validTab = ['all', 'files', 'symbols', 'actions'].includes(tab) ? tab : 'all'
    let nextQuery = String(this.state.quickOpenQuery ?? '')
    if (validTab !== 'actions' && nextQuery.trimStart().startsWith('>')) {
      nextQuery = nextQuery.trimStart().slice(1).trimStart()
    }
    this.set({ quickOpenTab: validTab, quickOpenQuery: nextQuery, quickOpenIndex: 0 })
    if (validTab === 'files' || validTab === 'all') void this.loadFileIndex()
    if (validTab === 'symbols' || validTab === 'all') void this.loadWorkspaceSymbols(nextQuery)
  }

  async loadWorkspaceSymbols(query = '') {
    if (this.state.root === '') return []
    const token = ++this.symbolsToken
    const requestedRoot = this.state.root
    const cleanQuery = String(query ?? '').trim().replace(/^>/, '').trim()
    this.set({ workspaceSymbolsLoading: true })
    try {
      const res = await hostCall('fs.symbols', { root: requestedRoot, query: cleanQuery, limit: 220 })
      if (token !== this.symbolsToken || this.state.root !== requestedRoot) return this.state.workspaceSymbols
      const list = Array.isArray(res?.symbols) ? res.symbols : []
      this.set({ workspaceSymbols: list, workspaceSymbolsLoading: false })
      return list
    } catch {
      if (token === this.symbolsToken) this.set({ workspaceSymbolsLoading: false })
      return []
    }
  }

  openRecentFiles(editedOnly = false) {
    if (this.state.recentPopup?.open === true) {
      this.toggleRecentEditedOnly()
      return
    }
    this.set({ recentPopup: { open: true, editedOnly: editedOnly === true } })
  }

  closeRecentFiles() {
    if (this.state.recentPopup?.open !== true) return
    this.set({ recentPopup: { ...this.state.recentPopup, open: false } })
  }

  toggleRecentEditedOnly() {
    const cur = this.state.recentPopup?.editedOnly === true
    this.set({ recentPopup: { open: true, editedOnly: !cur } })
  }

  openFileStructure() {
    const active = this.activeTab
    if (active === null || active.kind !== 'file') return
    this.set({ structurePopup: { open: true } })
  }

  closeFileStructure() {
    if (this.state.structurePopup?.open !== true) return
    this.set({ structurePopup: { open: false } })
  }

  #recordRecentFile(path, rel) {
    if (typeof path !== 'string' || path === '') return
    const cleanRel = typeof rel === 'string' && rel !== '' ? rel : this.relOf(path)
    const entry = { path, rel: cleanRel, name: baseName(path) }
    const filtered = (this.state.recentFiles ?? []).filter(item => item.path !== path)
    this.set({ recentFiles: [entry, ...filtered].slice(0, 30) })
  }

  async ensureTabHeadContent(id, options = {}) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file') return
    if (this.state.status?.isRepo !== true) {
      if (tab.headContent !== null && tab.headContent !== undefined) {
        this.#updateTab(id, { headContent: null, headOid: null })
      }
      return
    }
    const oid = this.state.status?.oid ?? 'HEAD'
    if (options.force !== true && tab.headOid === oid && tab.headContent !== undefined) return
    const rel = relativePathWithin(this.gitRoot, tab.path) ?? tab.rel
    if (typeof rel !== 'string' || rel === '') return
    const isUntracked = (this.state.status?.entries ?? []).some(e => e.path === rel && e.untracked === true)
    if (isUntracked) {
      this.#updateTab(id, { headContent: '', headOid: oid })
      return
    }
    try {
      const res = await hostCall('git.show', { root: this.gitRoot, rev: 'HEAD', path: rel })
      const latest = this.state.tabs.find(item => item.id === id)
      if (latest === undefined) return
      const headText = typeof res?.content === 'string' ? normalizeNewlines(res.content) : null
      this.#updateTab(id, { headContent: headText, headOid: oid })
    } catch {
      // File not yet committed in HEAD or route unavailable in isolated unit tests
    }
  }

  async listBreadcrumbSiblings(dirRel = '') {
    if (this.state.root === '') return []
    const targetPath = dirRel === '' ? this.state.root : joinPath(this.state.root, dirRel)
    try {
      const res = await hostCall('fs.tree', { root: this.state.root, path: targetPath })
      return Array.isArray(res?.entries) ? res.entries : []
    } catch {
      return []
    }
  }

  async compareWithClipboard(options = {}) {
    let clip = typeof options.clipboardText === 'string' ? options.clipboardText : null
    if (clip === null) {
      try {
        clip = await globalThis.navigator?.clipboard?.readText?.()
      } catch {
        clip = null
      }
    }
    if (typeof clip !== 'string' || clip === '') {
      this.toast('info', this.t('jb.clipboardEmpty'))
      return false
    }
    let label = typeof options.label === 'string' && options.label !== '' ? options.label : ''
    let leftText = typeof options.text === 'string' ? options.text : null
    if (leftText === null) {
      const active = this.activeTab
      if (active === null || active.kind !== 'file') return false
      label = active.rel || active.name
      leftText = typeof active.draft === 'string'
        ? active.draft
        : (typeof active.payload?.content === 'string' ? active.payload.content : '')
    }
    const diff = buildClipboardUnifiedDiff(label || 'Selection', leftText, clip)
    if (diff === '') {
      this.toast('info', this.t('jb.clipboardIdentical'))
      return true
    }
    const tabId = `diff:clipboard:${label || 'selection'}`
    const tabName = `${baseName(label || 'Selection')} <-> Clipboard`
    const existing = this.state.tabs.find(t => t.id === tabId)
    const tab = {
      id: tabId,
      kind: 'diff',
      path: label || 'Clipboard',
      rel: label || 'Clipboard',
      name: tabName,
      readOnly: true,
      staged: false,
      untracked: false,
      against: null,
      preview: false,
      pinned: true,
      loading: false,
      error: null,
      scrollTop: 0,
      mode: this.state.commit.mode,
      payload: { untracked: false, diff },
    }
    const tabs = existing !== undefined
      ? this.state.tabs.map(item => (item.id === tabId ? tab : item))
      : [...this.state.tabs, tab]
    this.set({ tabs, activeId: tabId })
    return true
  }

  openSettingsModal() {
    this.set({ settingsOpen: true })
  }

  closeSettingsModal() {
    this.set({ settingsOpen: false })
  }

  // ── Phase 6: Local History, Multi-Project Run Bar, Git Shelf & Scratches ──

  async openLocalHistory(targetPath = '') {
    const fallback = this.activeTab?.kind === 'file' ? this.activeTab.path : this.state.selectedPath
    const path = typeof targetPath === 'string' && targetPath.trim() !== '' ? targetPath.trim() : fallback
    if (typeof path !== 'string' || path === '') return
    const rel = this.relOf(path) || baseName(path)
    const token = ++this.historyToken
    this.set({
      historyPopup: {
        open: true,
        path,
        rel,
        loading: true,
        entries: [],
        selectedId: null,
        detail: null,
        restoring: false,
      },
    })
    try {
      const res = await hostCall('history.list', { root: this.state.root, path })
      if (token !== this.historyToken) return
      const entries = Array.isArray(res?.entries) ? res.entries : []
      const firstId = entries[0]?.id ?? null
      this.patch('historyPopup', { loading: false, entries, selectedId: firstId })
      if (firstId !== null) {
        await this.selectHistoryRevision(firstId)
      }
    } catch (error) {
      if (token !== this.historyToken) return
      this.patch('historyPopup', { loading: false })
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  closeLocalHistory() {
    if (this.state.historyPopup?.open !== true) return
    this.historyToken += 1
    this.patch('historyPopup', { open: false, detail: null })
  }

  async selectHistoryRevision(id) {
    const popup = this.state.historyPopup
    if (!popup?.open || typeof id !== 'string' || id === '') return
    const token = ++this.historyToken
    this.patch('historyPopup', { selectedId: id })
    try {
      const detail = await hostCall('history.get', { root: this.state.root, path: popup.path, id })
      if (token !== this.historyToken) return
      this.patch('historyPopup', { detail })
    } catch {
      if (token === this.historyToken) this.patch('historyPopup', { detail: null })
    }
  }

  async putLocalHistoryLabel(label) {
    const popup = this.state.historyPopup
    const clean = String(label ?? '').trim()
    if (!popup?.open || clean === '') return false
    try {
      await hostCall('history.record', {
        root: this.state.root,
        path: popup.path,
        label: clean,
        forceLabel: true,
      })
      const res = await hostCall('history.list', { root: this.state.root, path: popup.path })
      const entries = Array.isArray(res?.entries) ? res.entries : []
      const firstId = entries[0]?.id ?? null
      this.patch('historyPopup', { entries, selectedId: firstId })
      if (firstId !== null) await this.selectHistoryRevision(firstId)
      return true
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
      return false
    }
  }

  async restoreLocalHistory(id) {
    const popup = this.state.historyPopup
    const revId = typeof id === 'string' && id !== '' ? id : popup?.selectedId
    if (!popup?.open || !revId) return false
    this.patch('historyPopup', { restoring: true })
    try {
      await hostCall('history.restore', { root: this.state.root, path: popup.path, id: revId })
      const openTab = this.state.tabs.find(t => t.kind === 'file' && t.path === popup.path)
      if (openTab !== undefined) {
        await this.ensureTabContent(openTab.id, { force: true, discardDraft: true })
      }
      void this.refreshStatus({ silent: true, force: true })
      this.toast('success', this.t('history.restored'), baseName(popup.path))
      await this.openLocalHistory(popup.path)
      return true
    } catch (error) {
      this.patch('historyPopup', { restoring: false })
      this.toast('error', this.t('common.error'), errorMessage(error))
      return false
    }
  }

  async discoverRunConfigs(activePathOverride = '') {
    const scanRoot = this.state.workspaceRoot || this.state.root
    if (scanRoot === '') return []
    const activePath = typeof activePathOverride === 'string' && activePathOverride !== ''
      ? activePathOverride
      : (this.activeTab?.kind === 'file' ? this.activeTab.path : this.state.root)
    const token = ++this.runDiscoverToken
    try {
      const res = await hostCall('run.discover', { root: scanRoot, activePath })
      if (token !== this.runDiscoverToken) return this.state.runDiscovery?.configs ?? []
      const projects = Array.isArray(res?.projects) ? res.projects : []
      const configs = Array.isArray(res?.configs) ? res.configs : []
      const cur = this.state.runDiscovery ?? {}
      const keepSelected = cur.pinned === true && configs.some(item => item.id === cur.selectedId)
      const selectedId = keepSelected ? cur.selectedId : (configs[0]?.id ?? '')
      this.set({
        runDiscovery: {
          projects,
          configs,
          selectedId,
          pinned: keepSelected,
          loading: false,
        },
      })
      return configs
    } catch {
      return []
    }
  }

  activeRunConfig() {
    const rd = this.state.runDiscovery
    const configs = rd?.configs ?? []
    if (configs.length === 0) return null
    return configs.find(item => item.id === rd.selectedId) ?? configs[0] ?? null
  }

  selectRunConfig(id, pinned = true) {
    const rd = this.state.runDiscovery ?? { projects: [], configs: [], loading: false }
    this.set({ runDiscovery: { ...rd, selectedId: id, pinned: pinned === true } })
  }

  openRunAnything() {
    this.set({ runPopup: { open: true } })
    void this.discoverRunConfigs()
  }

  closeRunAnything() {
    if (this.state.runPopup?.open !== true) return
    this.set({ runPopup: { open: false } })
  }

  runConfiguration(target = null) {
    const cfg = target ?? this.activeRunConfig()
    if (cfg === null || typeof cfg?.command !== 'string' || cfg.command.trim() === '') {
      this.openRunAnything()
      return false
    }
    const command = cfg.command.trim()
    const cwd = typeof cfg.cwd === 'string' && cfg.cwd !== '' ? cfg.cwd : this.state.root
    const configId = typeof cfg.id === 'string' && cfg.id !== '' ? cfg.id : `adhoc:${cwd}:${command}`
    const title = typeof cfg.label === 'string' && cfg.label !== '' ? cfg.label : command

    if (cfg.id && (this.state.runDiscovery?.configs ?? []).some(item => item.id === cfg.id)) {
      this.selectRunConfig(cfg.id, true)
    }

    const existing = (this.state.terminal?.sessions ?? []).find(
      s => s.runConfigId === configId && s.status === 'running',
    )
    if (existing !== undefined) {
      this.patchTerminal(existing.key, {
        pendingCommand: command,
        commandSeq: (existing.commandSeq ?? 0) + 1,
      })
      this.activateTerminal(existing.key)
      return true
    }

    this.addTerminal({
      title,
      cwd,
      runConfigId: configId,
      command,
    })
    return true
  }

  async saveCustomRunConfig({ label, command, cwd }) {
    const scanRoot = this.state.workspaceRoot || this.state.root
    const cleanCmd = String(command ?? '').trim()
    if (scanRoot === '' || cleanCmd === '') return false
    const cleanLabel = String(label ?? '').trim() || cleanCmd
    const targetCwd = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : this.state.root
    const existing = Array.isArray(this.state.settings?.workspaceState?.[scanRoot]?.customRuns)
      ? this.state.settings.workspaceState[scanRoot].customRuns
      : []
    const id = `custom:${targetCwd}:${cleanCmd}`
    const nextRuns = [
      { id, label: cleanLabel, command: cleanCmd, cwd: targetCwd },
      ...existing.filter(item => item?.id !== id),
    ].slice(0, 24)
    try {
      const res = await hostCall('settings.update', {
        patch: { workspaceState: { [scanRoot]: { customRuns: nextRuns } } },
      })
      if (res?.value) this.set({ settings: res.value })
      await this.discoverRunConfigs()
      this.selectRunConfig(id, true)
      this.toast('success', this.t('run.pinned'), cleanLabel)
      return true
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
      return false
    }
  }

  setCommitSubTab(subTab) {
    const valid = subTab === 'shelf' ? 'shelf' : 'commit'
    this.patch('commit', { subTab: valid })
    if (valid === 'shelf') void this.loadShelves()
  }

  async loadShelves() {
    if (this.state.status?.isRepo !== true || this.gitRoot === '') {
      if ((this.state.commit?.shelves ?? []).length > 0) this.patch('commit', { shelves: [] })
      return []
    }
    try {
      const res = await hostCall('shelf.list', { root: this.gitRoot })
      const shelves = Array.isArray(res?.shelves) ? res.shelves : []
      this.patch('commit', { shelves })
      return shelves
    } catch {
      return []
    }
  }

  async shelveChanges(options = {}) {
    const explicitPaths = Array.isArray(options.paths) && options.paths.length > 0
      ? options.paths
      : null
    const checked = [...this.checkedCommitPaths]
    const fallback = this.state.commit?.selectedPath ? [this.state.commit.selectedPath] : []
    const paths = explicitPaths ?? (checked.length > 0 ? checked : fallback)
    if (paths.length === 0) return false
    try {
      await hostCall('shelf.create', {
        root: this.gitRoot,
        name: typeof options.name === 'string' ? options.name : '',
        paths,
        removeChanges: options.removeChanges !== false,
      })
      await this.refreshStatus({ initial: false, force: true })
      for (const tab of this.state.tabs) {
        if (tab.kind === 'file' && tab.dirty !== true) {
          void this.ensureTabContent(tab.id, { force: true })
        }
      }
      await this.loadShelves()
      this.patch('commit', { subTab: 'shelf' })
      this.toast('success', this.t('shelf.shelvedToast'))
      return true
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
      return false
    }
  }

  async previewShelfFile(shelfId, filePath) {
    if (!shelfId || !filePath) return
    let shelf = this.shelfDetailCache.get(shelfId)
    if (!shelf) {
      try {
        const res = await hostCall('shelf.detail', { root: this.gitRoot, id: shelfId })
        shelf = res?.shelf
        if (shelf) this.shelfDetailCache.set(shelfId, shelf)
      } catch (error) {
        this.toast('error', this.t('common.error'), errorMessage(error))
        return
      }
    }
    const file = (shelf?.files ?? []).find(f => f.path === filePath)
    if (!file) return
    const tabId = `diff:shelf:${shelfId}:${filePath}`
    const tab = {
      id: tabId,
      kind: 'diff',
      readOnly: true,
      path: filePath,
      rel: filePath,
      name: `[Shelf] ${baseName(filePath)}`,
      preview: true,
      pinned: false,
      loading: false,
      error: null,
      scrollTop: 0,
      mode: this.state.commit.mode,
      payload: { untracked: false, diff: file.patch || '' },
    }
    const others = this.state.tabs.filter(item => item.id !== tabId)
    this.set({ tabs: [...others, tab], activeId: tabId })
  }

  async unshelveChanges(shelfId, options = {}) {
    if (!shelfId) return false
    try {
      const res = await hostCall('shelf.unshelve', {
        root: this.gitRoot,
        id: shelfId,
        paths: Array.isArray(options.paths) ? options.paths : [],
        removeAfterApply: options.removeAfterApply === true,
      })
      if (options.removeAfterApply === true) this.shelfDetailCache.delete(shelfId)
      await this.refreshStatus({ initial: false, force: true })
      for (const tab of this.state.tabs) {
        if (tab.kind === 'file' && tab.dirty !== true) {
          void this.ensureTabContent(tab.id, { force: true })
        }
      }
      await this.loadShelves()
      const conflicts = Array.isArray(res?.conflicts) ? res.conflicts : []
      const applied = Array.isArray(res?.applied) ? res.applied : []
      if (conflicts.length > 0) {
        this.toast('error', formatTemplate(this.t('shelf.conflictToast'), { count: conflicts.length }))
      } else {
        this.toast('success', formatTemplate(this.t('shelf.unshelvedToast'), { count: applied.length }))
      }
      return true
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
      return false
    }
  }

  async deleteShelfEntry(shelfId) {
    if (!shelfId) return
    try {
      await hostCall('shelf.delete', { root: this.gitRoot, id: shelfId })
      this.shelfDetailCache.delete(shelfId)
      await this.loadShelves()
      this.toast('info', this.t('shelf.deletedToast'))
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  async openScratchPicker() {
    this.set({ scratchPopup: { open: true, loading: true, items: this.state.scratchPopup?.items ?? [] } })
    await this.loadScratches()
  }

  closeScratchPicker() {
    if (this.state.scratchPopup?.open !== true) return
    this.patch('scratchPopup', { open: false })
  }

  async loadScratches() {
    try {
      const res = await hostCall('scratch.list', {})
      const items = Array.isArray(res?.scratches) ? res.scratches : []
      this.patch('scratchPopup', { loading: false, items })
      return items
    } catch {
      this.patch('scratchPopup', { loading: false })
      return []
    }
  }

  async createScratchFile(lang = 'ts', content = '') {
    try {
      const res = await hostCall('scratch.create', { lang, content })
      const scratch = res?.scratch
      if (!scratch?.path) return null
      this.closeScratchPicker()
      this.openFile(scratch.path, { rel: `[Scratch] ${scratch.name}`, preview: false })
      this.toast('success', this.t('scratch.created'), scratch.name)
      return scratch
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
      return null
    }
  }

  async deleteScratchFile(scratch) {
    if (!scratch?.name) return
    try {
      await hostCall('scratch.delete', { name: scratch.name })
      if (scratch.path) {
        const openTab = this.state.tabs.find(t => t.kind === 'file' && t.path === scratch.path)
        if (openTab) this.closeTab(openTab.id, { force: true })
      }
      await this.loadScratches()
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  closeQuickOpen() {
    this.set({ quickOpen: false })
  }

  setQuickOpenQuery(query) {
    this.set({ quickOpenQuery: query, quickOpenIndex: 0 })
    const tab = this.state.quickOpenTab
    if ((tab === 'all' || tab === 'symbols') && !String(query ?? '').trimStart().startsWith('>')) {
      void this.loadWorkspaceSymbols(query)
    }
  }

  moveQuickOpen(delta) {
    this.set({ quickOpenIndex: Math.max(0, this.state.quickOpenIndex + delta) })
  }

  /** Open the file selected in the Quick Open overlay. */
  openQuickOpenSelection(rel) {
    const value = typeof rel === 'string' && rel !== '' ? rel : this.state.fileIndex[this.state.quickOpenIndex]
    if (value === undefined) return
    const colonMatch = /^(.+?):(\d+)(?::(\d+))?$/.exec(value)
    const cleanRel = colonMatch !== null ? colonMatch[1] : value
    const line = colonMatch !== null ? Number.parseInt(colonMatch[2], 10) : undefined
    const column = colonMatch !== null && colonMatch[3] !== undefined ? Number.parseInt(colonMatch[3], 10) : undefined
    this.closeQuickOpen()
    this.openFile(this.#absoluteOf(cleanRel), { rel: cleanRel, preview: false, line, column })
  }

  /**
   * The file the Find in Files popup shows in its preview.
   *
   * The upper half of the popup lists the files that matched, and the selection
   * walks that list; the hits of the selected file are the preview below.
   * @returns {object|null} the file, or `null` when there is none
   */
  selectedSearchFile() {
    const files = (this.state.search?.results ?? []).filter(file => (file?.matches ?? []).length > 0)
    if (files.length === 0) return null
    const index = Math.min(Math.max(this.state.searchPopup?.index ?? 0, 0), files.length - 1)
    return files[index] ?? null
  }

  /**
   * Open one Find in Files hit at its line.
   *
   * Opening a hit ends the popup: the popup is a one-shot tool, and the file
   * the user picked is what has to be in front afterwards (PRD-v5 FIND-02).
   */
  openSearchResult(rel, line, column) {
    if (typeof rel !== 'string' || rel === '') return
    this.closeSearchPopup()
    const absolute = this.#absoluteOf(rel)
    this.openFile(absolute, {
      rel,
      preview: false,
      line: Number.isInteger(line) ? line : 1,
      // The host sends the column of the hit, so the cursor lands on the
      // word and not at the start of the line.
      column: Number.isInteger(column) ? column : undefined,
    })
  }

  /**
   * Open Find in Files as a popup over the workbench.
   *
   * The results used to be a tab of the editor area, which took the file the
   * user was working on off the screen (PRD-v5 supplement FIND-01): the popup
   * floats above the editor and leaves the tab strip alone.
   *
   * The query and the flags are reset on every open: a project-wide search
   * must not inherit the flags of an earlier run, and the seed (the selection
   * of the moment, or nothing) is what the popup starts from.
   *
   * @param {string} [query] the query to run right away
   */
  openSearchPopup(query = '') {
    const popup = this.state.searchPopup ?? { open: false, index: 0, generation: 0 }
    this.set({ searchPopup: { ...popup, open: true, index: 0, generation: (popup.generation ?? 0) + 1 } })
    this.patch('search', {
      textMatch: false,
      query: typeof query === 'string' ? query : '',
      caseSensitive: false,
      wholeWord: false,
      regexp: false,
      include: '',
      exclude: '',
      replaceMode: false,
      replacing: false,
    })
  }

  /** Open Find & Replace in Files directly in Replace mode (`Ctrl+Shift+H`). */
  openReplacePopup(query = '') {
    this.openSearchPopup(query)
    this.patch('search', { replaceMode: true })
  }

  /** Toggle Replace row inside the Find in Files popup. */
  setSearchReplaceMode(replaceMode) {
    this.patch('search', { replaceMode: replaceMode === true })
  }

  /**
   * Execute project-wide (or single-file) Replace in Files through `fs.replace`
   * and refresh open clean buffers + git status.
   */
  async replaceInProject(options = {}) {
    const query = typeof options.query === 'string' ? options.query : this.state.search.query
    if (query === '') return null
    const replacement = typeof options.replacement === 'string' ? options.replacement : ''
    const parseMasks = (raw) => (typeof raw === 'string'
      ? raw.split(',').map(s => s.trim()).filter(Boolean)
      : (Array.isArray(raw) ? raw : []))
    const include = parseMasks(options.include ?? this.state.search.include)
    const exclude = parseMasks(options.exclude ?? this.state.search.exclude)
    const paths = Array.isArray(options.paths) ? options.paths : undefined
    this.patch('search', { replacing: true, error: null })
    try {
      const result = await call('fs.replace', {
        root: this.state.root,
        query,
        replacement,
        caseSensitive: options.caseSensitive ?? this.state.search.caseSensitive,
        wholeWord: options.wholeWord ?? this.state.search.wholeWord,
        regexp: options.regexp ?? this.state.search.regexp,
        include,
        exclude,
        paths,
        dryRun: options.dryRun === true,
      })
      this.patch('search', { replacing: false })
      if (options.dryRun !== true && (result?.filesChanged ?? 0) > 0) {
        this.toast(
          'success',
          formatTemplate(this.t('search.replaceDone'), {
            count: result.replacements ?? 0,
            files: result.filesChanged ?? 0,
          }),
        )
        const updatedSet = new Set((result.updatedFiles ?? []).map(item => this.#absoluteOf(item.path)))
        for (const tab of this.state.tabs) {
          if (tab.kind === 'file' && tab.dirty !== true && updatedSet.has(tab.path)) {
            void this.ensureTabContent(tab.id, { force: true })
          }
        }
        await this.refreshStatus({ initial: false, force: true })
        await this.runSearch(query, {
          caseSensitive: options.caseSensitive ?? this.state.search.caseSensitive,
          wholeWord: options.wholeWord ?? this.state.search.wholeWord,
          regexp: options.regexp ?? this.state.search.regexp,
          include: options.include ?? this.state.search.include,
          exclude: options.exclude ?? this.state.search.exclude,
        })
      }
      return result
    } catch (error) {
      const msg = errorMessage(error)
      this.patch('search', { replacing: false, error: msg })
      this.toast('error', this.t('common.error'), msg)
      return null
    }
  }

  /** Close the Find in Files popup. */
  closeSearchPopup() {
    if (this.state.searchPopup?.open !== true) return
    this.set({ searchPopup: { ...this.state.searchPopup, open: false, index: 0 } })
  }

  /**
   * Move the selection inside the Find in Files popup.
   *
   * The upper half lists the files that matched, so the selection walks the
   * files - the hits of a file are its preview, not more rows.
   * @param {number} delta how far to move
   */
  moveSearchSelection(delta) {
    const files = (this.state.search?.results ?? []).filter(file => (file?.matches ?? []).length > 0)
    if (files.length === 0) return
    const current = this.state.searchPopup?.index ?? 0
    const step = Number.isFinite(delta) ? Math.trunc(delta) : 1
    // The modulo is done twice: the first one folds the step into the list
    // length, the second one keeps the result positive.
    const index = (((current + step) % files.length) + files.length) % files.length
    this.set({ searchPopup: { ...this.state.searchPopup, open: true, index } })
  }

  async runSearch(query, options = {}) {
    const value = typeof query === 'string' ? query : this.state.search.query
    const includeRaw = typeof options.include === 'string' ? options.include : (this.state.search.include ?? '')
    const excludeRaw = typeof options.exclude === 'string' ? options.exclude : (this.state.search.exclude ?? '')
    const splitGlobs = text => String(text ?? '').split(',').map(item => item.trim()).filter(Boolean)
    const flags = {
      caseSensitive: options.caseSensitive ?? this.state.search.caseSensitive,
      wholeWord: options.wholeWord ?? this.state.search.wholeWord,
      regexp: options.regexp ?? this.state.search.regexp,
    }
    const token = ++this.searchToken
    if (this.searchAbort !== null) {
      this.searchAbort.abort()
      this.searchAbort = null
    }
    const controller = new AbortController()
    this.searchAbort = controller
    this.patch('search', {
      query: value,
      ...flags,
      include: includeRaw,
      exclude: excludeRaw,
      loading: value !== '',
      error: null,
      results: value === '' ? [] : this.state.search.results,
      token,
    })
    if (value === '') {
      this.searchAbort = null
      return
    }
    try {
      const result = await call('fs.search', {
        root: this.state.root,
        query: value,
        ...flags,
        include: splitGlobs(includeRaw),
        exclude: splitGlobs(excludeRaw),
      }, controller.signal)
      if (token !== this.searchToken) return
      this.patch('search', {
        loading: false,
        results: result.files ?? [],
        tookMs: result.tookMs ?? 0,
        truncated: result.truncated === true,
        error: null,
      })
    } catch (error) {
      if (token !== this.searchToken) return
      // An aborted scan is not a failure: the scan that replaced it answers.
      if (controller.signal.aborted) return
      this.patch('search', {
        loading: false, results: [], tookMs: 0, truncated: false,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (this.searchAbort === controller) this.searchAbort = null
    }
  }

  // ── selection (JetBrains: select first, act second) ──────────────────
  /** Replace the selection; `anchor` is the pivot for Shift range selection. */
  setSelection(paths, anchor) {
    const list = (Array.isArray(paths) ? paths : []).filter(path => typeof path === 'string' && path !== '')
    const focus = typeof anchor === 'string' && anchor !== '' ? anchor : (list[list.length - 1] ?? '')
    this.set({ selectedPaths: new Set(list), selectedPath: focus, anchorPath: focus })
  }

  /** Ctrl+click toggle. */
  toggleSelection(path) {
    const next = new Set(this.state.selectedPaths)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    const focus = next.has(path) ? path : ([...next][next.size - 1] ?? '')
    this.set({ selectedPaths: next, selectedPath: focus, anchorPath: path })
  }

  /** Shift+click range over the currently visible row order. */
  selectRange(path, orderedPaths) {
    const anchor = this.state.anchorPath === '' ? path : this.state.anchorPath
    const from = orderedPaths.indexOf(anchor)
    const to = orderedPaths.indexOf(path)
    if (from < 0 || to < 0) { this.setSelection([path], path); return }
    const [start, end] = from <= to ? [from, to] : [to, from]
    this.set({ selectedPaths: new Set(orderedPaths.slice(start, end + 1)), selectedPath: path, anchorPath: anchor })
  }

  clearSelection() {
    this.set({ selectedPaths: new Set(), selectedPath: '', anchorPath: '' })
  }

  /** Absolute path for one project-relative path. */
  #absoluteOf(rel) {
    return joinPath(this.state.root, rel)
  }

  /** Project-relative path for one absolute path. */
  relOf(path) {
    const root = String(this.state.root ?? '').replace(/[\\/]+$/, '')
    const wide = String(path ?? '').replace(/\\/g, '/')
    const base = root.replace(/\\/g, '/')
    if (base === '' || wide === base) return ''
    return wide.startsWith(`${base}/`) ? wide.slice(base.length + 1) : wide
  }

  /**
   * The URL of the raw bytes of one file of the project.
   *
   * The path travels RELATIVE to the root: the host resolves the root
   * itself, and a root that the host canonicalised (a symbolic link, a
   * different case on Windows) would refuse an absolute path.
   *
   * The bytes themselves never reach the store: they live in the renderer
   * while the document is open, and they are gone when the tab closes
   * (PRD-v8 PDF-05).
   *
   * @param {string} path the absolute path of the file
   * @returns {string} the absolute URL, '' when there is no project
   */
  rawUrl(path) {
    const root = this.state.root
    if (typeof root !== 'string' || root === '') return ''
    const rel = this.relOf(path)
    if (rel === '') return ''
    return hostRawUrl(root, rel).href
  }

  // ── file operations (JetBrains tree) ──────────────────────────────────
  setFileClipboard(paths, cut) {
    const list = (Array.isArray(paths) ? paths : []).filter(path => typeof path === 'string' && path !== '')
    this.set({ clipboard: list.length === 0 ? null : { paths: list, cut: cut === true } })
    if (list.length > 0) this.toast('success', this.t(cut === true ? 'project.cut' : 'project.copy'), `${list.length}`)
  }

  /**
   * Paste the clipboard into a folder.
   *
   * The destination is decided by the panel (see `tree-clipboard.js`): the
   * folder the user selected, the folder the menu was opened on, the project
   * root. This method only carries it out - and it refuses the two pastes
   * that cannot work: a folder into itself, and a folder into one of its
   * own subfolders. The user learns it at once, before anything is written.
   *
   * The copy of a big folder runs in the host and may be long, so the store
   * says that it is busy (`pasteBusy`) and can stop the copy
   * (`cancelPaste`): the tree has to stay alive, and the user has to be able
   * to say "no".
   *
   * @param {string} target the absolute path of the folder
   * @param {{ signal?: AbortSignal, entries?: Array<{ path: string, isDir?: boolean }> }} [options]
   * @returns {Promise<boolean>} true when the entries were pasted
   */
  async pasteEntries(target, options = {}) {
    const clipboard = this.state.clipboard
    if (clipboard === null || clipboard === undefined) return false
    const list = Array.isArray(clipboard.paths) ? clipboard.paths : []
    if (list.length === 0) return false
    // The panel knows which entries are folders; the store falls back to the
    // paths alone - and it knows the tree too, so a folder is a folder there
    // as well.
    const entries = Array.isArray(options.entries) && options.entries.length > 0
      ? options.entries
      : list.map(path => ({ path, isDir: this.state.dirs.has(path) }))
    const refusal = pasteRefusal(entries, target)
    if (refusal !== null) {
      this.toast('error', this.t('project.pasteRefused'), this.t(
        refusal === 'inside' ? 'project.pasteIntoSubfolder' : 'project.pasteIntoItself'))
      return false
    }
    const moved = clipboard.cut === true
    // The controller of this paste: the cancel button aborts it, and the
    // host stops the copy it is running.
    const controller = new AbortController()
    if (options.signal !== undefined && options.signal !== null) {
      if (options.signal.aborted === true) controller.abort()
      else options.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    this.pasteController = controller
    this.set({ pasteBusy: true })
    try {
      const done = await this.moveEntries(list, target, !moved, { signal: controller.signal })
      if (moved && done === true) this.set({ clipboard: null })
      return done
    } finally {
      this.pasteController = null
      this.set({ pasteBusy: false })
    }
  }

  /** Stop the paste that is running. */
  cancelPaste() {
    this.pasteController?.abort()
  }

  /**
   * Create one file or directory in the project tree.
   *
   * The default is the direct parent plus one name segment, exactly as it was.
   * A creation target may carry a project-root-relative path instead:
   *
   * - `relPath` — the path of the new entry, relative to the project root and
   *   **including its own name** (`a/b/c.md`). The parent then becomes the
   *   project root and the name the relative path, so the host can create the
   *   missing intermediate directories (R5).
   * - `relDir` — the directory of the new entry, relative to the project root;
   *   the name of the entry is appended from `name` (`a/b` + `c.md` →
   *   `a/b/c.md`). It is the shape of a dialog that keeps the name in its own
   *   field.
   *
   * `relPath` wins when both are given. A path that leaves the project root is
   * refused before anything is written, and the user gets a readable reason.
   *
   * @param {string} parent the direct parent directory (absolute)
   * @param {{
   *   name?: string,
   *   relPath?: string,
   *   relDir?: string,
   *   isDir?: boolean,
   *   content?: string,
   * }} [options]
   * @returns {Promise<boolean>} true when the entry was created
   */
  async createEntry(parent, options = {}) {
    const name = String(options.name ?? '').trim()
    const relPath = String(options.relPath ?? '').trim()
    const relDir = String(options.relDir ?? '').trim()
    // The default target: the direct parent plus one name segment.
    let target = parent
    let entryName = name
    let nested = false
    if (relPath !== '' || relDir !== '') {
      const segments = relPath !== ''
        ? relativeSegments(relPath)
        : relativeSegments(relDir)
      if (segments === null) {
        this.toast('error', this.t('project.pathInvalid'), relPath !== '' ? relPath : relDir)
        return false
      }
      if (relPath === '' && name !== '') segments.push(name)
      // A relative directory needs the name of the entry: without one there
      // is nothing to create.
      if (relPath === '' && name === '') {
        this.toast('error', this.t('project.pathInvalid'), relDir)
        return false
      }
      if (segments.length === 0) return false
      // The path is relative to the project root: the root becomes the parent
      // and the whole relative path the name, so the host can create the
      // missing folders on the way.
      target = this.state.root
      entryName = segments.join('/')
      nested = true
      // Belt and braces: the joined path has to stay inside the project root.
      if (!isPathWithin(this.state.root, this.#absoluteOf(entryName))) {
        this.toast('error', this.t('project.pathInvalid'), relPath !== '' ? relPath : relDir)
        return false
      }
    }
    if (entryName === '') return false
    try {
      const result = await call('fs.create', {
        root: this.state.root,
        parent: target,
        name: entryName,
        isDir: options.isDir === true,
        content: typeof options.content === 'string' ? options.content : '',
      })
      await this.loadDir(target, { force: true })
      this.set({ fileIndexRoot: '' })
      await this.refreshStatus()
      const absolute = this.#absoluteOf(result.path)
      this.setSelection([absolute], absolute)
      if (nested) {
        // The new entry sits deeper than the folder that was listed: the folder
        // that holds it is listed again, and the tree walks down to it, so the
        // user sees what was created (R5).
        const container = parentPath(absolute)
        await this.loadDir(container, { force: true })
        this.setSelectedPath(absolute)
      }
      if (result.isDir !== true) this.openFile(absolute, { rel: result.path, preview: false })
      this.persist()
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
      return false
    }
    return true
  }

  /**
   * Upload external files dropped from the operating system onto a Project
   * folder (`fs.create` with `encoding: 'base64'`).
   */
  async uploadDroppedFiles(targetDir, fileList) {
    const files = Array.from(fileList ?? []).filter(item => item !== null && typeof item?.arrayBuffer === 'function' && typeof item?.name === 'string' && item.name.trim() !== '')
    if (files.length === 0 || this.state.root === '') return 0
    const parent = typeof targetDir === 'string' && targetDir !== '' ? targetDir : this.state.root
    let uploaded = 0
    let lastPath = ''
    for (const file of files) {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        const step = 0x8000
        for (let i = 0; i < bytes.length; i += step) {
          binary += String.fromCharCode(...bytes.subarray(i, i + step))
        }
        const base64 = typeof btoa === 'function'
          ? btoa(binary)
          : Buffer.from(bytes).toString('base64')
        const result = await call('fs.create', {
          root: this.state.root,
          parent,
          name: file.name.trim(),
          isDir: false,
          content: base64,
          encoding: 'base64',
        })
        uploaded += 1
        lastPath = result.path
      } catch (error) {
        this.toast('error', this.t('common.error'), `${file.name}: ${errorMessage(error)}`)
      }
    }
    if (uploaded > 0) {
      await this.loadDir(parent, { force: true })
      this.set({ fileIndexRoot: '' })
      await this.refreshStatus()
      if (lastPath !== '') {
        const absolute = this.#absoluteOf(lastPath)
        this.setSelection([absolute], absolute)
      }
      this.toast('success', formatTemplate(this.t('project.uploaded'), { count: uploaded }))
    }
    return uploaded
  }

  async renameEntry(path, name) {
    const next = String(name ?? '').trim()
    if (next === '' || next === baseName(path)) return
    try {
      const result = await call('fs.rename', { root: this.state.root, path, name: next })
      this.#applyPathMapping([[path, this.#absoluteOf(result.target)]])
      this.set({ fileIndexRoot: '' })
      await this.loadDir(parentPath(path), { force: true })
      await this.refreshStatus()
      this.persist()
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  async duplicateEntries(paths) {
    const list = Array.isArray(paths) ? paths : []
    if (list.length === 0) return
    let last
    for (const path of list) {
      try {
        last = await call('fs.duplicate', { root: this.state.root, path })
        await this.loadDir(parentPath(path), { force: true })
      } catch (error) {
        this.toast('error', this.t('common.error'), errorMessage(error))
      }
    }
    if (last !== undefined) {
      const absolute = this.#absoluteOf(last.target)
      this.set({ fileIndexRoot: '' })
      this.setSelectedPath(absolute)
    }
    await this.refreshStatus()
    this.persist()
  }

  /**
   * Move or copy entries into a directory. Name conflicts auto-rename
   * (`name-copy`), matching JetBrains' duplicate behaviour.
   *
   * The copy of a big folder runs in the host and may be long: the panel
   * shows what is going on and can stop it, and the answer reports what
   * the copy did NOT do (a budget that ran out, an entry that could not be
   * read) - a truncated copy is reported, never presented as a whole one.
   *
   * @param {string[]} paths the absolute paths of the entries
   * @param {string} target the absolute path of the target folder
   * @param {boolean} [copy] true to copy instead of move
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<boolean>} true when at least one entry was moved
   */
  async moveEntries(paths, target, copy = false, options = {}) {
    const list = Array.isArray(paths) ? paths.filter(path => typeof path === 'string') : []
    if (list.length === 0 || typeof target !== 'string' || target === '') return false
    try {
      const result = await call('fs.move', {
        root: this.state.root, paths: list, target, copy, conflict: 'rename',
      }, options.signal)
      const done = result.results.filter(item => item.ok === true)
      const failed = result.results.filter(item => item.ok !== true && item.skipped !== true)
      if (done.length > 0) {
        const mapping = done.map(item => [this.#absoluteOf(item.path), this.#absoluteOf(item.target)])
        this.#applyPathMapping(mapping)
        const dirs = new Set([...list.map(parentPath), target, ...done.map(item => parentPath(this.#absoluteOf(item.target)))])
        for (const dir of dirs) {
          try { await this.loadDir(dir, { force: true }) } catch { /* the folder may be gone */ }
        }
        const first = this.#absoluteOf(done[0].target)
        // The pasted entry is selected AND its folder is opened: the user
        // has to SEE where it landed.
        this.setSelectedPath(first)
        // The index of the project does not know the new entries yet, so the
        // tree search would not find them. It is invalidated here and
        // rebuilt by the next search - never eagerly, because a big project
        // would pay for a full scan nobody asked for.
        this.set({ fileIndexRoot: '' })
        await this.refreshStatus()
      }
      // The entries the copy could not take: they are reported, not hidden.
      const broken = done.flatMap(item => (Array.isArray(item.failures) ? item.failures : []))
      if (broken.length > 0) {
        const count = formatTemplate(this.t('project.pasteMissing'), { count: broken.length })
        this.toast('error', this.t('project.pastePartial'), [
          count,
          ...broken.slice(0, 5).map(item => `${item.path}: ${item.message ?? ''}`),
        ].join('\n'))
      } else if (result.truncated === true) {
        this.toast('error', this.t('project.pastePartial'), this.t('project.pasteBudget'))
      }
      if (failed.length > 0) {
        this.toast('error', this.t('common.error'), failed.map(item => `${item.path}: ${item.message ?? item.code}`).join('\n'))
      } else if (broken.length === 0 && result.truncated !== true) {
        this.toast('success', this.t('common.success'), `${done.length}`)
      }
      this.persist()
      return done.length > 0
    } catch (error) {
      // A cancelled paste is not an error: the user asked for it.
      if (isAborted(error)) return false
      this.toast('error', this.t('common.error'), errorMessage(error))
      return false
    }
  }

  /** Confirmation then deletion (recycle bin when enabled). */
  requestDelete(paths) {
    const list = [...new Set((Array.isArray(paths) ? paths : []).filter(path => typeof path === 'string' && path !== ''))]
    if (list.length === 0) return
    const dirty = this.state.tabs.filter(tab => tab.kind === 'file' && tab.dirty === true
      && list.some(path => tab.path === path || tab.path.startsWith(`${path}\\`) || tab.path.startsWith(`${path}/`)))
    const names = list.map(path => baseName(path)).slice(0, 8).join(', ')
    const extra = dirty.length > 0 ? `\n${this.t('project.deleteDirty')}` : ''
    const target = this.state.settings?.delete?.useRecycleBin !== false
      ? this.t('project.deleteToTrash')
      : this.t('project.deletePermanent')
    this.askConfirm(
      this.t('project.deleteTitle'),
      `${list.length === 1 ? this.t('project.deleteOne') : `${list.length} ${this.t('project.deleteMany')}`}\n${names}${extra}\n${target}`,
      this.t('project.delete'),
      () => { void this.deleteEntries(list) },
    )
  }

  async deleteEntries(paths, options = {}) {
    const list = Array.isArray(paths) ? paths : []
    if (list.length === 0) return
    const trash = options.trash ?? this.state.settings?.delete?.useRecycleBin !== false
    try {
      const result = await call('fs.delete', {
        root: this.state.root,
        paths: list,
        trash,
        allowPermanent: trash !== true,
      })
      const done = result.results.filter(item => item.ok === true)
      const failed = result.results.filter(item => item.ok !== true)
      if (done.length > 0) {
        const removed = done.map(item => this.#absoluteOf(item.path))
        this.#closeTabsUnder(removed)
        this.set({ fileIndexRoot: '' })
        const dirs = new Set(list.map(parentPath))
        for (const dir of dirs) {
          try { await this.loadDir(dir, { force: true }) } catch { /* gone */ }
        }
        this.clearSelection()
        await this.refreshStatus()
        this.persist()
      }
      const trashFailed = failed.filter(item => item.code === 'trash-failed')
      if (trashFailed.length > 0) {
        // Never fall through to a silent permanent delete: ask explicitly.
        this.askChoice(
          this.t('project.trashFailedTitle'),
          this.t('project.trashFailedBody'),
          [
            { key: 'cancel', label: this.t('common.cancel'), action: () => {} },
            {
              key: 'permanent', label: this.t('project.deletePermanently'), danger: true,
              action: () => { void this.deleteEntries(trashFailed.map(item => this.#absoluteOf(item.path)), { trash: false }) },
            },
          ],
        )
      }
      const otherFailed = failed.filter(item => item.code !== 'trash-failed')
      if (otherFailed.length > 0) this.toast('error', this.t('common.error'), otherFailed.map(item => item.message ?? item.code).join('\n'))
      else if (trashFailed.length === 0 && done.length > 0) this.toast('success', this.t('common.success'), `${done.length}`)
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  /** Synchronize: re-read the tree and the git snapshot, keep expansion. */
  async sync() {
    await this.reloadTree()
    await this.refreshStatus({ initial: true })
    this.toast('success', this.t('project.synchronized'), '')
  }

  /** Expand every folder (bounded so a huge repo cannot lock the UI). */
  async expandAll(limit = 400) {
    const expanded = new Set(this.state.expanded)
    const queue = [this.state.root]
    let visited = 0
    while (queue.length > 0 && visited < limit) {
      const dir = queue.shift()
      visited += 1
      expanded.add(dir)
      if (this.state.dirs.get(dir)?.entries === undefined) await this.loadDir(dir)
      const entries = this.state.dirs.get(dir)?.entries ?? []
      for (const entry of entries) if (entry.isDir) queue.push(entry.path)
    }
    this.set({ expanded })
    this.persist()
  }

  /** Re-key open file tabs (and the active id) after a rename/move. */
  #applyPathMapping(pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) return
    const mapPath = (path) => {
      for (const [from, to] of pairs) {
        if (path === from) return to
        if (path.startsWith(`${from}\\`) || path.startsWith(`${from}/`)) return to + path.slice(from.length)
      }
      return path
    }
    const wasActive = this.state.activeId
    let nextActive = wasActive
    const tabs = this.state.tabs.map((tab) => {
      if (tab.kind !== 'file' || typeof tab.path !== 'string') return tab
      const next = mapPath(tab.path)
      if (next === tab.path) return tab
      if (wasActive === tab.id) nextActive = `file:${next}`
      return { ...tab, id: `file:${next}`, path: next, name: baseName(next), rel: this.relOf(next) }
    })
    const selectedPath = mapPath(this.state.selectedPath)
    this.set({
      tabs,
      activeId: nextActive,
      selectedPath,
      selectedPaths: new Set(selectedPath === '' ? [] : [selectedPath]),
      anchorPath: selectedPath,
    })
  }

  /**Close file tabs whose path is gone. */
  #closeTabsUnder(roots) {
    for (const tab of this.state.tabs) {
      if (tab.kind === 'file' && roots.some(root => tab.path === root || tab.path.startsWith(`${root}\\`) || tab.path.startsWith(`${root}/`))) {
        this.dropEditorSession(tab.id)
      }
    }
    const tabs = this.state.tabs.filter(tab => tab.kind !== 'file'
      || !roots.some(root => tab.path === root || tab.path.startsWith(`${root}\\`) || tab.path.startsWith(`${root}/`)))
    const activeId = tabs.some(tab => tab.id === this.state.activeId) ? this.state.activeId : (tabs[tabs.length - 1]?.id ?? null)
    this.set({ tabs, activeId })
    // A deleted file has no document left to annotate.
    if (this.state.blame.path !== '' && !tabs.some(tab => tab.path === this.state.blame.path)) this.closeBlame()
  }

  /** Reveal one path in the native file manager. */
  async reveal(path) {
    try {
      await call('fs.reveal', { root: this.state.root, path })
    } catch (error) {
      this.toast('error', this.t('common.error'), error instanceof Error ? error.message : String(error))
    }
  }

  /** Open the saved file in the selected external IDE and current project. */
  async openInIde(ide, path) {
    try {
      const result = await call('fs.openInIde', { ide, root: this.state.root, path })
      this.toast('success', this.t('project.ideRequested'))
      return result
    } catch (error) {
      this.toast('error', this.t('project.ideFailed'), error instanceof Error ? error.message : String(error))
      return undefined
    }
  }

  openInIdea(path) {
    return this.openInIde('idea', path)
  }

  /**
   * Read a cached CodeMirror session snapshot for `key` if it matches the
   * current `resetToken`, `readOnly` mode, and `path`.
   */
  getEditorSession(key, meta = {}) {
    return this.sessionPool.get(key, meta)
  }

  /** Save a CodeMirror session snapshot into the bounded LRU pool (max 20 tabs). */
  saveEditorSession(key, snapshot) {
    this.sessionPool.save(key, snapshot)
  }

  /** Drop cached editor/PDF session snapshots for one closed tab id. */
  dropEditorSession(tabId) {
    if (typeof tabId !== 'string' || tabId === '') return
    this.sessionPool.dropTab(tabId)
    this.tabLoadTokens.delete(tabId)
  }

  getPdfPage(tabId) {
    return this.sessionPool.getPdfPage(tabId)
  }

  savePdfPage(tabId, page) {
    this.sessionPool.savePdfPage(tabId, page)
  }

  #shouldAutoSelectOpened() {
    return this.state.settings?.project?.alwaysSelectOpened !== false
  }
  get activeTab() {
    return this.state.tabs.find(tab => tab.id === this.state.activeId) ?? null
  }

  /**
   * The document that is on the screen, in the shape of the contract.
   *
   * The consumer of the `editorBridge` slot follows the edits of the open
   * file, so it needs the content (the unsaved draft included), the language
   * and the URI of the document. A tab that is not a file - a diff, a commit,
   * the Find in Files view - has no document.
   *
   * @returns {{uri: string, absolutePath: string, languageId: string, content: string, dirty: boolean}|null}
   */
  activeDocument() {
    const tab = this.activeTab
    if (tab === null || tab.kind !== 'file') return null
    const saved = typeof tab.payload?.content === 'string' ? tab.payload.content : ''
    return {
      uri: fileUrlForPath(tab.path),
      absolutePath: tab.path,
      languageId: languageIdForPath(tab.path),
      content: tab.dirty === true ? (typeof tab.draft === 'string' ? tab.draft : saved) : saved,
      dirty: tab.dirty === true,
    }
  }

  /**
   * Whether one tab holds unsaved changes.
   *
   * An action that hands the file to another program needs it: the file on
   * disk is not the file on screen (R11).
   *
   * @param {string} id the tab id
   * @returns {boolean} true when the tab has edits that are not on disk
   */
  isTabDirty(id) {
    if (typeof id !== 'string' || id === '') return false
    const tab = this.state.tabs.find(item => item.id === id)
    return tab !== undefined && tab.dirty === true
  }

  /**
   * Whether the file at `path` is open in a tab with unsaved changes.
   * @param {string} path the absolute path of the file
   * @returns {boolean} true when a tab of that file has unsaved edits
   */
  isPathDirty(path) {
    if (typeof path !== 'string' || path === '') return false
    return this.state.tabs.some(tab => tab.kind === 'file' && tab.path === path && tab.dirty === true)
  }

  /** Effective editor open mode: explicit setting, else the legacy flag. */
  editorOpenMode() {
    const editor = this.state.settings?.editor
    if (editor?.openMode === 'editable' || editor?.openMode === 'readonly' || editor?.openMode === 'auto') {
      return editor.openMode
    }
    return editor?.defaultReadOnly === false ? 'editable' : 'auto'
  }

  editableMaxBytes() {
    const value = Number(this.state.settings?.editor?.editableMaxBytes)
    return Number.isFinite(value) && value > 0 ? value : 1 << 20
  }

  /**
   * Whether a file opens editable under the current mode.
   *
   * Markdown with the rendered preview enabled opens in the preview, not in
   * the source editor (README: "Markdown … Preview / Source"). Checking the
   * box "editable" is the explicit way to open the text buffer directly.
   * @param {number} [size] file size in bytes, when already known
   * @param {string} [path] absolute path, when the caller knows it
   */
  defaultEditing(size, path = '') {
    const mode = this.editorOpenMode()
    if (mode === 'readonly') return false
    if (path !== '' && isSvgPath(path)) return mode === 'editable'
    if (path !== '' && isMarkdownPath(path) && this.state.settings?.editor?.markdownPreview !== false) {
      return mode === 'editable'
    }
    if (mode === 'editable') return true
    return !Number.isFinite(size) || size <= this.editableMaxBytes()
  }

  #recordNav(path, line, column, coalesceNearby = true) {
    if (typeof path !== 'string' || path === '') return
    this.navHistory.record({ path, line, column }, { coalesceNearby })
    this.#syncNavState()
  }

  #syncNavState(extra = {}) {
    const prev = this.state.nav ?? { canBack: false, canForward: false, splitTabId: null }
    const next = {
      ...prev,
      canBack: this.navHistory.canBack,
      canForward: this.navHistory.canForward,
      ...extra,
    }
    if (next.canBack !== prev.canBack || next.canForward !== prev.canForward || next.splitTabId !== prev.splitTabId) {
      this.set({ nav: next })
    }
  }

  /** Navigate backward in the cross-file / jump history stack (`Alt+Left`). */
  navigateBack() {
    const target = this.navHistory.back()
    this.#syncNavState()
    if (target === null) return false
    this.navHistory.navigating = true
    try {
      this.openFile(target.path, { preview: false, line: target.line, column: target.column })
    } finally {
      this.navHistory.navigating = false
    }
    return true
  }

  /** Navigate forward in the cross-file / jump history stack (`Alt+Right`). */
  navigateForward() {
    const target = this.navHistory.forward()
    this.#syncNavState()
    if (target === null) return false
    this.navHistory.navigating = true
    try {
      this.openFile(target.path, { preview: false, line: target.line, column: target.column })
    } finally {
      this.navHistory.navigating = false
    }
    return true
  }

  /** Open or switch the right-hand side-by-side split editor pane. */
  splitEditorRight(tabId = this.state.activeId) {
    if (typeof tabId !== 'string' || tabId === '') return
    const tab = this.state.tabs.find(item => item.id === tabId)
    if (tab === undefined) return
    if (tab.kind === 'file' && tab.preview === true) {
      void this.pinTab(tab.id, { silent: true })
    }
    const currentSplit = this.state.nav?.splitTabId ?? null
    const nextSplit = currentSplit === tabId ? null : tabId
    this.#syncNavState({ splitTabId: nextSplit })
  }

  closeSplitEditor() {
    this.#syncNavState({ splitTabId: null })
  }

  /** Toggle AI-Native Follow Agent mode (auto-reveals files as the Agent edits them). */
  toggleFollowAgent(force) {
    const next = typeof force === 'boolean' ? force : this.state.followAgent !== true
    this.set({ followAgent: next })
    this.toast('info', next ? this.t('ai.followOn') : this.t('ai.followOff'))
  }

  #followExternalChange(previousStatus, nextStatus) {
    const active = this.activeTab
    if (active?.dirty === true) return
    const prevMap = new Map((previousStatus?.entries ?? []).map(e => [e.path, e]))
    const candidates = (nextStatus?.entries ?? []).filter((entry) => {
      if (entry.ignored === true) return false
      const xy = String(entry.xy ?? '')
      if (xy.includes('D')) return false
      const before = prevMap.get(entry.path)
      if (before === undefined) return true
      return before.xy !== entry.xy
        || before.unstagedLines?.additions !== entry.unstagedLines?.additions
        || before.unstagedLines?.deletions !== entry.unstagedLines?.deletions
    })
    if (candidates.length === 0) return
    const picked = candidates[0]
    const absolute = joinPath(this.gitRoot, picked.path)
    if (!this.#insideRoot(absolute)) return
    this.openFile(absolute, { preview: true })
  }

  /**
   * Open a file with IDEA semantics:
   * - a pinned tab for the path is focused;
   * - a single click reuses the one preview tab (or creates it);
   * - a double click pins the tab (creating a pinned one when needed).
   * @param {string} path absolute path
   * @param {{ rel?: string, preview?: boolean, line?: number, column?: number }} [options]
   */
  openFile(rawPath, options = {}) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') return
    const path = this.#canonicalProjectPath(rawPath)
    if (path === '') return
    const hasLineJump = Number.isInteger(options.line) && options.line > 0
    const nextRevealTick = hasLineJump ? ((this._revealTickSeq = (this._revealTickSeq ?? 0) + 1)) : 0
    const rel = options.rel ?? this.relOf(path)
    const existing = this.state.tabs.find(tab => tab.kind === 'file' && sameScopePath(tab.path, path))
    if (existing !== undefined) {
      const tabs = this.state.tabs.map(tab => (tab === existing ? { ...tab, preview: tab.preview && options.preview === true } : tab))
      this.set({ tabs, activeId: existing.id })
      this.#syncBlameToTab(existing.id)
      if (hasLineJump) {
        // A jump carries the column and a monotonic `revealTick` so jumping to
        // the same target line twice still scrolls, centers, and pulses it.
        this.#updateTab(existing.id, {
          revealLine: options.line,
          revealColumn: Number.isInteger(options.column) ? options.column : null,
          revealTick: nextRevealTick,
        })
      }
      if (this.#shouldAutoSelectOpened()) this.setSelectedPath(path)
      if (options.preview !== true) void this.pinTab(existing.id, { silent: true })
      this.#recordNav(path, options.line, options.column, !hasLineJump)
      this.#recordRecentFile(path, rel)
      void this.ensureTabContent(existing.id)
      this.persist()
      return
    }
    const preview = options.preview === true
    const defaultPreviewView = isSvgPath(path)
      || (isMarkdownPath(path) && this.state.settings?.editor?.markdownPreview !== false)
    const tab = {
      id: `file:${path}`,
      kind: 'file',
      path,
      name: baseName(path),
      rel,
      preview,
      pinned: !preview,
      loading: false,
      content: null,
      stats: null,
      error: null,
      scrollTop: 0,
      editing: this.defaultEditing(undefined, path),
      editingUserSet: false,
      view: defaultPreviewView ? 'preview' : 'code',
      draft: null,
      dirty: false,
      saving: false,
      conflict: null,
      revealLine: hasLineJump ? options.line : null,
      // The column of the jump target (PRD-v5 §5.5); null keeps the old
      // line-only behaviour.
      revealColumn: Number.isInteger(options.column) ? options.column : null,
      revealTick: nextRevealTick,
    }
    let tabs = this.state.tabs
    if (preview) {
      const previewIndex = tabs.findIndex(item => item.kind === 'file' && item.preview)
      if (previewIndex >= 0) {
        const current = tabs[previewIndex]
        if (current.dirty === true) {
          // Never drop unsaved edits: pin the dirty preview first, then open the
          // new file in a fresh preview tab.
          tabs = [...tabs.map((item, index) => (index === previewIndex ? { ...item, preview: false, pinned: true } : item)), tab]
        } else {
          this.dropEditorSession(current.id)
          tabs = tabs.map((item, index) => (index === previewIndex ? tab : item))
        }
      } else {
        tabs = [...tabs, tab]
      }
    } else {
      tabs = [...tabs, tab]
    }
    this.set({ tabs, activeId: tab.id })
    this.#recordNav(path, options.line, options.column, !Number.isInteger(options.line))
    this.#recordRecentFile(path, rel)
    this.#syncBlameToTab(tab.id)
    if (this.#shouldAutoSelectOpened()) this.setSelectedPath(path)
    void this.ensureTabContent(tab.id)
    this.persist()
  }

  /** Load (or reload) one tab's payload. */
  async ensureTabContent(id, options = {}) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined) return
    if (tab.loading === true && options.force !== true) return
    if (options.force !== true) {
      if (tab.kind === 'file' && tab.content !== null) return
      if (tab.kind === 'diff' && tab.payload !== undefined) return
      if (tab.kind === 'commit' && tab.detail !== undefined) return
    }
    const loadToken = (this.tabLoadTokens.get(id) ?? 0) + 1
    this.tabLoadTokens.set(id, loadToken)
    const requestedRoot = this.state.root
    const requestedGitRoot = this.gitRoot
    this.#updateTab(id, { loading: true, error: null })
    try {
      if (tab.kind === 'file') {
        const result = await call('fs.read', { root: requestedRoot, path: tab.path })
        if (this.state.root !== requestedRoot || this.tabLoadTokens.get(id) !== loadToken) return
        const latest = this.state.tabs.find(item => item.id === id)
        if (latest === undefined) return
        const text = result.kind === 'text' ? normalizeNewlines(result.content) : null
        const eol = typeof result.content === 'string' && result.content.includes('\r\n') ? '\r\n' : '\n'
        const keepDraft = latest?.dirty === true && options.force === true && options.discardDraft !== true
        const editable = result.kind === 'text' && result.truncated !== true && result.readOnly !== true
          ? (latest?.editingUserSet === true ? latest.editing === true : this.defaultEditing(result.size, tab.path))
          : false
        // A forced reload (external change) must rebuild the CodeMirror document;
        // its value prop is only read on mount/resetToken change. `reloadTab`
        // rebuilds explicitly, so it is not doubled here.
        const rebuilt = options.force === true && !keepDraft && options.discardDraft !== true
        if (rebuilt) this.dropEditorSession(id)
        this.#updateTab(id, {
          loading: false,
          conflict: null,
          payload: text === null ? { ...result, eol } : { ...result, content: text, eol },
          content: text,
          // The line count and the word count are counted here, once, and not
          // in a render path (A1): the status bar re-renders on every
          // keystroke and on every git poll.
          stats: documentStats(tab.path, text, result.truncated === true),
          // A forced refresh (external change) must not clobber unsaved edits.
          ...(keepDraft ? {} : { draft: text, dirty: false }),
          ...(rebuilt ? { resetToken: (latest?.resetToken ?? 0) + 1 } : {}),
          // Decision C: a file above the editable threshold opens read-only
          // even though the tab was created optimistically editable. A
          // binary payload (image, PDF, office document) has no editor at
          // all, so it must never keep the optimistic edit flag.
          ...(result.kind !== 'text' || result.truncated === true || result.readOnly === true || !editable ? { editing: false } : {}),
        })
        if (result.kind === 'text' && this.state.status?.isRepo === true) {
          void this.ensureTabHeadContent(id)
        }
      } else if (tab.kind === 'diff') {
        const result = tab.compare !== undefined
          ? await call('git.diff-refs', { root: requestedGitRoot, a: tab.compare.a, b: tab.compare.b })
          : tab.commitHash !== undefined
            ? await call('git.commit-file-diff', { root: requestedGitRoot, hash: tab.commitHash, path: tab.rel })
            : (tab.against === 'head' || tab.against === 'latest')
              ? await call('git.diff-rev', { root: requestedGitRoot, path: tab.rel, rev: tab.against })
              : await call('git.diff', {
                  root: requestedGitRoot,
                  path: tab.rel,
                  staged: tab.staged === true,
                  untracked: tab.untracked === true,
                })
        if (this.gitRoot !== requestedGitRoot || this.tabLoadTokens.get(id) !== loadToken) return
        this.#updateTab(id, { loading: false, payload: result })
      } else if (tab.kind === 'commit') {
        const detail = await call('git.detail', { root: requestedGitRoot, hash: tab.hash })
        if (this.gitRoot !== requestedGitRoot || this.tabLoadTokens.get(id) !== loadToken) return
        this.#updateTab(id, { loading: false, detail })
      }
    } catch (error) {
      if (this.tabLoadTokens.get(id) !== loadToken) return
      if (tab.kind === 'file' && error?.code === 'not-found') {
        // A restored tab whose file was deleted outside the IDE must not
        // linger as a permanent error tab.
        this.closeTab(id, { force: true })
        return
      }
      this.#updateTab(id, { loading: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  #updateTab(id, patch) {
    const tabs = this.state.tabs.map(tab => (tab.id === id ? { ...tab, ...patch } : tab))
    this.set({ tabs })
  }

  updateActiveTab(patch) {
    if (this.state.activeId === null) return
    this.#updateTab(this.state.activeId, patch)
  }

  activateTab(id) {
    if (!this.state.tabs.some(tab => tab.id === id)) return
    const prevId = this.state.activeId
    if (prevId !== null && prevId !== id && this.autoSaveMode() === 'focusChange') {
      const prevTab = this.state.tabs.find(item => item.id === prevId)
      if (prevTab?.kind === 'file' && prevTab.dirty === true) {
        void this.saveTab(prevId)
      }
    }
    this.set({ activeId: id })
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab?.kind === 'file') {
      this.#recordNav(tab.path, tab.revealLine ?? 1, tab.revealColumn ?? 1, true)
      this.#recordRecentFile(tab.path, tab.rel)
      if (this.#shouldAutoSelectOpened()) this.setSelectedPath(tab.path)
      void this.discoverRunConfigs(tab.path)
    }
    // The panel annotates one document; another document closes it.
    this.#syncBlameToTab(id)
    // A restored tab is read from disk when it is focused for the first time
    // (PRD-v4 §1.2 PERF-07); an already-loaded clean tab checks whether an
    // external tool / AI Agent modified it on disk while it was in the background.
    if (tab?.kind === 'file' && tab.content !== null && tab.dirty !== true && Number.isFinite(tab.payload?.mtimeMs)) {
      void this.#checkTabOnDisk(id)
    } else {
      void this.ensureTabContent(id)
    }
    this.persist()
  }

  async pinTab(id, options = {}) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file' || tab.pinned) return
    this.#updateTab(id, { preview: false, pinned: true })
    this.persist()
    if (options.silent !== true) this.toast('info', this.t('common.pinTab'))
  }

  closeTab(id, options = {}) {
    const index = this.state.tabs.findIndex(tab => tab.id === id)
    if (index < 0) return
    const tab = this.state.tabs[index]
    if (tab.dirty === true && options.force !== true) {
      this.askChoice(
        this.t('editor.unsavedTitle'),
        this.t('editor.unsavedClose'),
        [
          { key: 'cancel', label: this.t('common.cancel'), action: () => {} },
          {
            key: 'discard', label: this.t('editor.discardChanges'), danger: true,
            action: () => this.closeTab(id, { force: true }),
          },
          {
            key: 'save', label: this.t('editor.saveAndClose'), primary: true,
            action: () => {
              void this.saveTab(id).then(() => {
                const latest = this.state.tabs.find(item => item.id === id)
                if (latest === undefined || latest.dirty !== true) this.closeTab(id, { force: true })
              })
            },
          },
        ],
      )
      return
    }
    this.dropEditorSession(id)
    const tabs = this.state.tabs.filter(item => item.id !== id)
    let activeId = this.state.activeId
    if (activeId === id) {
      const next = tabs[Math.min(index, tabs.length - 1)]
      activeId = next?.id ?? null
    }
    if (this.state.nav?.splitTabId === id) {
      this.#syncNavState({ splitTabId: null })
    }
    this.set({ tabs, activeId })
    this.#syncBlameToTab(activeId)
    this.persist()
  }

  async closeOtherTabs(id) {
    const others = this.state.tabs.filter(tab => tab.id !== id && tab.dirty === true)
    for (const tab of others) await this.saveTab(tab.id)
    if (others.some(tab => this.state.tabs.find(item => item.id === tab.id)?.dirty === true)) {
      this.toast('error', this.t('editor.saveFailed'), this.t('editor.unsavedClose'))
      return
    }
    for (const tab of this.state.tabs) {
      if (tab.id !== id) this.dropEditorSession(tab.id)
    }
    this.set({ tabs: this.state.tabs.filter(tab => tab.id === id), activeId: id })
    this.persist()
  }

  /** Reorder tabs via drag-and-drop (`fromId` placed at `toId`'s slot). */
  reorderTabs(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return
    const list = [...this.state.tabs]
    const fromIdx = list.findIndex(tab => tab.id === fromId)
    const toIdx = list.findIndex(tab => tab.id === toId)
    if (fromIdx < 0 || toIdx < 0) return
    const [moved] = list.splice(fromIdx, 1)
    list.splice(toIdx, 0, moved)
    this.set({ tabs: list })
    this.persist()
  }

  /** Close all non-dirty tabs to the right of `id`. */
  closeTabsToRight(id) {
    const idx = this.state.tabs.findIndex(tab => tab.id === id)
    if (idx < 0) return
    const keep = []
    const drop = []
    this.state.tabs.forEach((tab, pos) => {
      if (pos <= idx || tab.dirty === true) keep.push(tab)
      else drop.push(tab)
    })
    if (drop.length === 0) return
    for (const tab of drop) this.dropEditorSession(tab.id)
    const activeStillThere = keep.some(tab => tab.id === this.state.activeId)
    const activeId = activeStillThere ? this.state.activeId : id
    this.set({ tabs: keep, activeId })
    this.#syncBlameToTab(activeId)
    this.persist()
  }

  /** Close all tabs that have no unsaved edits. */
  closeSavedTabs() {
    const keep = []
    const drop = []
    for (const tab of this.state.tabs) {
      if (tab.dirty === true) keep.push(tab)
      else drop.push(tab)
    }
    if (drop.length === 0) return
    for (const tab of drop) this.dropEditorSession(tab.id)
    const activeId = keep.some(tab => tab.id === this.state.activeId)
      ? this.state.activeId
      : (keep[0]?.id ?? null)
    this.set({ tabs: keep, activeId })
    this.#syncBlameToTab(activeId)
    this.persist()
  }

  /** Close every open tab (saving or keeping dirty tabs if modified unless forced). */
  closeAllTabs() {
    const dirty = this.state.tabs.filter(tab => tab.dirty === true)
    if (dirty.length > 0) {
      this.closeSavedTabs()
      if (dirty[0] !== undefined) this.closeTab(dirty[0].id)
      return
    }
    for (const tab of this.state.tabs) this.dropEditorSession(tab.id)
    this.#syncNavState({ splitTabId: null })
    this.set({ tabs: [], activeId: null })
    this.closeBlame()
    this.persist()
  }

  /** Switch one file tab between read-only and edit mode. */
  setTabEditing(id, editing) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file' || tab.payload?.kind !== 'text') return
    if (editing === true && tab.payload?.readOnly === true) {
      this.toast('error', this.t('editor.saveFailed'), `Read-only encoding (${tab.payload.encoding ?? 'non-UTF-8'})`)
      return
    }
    if (editing === true) {
      const keepSplit = tab.view === 'split' && (isMarkdownPath(tab.path) || isSvgPath(tab.path))
      this.#updateTab(id, {
        editing: true,
        editingUserSet: true,
        view: keepSplit ? 'split' : 'code',
        conflict: null,
        draft: tab.draft ?? tab.payload.content ?? '',
      })
    } else {
      const hasPreview = isMarkdownPath(tab.path) || isSvgPath(tab.path)
      this.#updateTab(id, {
        editing: false,
        editingUserSet: true,
        view: tab.view === 'split' && hasPreview ? 'split' : (hasPreview ? 'preview' : 'code'),
      })
    }
  }

  /** Switch the file renderer between 'preview', 'split' and 'code'. */
  setTabView(id, view) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file') return
    const nextView = view === 'preview' || view === 'split' ? view : 'code'
    this.#updateTab(id, {
      view: nextView,
      ...(nextView === 'preview' && tab.editing === true ? { editing: false } : {}),
    })
  }

  /**
   * Record one editor keystroke (dirty = differs from the saved buffer) and
   * optionally update the cursor in the same state commit to avoid double
   * store notifications per keystroke.
   */
  updateDraft(id, text, cursor) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file') return
    const draft = normalizeNewlines(text)
    const saved = tab.payload?.kind === 'text' && typeof tab.payload.content === 'string'
      ? tab.payload.content
      : normalizeNewlines(tab.content ?? '')
    const dirty = draft !== saved
    const tabs = tab.draft === draft && tab.dirty === dirty
      ? this.state.tabs
      : this.state.tabs.map(item => (item.id === id ? { ...item, draft, dirty } : item))
    const patch = {}
    if (tabs !== this.state.tabs) patch.tabs = tabs
    if (cursor !== undefined) {
      const current = this.state.cursor
      if (current === null || cursor === null || current.line !== cursor.line || current.col !== cursor.col) {
        patch.cursor = cursor
      }
    }
    if (Object.keys(patch).length > 0) this.set(patch)
    if (dirty && this.autoSaveMode() === 'afterDelay') {
      const prevTimer = this.autoSaveTimers.get(id)
      if (prevTimer !== undefined) clearTimeout(prevTimer)
      const timer = setTimeout(() => {
        this.autoSaveTimers.delete(id)
        void this.saveTab(id)
      }, 1100)
      timer.unref?.()
      this.autoSaveTimers.set(id, timer)
    } else if (!dirty && this.autoSaveTimers.has(id)) {
      clearTimeout(this.autoSaveTimers.get(id))
      this.autoSaveTimers.delete(id)
    }
  }

  /** Throw the buffer away and return to the saved content. */
  discardDraft(id) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file') return
    this.dropEditorSession(id)
    const saved = normalizeNewlines(tab.payload?.kind === 'text' ? tab.payload.content : '')
    this.#updateTab(id, {
      draft: saved,
      dirty: false,
      // Force the CodeMirror instance to rebuild with the saved document.
      resetToken: (tab.resetToken ?? 0) + 1,
    })
  }

  /**
   * Save every tab that has unsaved changes.
   *
   * The tabs are saved one after the other: a second write would race the
   * first one over the same file.
   * @returns {Promise<void>}
   */
  async saveDirtyTabs() {
    for (const tab of this.state.tabs.filter(item => item.dirty === true)) {
      await this.saveTab(tab.id)
    }
  }

  /** Persist one edited file through the host's fenced writer. */
  async saveTab(id, options = {}) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file' || tab.dirty !== true || tab.saving === true) return
    const text = normalizeNewlines(tab.draft ?? '')
    const payload = tab.payload ?? {}
    const eol = payload.eol === '\r\n' ? '\r\n' : '\n'
    const out = eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text
    this.#updateTab(id, { saving: true })
    try {
      const result = await call('fs.write', {
        root: this.state.root,
        path: tab.path,
        content: out,
        encoding: payload.encoding ?? 'utf-8',
        expectedMtimeMs: options.force === true ? undefined : (Number.isFinite(payload.mtimeMs) ? payload.mtimeMs : undefined),
      })
      const latest = this.state.tabs.find(item => item.id === id)
      const latestDraft = normalizeNewlines(latest?.draft ?? text)
      this.#updateTab(id, {
        saving: false,
        conflict: null,
        // Keystrokes typed while the write was in flight stay dirty.
        dirty: latestDraft !== text,
        content: text,
        draft: latestDraft,
        payload: { ...payload, content: text, size: result.size, mtimeMs: result.mtimeMs, encoding: result.encoding ?? payload.encoding },
        // The saved text is the one that is counted: the edits of the draft
        // are not on disk yet (A1).
        stats: documentStats(tab.path, text),
      })
      // A successful save is silent, like JetBrains: the tab's dirty dot
      // clearing is the feedback. Failure and conflict notices stay.
      void this.refreshStatus({ initial: false })
    } catch (error) {
      this.#updateTab(id, { saving: false })
      if (error?.code === 'stale-file') {
        this.#updateTab(id, { conflict: { at: Date.now(), message: error.message } })
        this.askChoice(
          this.t('editor.conflictTitle'),
          this.t('editor.conflictBody'),
          [
            // "Cancel" means "not now": the conflict is cleared, otherwise the
            // document pane would raise the very same dialog again
            // (PRD-v4 review M6).
            { key: 'cancel', label: this.t('common.cancel'), action: () => { this.dismissConflict(id) } },
            {
              key: 'reload', label: this.t('editor.reloadFromDisk'), danger: true,
              action: () => { void this.reloadTab(id) },
            },
            {
              key: 'overwrite', label: this.t('editor.overwriteDisk'), primary: true,
              action: () => { void this.saveTab(id, { force: true }) },
            },
          ],
        )
        return
      }
      this.toast('error', this.t('editor.saveFailed'), error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Dismiss the conflict notice of one tab.
   *
   * The notice is a one-time offer: without clearing it, the document pane
   * raises the same dialog again on the next render (PRD-v4 review M6).
   * @param {string} tabId the tab whose conflict is dismissed
   */
  dismissConflict(tabId) {
    const tab = this.state.tabs.find(item => item.id === tabId)
    if (tab === undefined || tab.conflict === null || tab.conflict === undefined) return
    this.#updateTab(tabId, { conflict: null })
  }

  /** Reload one tab from disk, discarding the in-memory draft after confirm. */
  async reloadTab(id) {
    const tab = this.state.tabs.find(item => item.id === id)
    if (tab === undefined || tab.kind !== 'file') return
    this.#updateTab(id, { conflict: null })
    await this.ensureTabContent(id, { force: true, discardDraft: true })
    const latest = this.state.tabs.find(item => item.id === id)
    if (latest === undefined) return
    // Rebuild CodeMirror from the disk buffer; its `value` prop is only read on
    // mount or when `resetToken` changes, so a draft swap alone leaves the old
    // text on screen.
    this.dropEditorSession(id)
    this.#updateTab(id, {
      draft: latest.payload?.content ?? '',
      dirty: false,
      resetToken: (latest.resetToken ?? 0) + 1,
    })
  }

  /** Open the diff of one changed file (Commit / Git windows). */
  openDiff({ path, staged = false, untracked = false, against = null }) {
    if (typeof path !== 'string' || path === '') return
    const variant = against ?? (untracked ? 'untracked' : staged ? 'staged' : 'worktree')
    const id = `diff:${variant}:${path}`
    const existing = this.state.tabs.find(tab => tab.id === id)
    if (existing !== undefined) {
      this.set({ activeId: id })
      void this.ensureTabContent(id, { force: true })
      return
    }
    const tab = {
      id,
      kind: 'diff',
      path,
      name: baseName(path),
      rel: path,
      staged,
      untracked,
      against,
      preview: false,
      pinned: true,
      loading: false,
      error: null,
      scrollTop: 0,
      mode: this.state.commit.mode,
    }
    this.set({ tabs: [...this.state.tabs, tab], activeId: id })
    void this.ensureTabContent(id)
  }

  /** Open one file's diff inside a commit (bottom details pane). */
  openCommitFile(hash, path) {
    if (typeof hash !== 'string' || typeof path !== 'string' || path === '') return
    const id = `diff:commit:${hash}:${path}`
    const existing = this.state.tabs.find(tab => tab.id === id)
    if (existing !== undefined) {
      this.set({ activeId: id })
      void this.ensureTabContent(id, { force: true })
      return
    }
    const tab = {
      id,
      kind: 'diff',
      commitHash: hash,
      path,
      name: baseName(path),
      rel: path,
      preview: false,
      pinned: true,
      loading: false,
      error: null,
      scrollTop: 0,
      mode: this.state.commit.mode,
    }
    this.set({ tabs: [...this.state.tabs, tab], activeId: id })
    void this.ensureTabContent(id)
  }

  /** Ctrl+click in the log: pick up to two commits for Compare. */
  toggleCompare(hash) {
    if (typeof hash !== 'string' || hash === '') return
    const current = this.state.git.compare ?? []
    const next = current.includes(hash) ? current.filter(item => item !== hash) : [...current, hash].slice(-2)
    this.patch('git', { compare: next })
  }

  /** Open the selected pair as a two-ended diff tab. */
  compareSelected() {
    const [a, b] = this.state.git.compare ?? []
    this.openCompare(a, b)
  }

  /** Open any two refs (commit/branch/HEAD) as a read-only diff tab. */
  openCompare(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '' || a === b) return
    const id = `diff:range:${a}..${b}`
    const existing = this.state.tabs.find(tab => tab.id === id)
    if (existing !== undefined) {
      this.set({ activeId: id })
      void this.ensureTabContent(id, { force: true })
      return
    }
    const tab = {
      id,
      kind: 'diff',
      compare: { a, b },
      readOnly: true,
      path: `${a.slice(0, 7)}..${b.slice(0, 7)}`,
      rel: `${a.slice(0, 7)}..${b.slice(0, 7)}`,
      name: `${a.slice(0, 7)}..${b.slice(0, 7)}`,
      preview: false,
      pinned: true,
      loading: false,
      error: null,
      scrollTop: 0,
      mode: this.state.commit.mode,
    }
    this.set({ tabs: [...this.state.tabs, tab], activeId: id })
    void this.ensureTabContent(id)
  }

  async openCommit(hash) {
    const id = `commit:${hash}`
    const existing = this.state.tabs.find(tab => tab.id === id)
    if (existing !== undefined) {
      this.set({ activeId: id })
      void this.ensureTabContent(id)
      return
    }
    const tab = {
      id,
      kind: 'commit',
      hash,
      name: hash.slice(0, 7),
      rel: hash,
      preview: false,
      pinned: true,
      loading: false,
      error: null,
      scrollTop: 0,
    }
    this.set({ tabs: [...this.state.tabs, tab], activeId: id })
    void this.ensureTabContent(id)
  }

  setDiffMode(mode) {
    this.patch('commit', { mode })
    const tabs = this.state.tabs.map(tab => (tab.kind === 'diff' ? { ...tab, mode } : tab))
    this.set({ tabs })
    void this.updateSettings({ editor: { sideBySide: mode === 'side' } })
  }

  // ── commit window ─────────────────────────────────────────────────────
  get groups() {
    const entries = this.changedEntries
    return {
      staged: entries.filter(entry => entry.staged === true),
      unstaged: entries.filter(entry => entry.unstaged === true),
      untracked: entries.filter(entry => entry.untracked === true),
    }
  }

  get changedEntries() {
    return (this.state.status.entries ?? []).filter(entry => entry.ignored !== true)
  }

  /** V2 two-group model: Changes / Unversioned (checkbox never moves a row). */
  get commitGroups() {
    return splitCommitGroups(this.changedEntries, this.state.commit.buckets ?? {})
  }

  /** Whether one entry is included in the next commit. */
  isCommitChecked(entry) {
    return isEntryChecked(entry, this.state.commit)
  }

  get checkedCommitPaths() {
    return checkedPathsOf(this.changedEntries, this.state.commit)
  }

  get changeCount() {
    return this.changedEntries.length
  }

  /** Check / uncheck one file and keep the git index in sync immediately. */
  async toggleCommitEntry(entry) {
    await this.setCommitChecked([entry], this.isCommitChecked(entry) !== true)
  }

  /**
   * Check / uncheck a batch. Checking stages, unchecking restages; an
   * untracked file that gets added stays in the Unversioned group (bucket).
   *
   * An untracked file is **not** added to the index here (PRD-v4 §3.1): it is
   * only remembered in `commit.pendingStage` and added when the commit is
   * made. Checking a row therefore never changes the index, and the row keeps
   * its `U` letter and its untracked colour.
   */
  async setCommitChecked(entries, checked) {
    const list = (Array.isArray(entries) ? entries : []).filter(entry => entry !== null && entry !== undefined && entry.conflict !== true)
    if (list.length === 0) return
    const commit = this.state.commit
    const checkedSet = new Set(commit.checked)
    const uncheckedSet = new Set(commit.unchecked)
    const buckets = { ...(commit.buckets ?? {}) }
    const pendingStage = new Set(commit.pendingStage ?? [])
    const toStage = []
    const toUnstage = []
    for (const entry of list) {
      const currently = this.isCommitChecked(entry)
      if (currently === checked) continue
      if (checked) {
        checkedSet.add(entry.path)
        uncheckedSet.delete(entry.path)
        if (entry.untracked === true || buckets[entry.path] === 'untracked') buckets[entry.path] = 'untracked'
        if (entry.staged !== true) {
          if (entry.untracked === true) pendingStage.add(entry.path)
          else toStage.push(entry.path)
        }
      } else {
        checkedSet.delete(entry.path)
        uncheckedSet.add(entry.path)
        // The file may have entered the index by another route (the tree's
        // "Add" action), so the pending set is cleaned unconditionally; only a
        // file that really is staged needs an index reset.
        pendingStage.delete(entry.path)
        if (entry.staged === true) toUnstage.push(entry.path)
      }
    }
    this.patch('commit', {
      checked: checkedSet,
      unchecked: uncheckedSet,
      buckets,
      pendingStage,
      selectedPath: commit.selectedPath,
    })
    if (toStage.length > 0) await this.stage(toStage)
    if (toUnstage.length > 0) await this.unstage(toUnstage)
  }

  // ── changelists (client-side grouping only) ───────────────────────────
  #changelistDoc() {
    const all = this.state.settings?.changelists ?? {}
    const current = all[this.state.workspaceRoot]
    return {
      active: typeof current?.active === 'string' ? current.active : DEFAULT_CHANGELIST,
      lists: current?.lists !== null && typeof current?.lists === 'object' ? current.lists : {},
    }
  }

  get changelists() {
    return this.#changelistDoc()
  }

  changelistOf(path) {
    return changelistOf(path, this.#changelistDoc().lists)
  }

  async #saveChangelists(lists, active) {
    const all = { ...(this.state.settings?.changelists ?? {}) }
    all[this.state.workspaceRoot] = { active: active ?? this.#changelistDoc().active, lists }
    await this.updateSettings({ changelists: all })
  }

  /** Move paths into `target` (created on demand). */
  async moveToChangelist(paths, target) {
    const list = (Array.isArray(paths) ? paths : []).filter(path => typeof path === 'string' && path !== '')
    if (list.length === 0 || typeof target !== 'string' || target.trim() === '') return
    const name = target.trim()
    const lists = assignChangelist(this.#changelistDoc().lists, list, name)
    await this.#saveChangelists(lists, name)
  }

  /** Destructive changelist rename is out of V2; creating one is enough. */
  async createChangelist(name, paths = []) {
    const value = String(name ?? '').trim()
    if (value === '') return
    await this.moveToChangelist(paths, value)
  }

  async setActiveChangelist(name) {
    const value = String(name ?? '').trim()
    if (value === '') return
    await this.#saveChangelists(this.#changelistDoc().lists, value)
  }

  /** Delete one changelist; its paths fall back to Default. */
  async deleteChangelist(name) {
    const value = String(name ?? '').trim()
    if (value === '' || value === DEFAULT_CHANGELIST) return
    const lists = { ...this.#changelistDoc().lists }
    delete lists[value]
    await this.#saveChangelists(lists, DEFAULT_CHANGELIST)
  }

  async setGroupByDirectory(value) {
    await this.updateSettings({ commit: { ...(this.state.settings?.commit ?? {}), groupByDirectory: value === true } })
  }

  /** Append one changed path to the repository's .gitignore. */
  async ignoreEntry(path) {
    if (typeof path !== 'string' || path === '') return
    try {
      // The path and the repository must share one base (PRD-v4 review R3):
      // the file is addressed absolutely and the repository is given as an
      // absolute toplevel, so the host can write a legal entry such as
      // "/src/a.ts" into that repository's .gitignore.
      const absolute = joinPath(this.gitRoot, path)
      const repoRoot = this.state.status.repoRoot ?? this.gitRoot
      const fence = this.state.workspaceRoot !== '' ? this.state.workspaceRoot : this.state.root
      await call('git.ignore', {
        root: fence,
        path: absolute,
        repoRoot,
      })
      await this.refreshStatus({ initial: true })
      this.toast('success', this.t('common.success'), path)
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  /** Open a file in the editor (Change View "Jump to Source"). */
  jumpToSource(path) {
    if (typeof path !== 'string' || path === '') return
    // A status path is relative to the repository the Git window reads, which
    // may be another repository than the IDE project (PRD-v4 §4.1).
    const absolute = /^([a-zA-Z]:[\\/]|[\\/])/.test(path) ? path : joinPath(this.gitRoot, path)
    if (!this.#insideRoot(absolute)) {
      // The file lives outside the IDE project: the editor is fenced to the
      // project root, so it cannot open it. Say so instead of opening the
      // wrong file.
      this.toast('error', this.t('commit.outsideProject'), absolute)
      return
    }
    this.openFile(absolute, { rel: this.relOf(absolute), preview: false })
  }

  /** Revert one changed file after confirmation (Change View "Revert"). */
  revertChange(entry) {
    if (entry === undefined) return
    const name = entry.path.split(/[\\/]/).pop()
    this.askConfirm(
      this.t('commit.discardTitle'),
      `${this.t('commit.discardBody')}\n${name}`,
      this.t('commit.discard'),
      () => { void this.discardEntries([entry]) },
    )
  }

  setCommitMessage(message) {
    this.patch('commit', { message, error: null })
  }

  setAmend(amend) {
    this.patch('commit', { amend })
  }

  /** Toggle one pre-commit task (Run Tests / Optimize Imports / Code Cleanup). */
  setCommitTask(name, enabled) {
    const tasks = { ...(this.state.commit.tasks ?? {}), [name]: enabled === true }
    this.patch('commit', { tasks })
  }

  async loadCommitMessages() {
    if (this.state.root === '') return
    this.patch('commit', { messagesLoading: true })
    try {
      const result = await call('git.messages', { root: this.gitRoot, count: 10 })
      this.patch('commit', { messages: result.messages, messagesLoading: false })
    } catch {
      this.patch('commit', { messagesLoading: false })
    }
  }

  async stage(paths, options = {}) {
    if (paths.length === 0) return
    try {
      await call('git.stage', { root: this.gitRoot, paths })
      await this.refreshStatus({ initial: false })
      if (options.refreshDiff === true) this.#reloadActiveDiff()
    } catch (error) {
      this.toast('error', this.t('commit.failed'), error instanceof Error ? error.message : String(error))
    }
  }

  async unstage(paths, options = {}) {
    if (paths.length === 0) return
    try {
      await call('git.unstage', { root: this.gitRoot, paths })
      await this.refreshStatus({ initial: false })
      if (options.refreshDiff === true) this.#reloadActiveDiff()
    } catch (error) {
      this.toast('error', this.t('commit.failed'), error instanceof Error ? error.message : String(error))
    }
  }

  async stagePatch(patch, direction) {
    if (typeof patch !== 'string' || patch === '') {
      this.toast('info', this.t('commit.noChanges'))
      return
    }
    try {
      await call('git.apply-patch', { root: this.gitRoot, patch, direction })
      await this.refreshStatus({ initial: false })
      this.#reloadActiveDiff()
    } catch (error) {
      this.toast('error', this.t('commit.failed'), error instanceof Error ? error.message : String(error))
    }
  }

  async discardEntries(entries) {
    if (entries.length === 0) return
    // A newly added file has no HEAD version to restore: rollback means
    // removing it (the same outcome as reverting an untracked file).
    const added = entries.filter(entry => entry.untracked !== true && (entry.xy ?? '')[0] === 'A')
    const untracked = [
      ...entries.filter(entry => entry.untracked === true).map(entry => entry.path),
      ...added.map(entry => entry.path),
    ]
    const addedPaths = new Set(added.map(entry => entry.path))
    const tracked = entries
      .filter(entry => entry.untracked !== true && !addedPaths.has(entry.path))
      .map(entry => entry.path)
    try {
      await call('git.discard', { root: this.gitRoot, paths: tracked, untracked })
      await this.refreshStatus({ initial: false })
      this.toast('success', this.t('common.success'))
    } catch (error) {
      this.toast('error', this.t('commit.failed'), error instanceof Error ? error.message : String(error))
    }
  }

  #reloadActiveDiff() {
    const active = this.state.tabs.find(tab => tab.id === this.state.activeId)
    if (active?.kind === 'diff') void this.ensureTabContent(active.id, { force: true })
  }

  async commit(message, amend, pushAfter) {
    const state = this.state.commit
    if (state.committing) return
    if (typeof message !== 'string' || message.trim() === '') {
      this.patch('commit', { error: this.t('commit.messageRequired') })
      return
    }
    this.patch('commit', { committing: true, error: null })
    try {
      // Pre-commit tasks run before the commit; a failure aborts it and keeps
      // the message plus the index untouched.
      const tasks = state.tasks ?? {}
      const configured = [
        ['tests', this.state.settings?.commit?.testCommand, 'commit.taskTests'],
        ['optimize', this.state.settings?.commit?.optimizeImportsCommand, 'commit.taskOptimize'],
        ['cleanup', this.state.settings?.commit?.cleanupCommand, 'commit.taskCleanup'],
      ]
      for (const [key, command, labelKey] of configured) {
        if (tasks[key] !== true || typeof command !== 'string' || command.trim() === '') continue
        const outcome = await call('run.command', { root: this.state.root, task: key, command })
        if (outcome.code !== 0) {
          const text = `${this.t(labelKey)} · exit ${outcome.code}\n${outcome.output ?? ''}`.trim()
          this.patch('commit', {
            committing: false,
            error: text,
            lastTaskFailure: { task: key, label: this.t(labelKey), command, code: outcome.code, output: outcome.output ?? '' },
          })
          this.toast('error', this.t('commit.taskFailed'), this.t(labelKey))
          return
        }
      }
      // The index may have moved since the last poll, so the commit runs
      // against a freshly forced status snapshot.
      await this.refreshStatus({ initial: false, force: true })
      // The untracked files the user checked are added now, not when they
      // were checked (PRD-v4 §3.1). A failed Add aborts the commit and leaves
      // the index as it was.
      const pendingStage = [...(this.state.commit.pendingStage ?? [])]
      if (pendingStage.length > 0) {
        try {
          await call('git.stage', { root: this.gitRoot, paths: pendingStage })
        } catch (error) {
          // Undo whatever reached the index, so no half-added file is left
          // behind, and keep the selection for a retry.
          await call('git.unstage', { root: this.gitRoot, paths: pendingStage }).catch(() => {})
          const text = error instanceof Error ? error.message : String(error)
          this.patch('commit', { committing: false, error: text })
          this.toast('error', this.t('commit.commitFailed'), text)
          return
        }
      }
      const result = await call('git.commit', { root: this.gitRoot, message, amend })
      this.patch('commit', {
        committing: false,
        message: '',
        amend: false,
        error: null,
        lastTaskFailure: null,
        checked: new Set(),
        unchecked: new Set(),
        buckets: {},
        pendingStage: new Set(),
        selectedPath: '',
        tasks: { tests: false, optimize: false, cleanup: false },
      })
      this.toast('success', this.t('commit.committed'), result.hash ?? '')
      await this.refreshStatus({ initial: false })
      void this.loadCommitMessages()
      void this.loadLog(true)
      if (this.state.layout.bottom === 'git') void this.loadLog(true, { silent: true })
      if (pushAfter) await this.push({ afterCommit: true })
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error)
      // The commit itself failed: undo the files this commit added, so no
      // half-added state is left behind (PRD-v4 §3.1). The pending set only
      // holds the untracked files this round added, so rolling it back never
      // touches what the user had staged before.
      const staged = [...(this.state.commit.pendingStage ?? [])]
      if (staged.length > 0) {
        await call('git.unstage', { root: this.gitRoot, paths: staged }).catch(() => {})
      }
      this.patch('commit', { committing: false, error: messageText })
      this.toast('error', this.t('commit.commitFailed'), messageText)
    }
  }

  /**
   * Push the commits the current branch is ahead of.
   *
   * The Commit panel has its own Push button, so a user who already committed
   * does not have to open a terminal. The state of the push is mirrored in
   * `commit.pushing`: a push may take a minute, and the button has to say so.
   * @param {{afterCommit?: boolean}} [options]
   * @returns {Promise<void>}
   */
  async push(options = {}) {
    this.patch('commit', { pushing: true })
    try {
      await call('git.push', { root: this.gitRoot })
      this.toast('success', this.t('commit.pushed'))
      await this.refreshStatus({ initial: false })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      // A branch without an upstream is the most common failure, and the raw
      // git message is English and cryptic ("The current branch master has
      // no upstream branch"). The user gets the command to run instead.
      if (/no upstream branch|set-upstream|does not appear to be a git repository/i.test(text)) {
        // The command goes with a button that copies it: the user has to
        // run it in a terminal, and typing it by hand is where mistakes
        // happen.
        const command = this.#pushUpstreamHint()
        this.toast('error', this.t('commit.pushNoUpstream'), command, {
          label: this.t('common.copy'),
          copy: command,
          onDone: (ok) => { if (ok) this.toast('success', this.t('common.copied')) },
        })
      } else {
        this.toast('error', options.afterCommit === true ? this.t('commit.pushFailed') : this.t('commit.failed'), text)
      }
    } finally {
      this.patch('commit', { pushing: false })
    }
  }

  /**
   * The command that sets the upstream of the current branch.
   *
   * The branch name comes from the status the host reported, so the hint is
   * the command the user would have to type.
   * @returns {string} the command
   */
  #pushUpstreamHint() {
    const branch = this.state.status.branch
    const name = typeof branch === 'string' && branch !== '' ? branch : 'HEAD'
    return `git push --set-upstream origin ${name}`
  }

  // ── git window ────────────────────────────────────────────────────────
  /**
   * Change the filters of the Git window.
   *
   * The branch scope, the author, the message and the date are applied on the
   * client (see `git-layout.js`): the rows that are already loaded carry the
   * refs, the author and the date of every commit, so answering them needs
   * no subprocess. Only the path filter reaches git, because only git can
   * limit the history of a path - and it is the only filter that reloads the
   * log. (Reloading on every filter change was the "switching the branch
   * lags" defect: a `git log` over the whole repository per keystroke.)
   * @param {{ branch?: string, author?: string, query?: string, since?: string, path?: string }} patch
   */
  setGitFilters(patch) {
    const previous = this.state.git.filters
    const next = { ...previous, ...patch }
    const pathChanged = (next.path ?? '') !== (previous.path ?? '')
    this.patch('git', {
      filters: next,
      // A reload replaces the rows, so the selection and the Drawer would
      // point at a commit that may not be in the new page. A client-side
      // filter keeps them: the Drawer stays open on the commit it shows.
      ...(pathChanged ? { selectedHash: null, detail: null, detailHash: null, detailLoading: false } : {}),
    })
    if (pathChanged) void this.loadLog(true)
  }

  /** Project → Git | Show History: scope the log to one file or folder. */
  showHistory(rel) {
    const value = typeof rel === 'string' ? rel.replace(/[\\/]+$/, '') : ''
    // The log filter is a repository path (GIT-01), while the tree speaks
    // project-relative paths.
    const repoPath = value === '' ? '' : relativePathWithin(this.gitRoot, joinPath(this.state.root, value))
    const filter = repoPath === null ? '' : repoPath
    this.patch('git', { filters: { ...this.state.git.filters, path: filter }, selectedHash: null, detail: null })
    this.set({
      layout: {
        ...this.state.layout,
        bottom: 'git',
        ...(this.state.stacked === true ? { left: null } : {}),
      },
    })
    this.lastToolGroup = 'bottom'
    void this.loadLog(true)
    this.persist()
  }

  async loadBranches() {
    if (this.state.root === '') return
    try {
      const result = await call('git.branches', { root: this.gitRoot })
      const locals = Array.isArray(result?.locals)
        ? result.locals
        : (result?.names ?? result?.branches ?? [])
      const remotes = Array.isArray(result?.remotes) ? result.remotes : []
      const names = Array.isArray(result?.names)
        ? result.names
        : [...locals, ...remotes.filter(item => !locals.includes(item))]
      this.patch('git', { branches: names, remoteBranches: remotes })
    } catch {
      this.patch('git', { branches: [], remoteBranches: [] })
    }
  }

  async loadLog(reset, options = {}) {
    if (this.state.root === '') return
    if (this.state.git.loading && !reset) return
    const token = ++this.gitRequestToken
    const pageSize = 200
    const skip = reset ? 0 : this.state.git.skip
    this.patch('git', { loading: true, error: null })
    try {
      const result = await call('git.log', {
        root: this.gitRoot,
        skip,
        count: pageSize,
        // Only the path filter is a server-side one - git alone can limit the
        // history of a path. The other filters (branch scope, author, message,
        // date) are answered from the loaded rows on the client, so the log
        // is fetched once and filtered many times.
        path: this.state.git.filters.path ?? '',
      })
      if (token !== this.gitRequestToken) return
      // The page holds two windows (the whole repository and the branch that
      // is checked out), so the same commit can be in two pages: it is added
      // once.
      const known = new Set(this.state.git.commits.map(commit => commit.hash))
      const fresh = result.commits.filter(commit => !known.has(commit.hash))
      const commits = reset ? result.commits : [...this.state.git.commits, ...fresh]
      const selectedStillVisible = this.state.git.selectedHash === null
        || commits.some(commit => commit.hash === this.state.git.selectedHash)
      this.patch('git', {
        commits,
        // The host skips a page per window, so the cursor advances by the page
        // size and not by the number of rows the page happened to hold.
        skip: skip + pageSize,
        hasMore: result.commits.length >= pageSize,
        loading: false,
        error: null,
        ...(selectedStillVisible ? {} : { selectedHash: null, detail: null, detailHash: null, detailLoading: false }),
      })
      if (reset && commits.length > 0 && this.state.git.selectedHash === null) {
        // Select the newest commit without opening the Drawer; Enter/double
        // click then has a target.
        this.patch('git', { selectedHash: commits[0].hash })
      }
    } catch (error) {
      if (token !== this.gitRequestToken) return
      this.patch('git', { loading: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  loadMoreCommits() {
    if (this.state.git.hasMore && !this.state.git.loading) void this.loadLog(false)
  }

  /** Single click: select only. Never fires a git request or changes the Drawer. */
  selectCommit(hash) {
    if (typeof hash !== 'string' || hash === '') return
    this.patch('git', { selectedHash: hash })
  }

  /** Double click / Enter: load the commit into the right-hand Drawer. */
  async openCommitDetail(hash) {
    if (typeof hash !== 'string' || hash === '') return
    const token = ++this.gitDetailToken
    this.patch('git', { selectedHash: hash, detailHash: hash, detailLoading: true, detail: null })
    try {
      const detail = await call('git.detail', { root: this.gitRoot, hash })
      if (token !== this.gitDetailToken || this.state.git.detailHash !== hash) return
      this.patch('git', { detail, detailLoading: false })
    } catch (error) {
      if (token !== this.gitDetailToken) return
      this.patch('git', {
        detailLoading: false, detail: null,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  closeCommitDetail() {
    this.gitDetailToken += 1
    this.patch('git', { detail: null, detailHash: null, detailLoading: false })
  }

  // ── git blame ─────────────────────────────────────────────────────────
  /**
   * Annotate the open file with the commit of every line.
   *
   * The request names the tab (`path`, absolute) and, when the caller has it,
   * the project-relative `rel`. The host route works on paths relative to the
   * repository the Git window reads, so the absolute path is converted against
   * `gitRoot` instead of trusting `rel`: the two roots are independent, and a
   * file of another project would otherwise be annotated from the wrong one.
   *
   * The answer is token-guarded: a second annotate (or a closed panel) must
   * not have an older answer repaint the panel with another file's rows.
   * @param {{ path?: string, rel?: string, line?: number }} [request]
   */
  async annotateBlame(request = {}) {
    const absolute = typeof request?.path === 'string' && request.path !== ''
      ? request.path
      : (this.activeTab?.kind === 'file' ? this.activeTab.path : '')
    if (absolute === '') return
    const relative = relativePathWithin(this.gitRoot, absolute)
    const token = ++this.blameToken
    const line = Number.isInteger(request?.line) ? request.line : null
    this.set({
      blame: {
        ...emptyBlame(),
        open: true,
        path: absolute,
        line,
        loading: true,
        at: Date.now(),
      },
    })
    if (relative === null || relative === '') {
      // A file outside the repository the Git window reads has no blame: the
      // panel stays open and says so instead of annotating a foreign file.
      const message = this.t('blame.outsideRepo')
      this.patch('blame', { loading: false, error: message })
      this.toast('error', this.t('blame.failed'), message)
      return
    }
    try {
      const result = await call('git.blame', { root: this.gitRoot, path: relative })
      if (token !== this.blameToken || this.state.blame.path !== absolute) return
      this.patch('blame', {
        loading: false,
        error: null,
        lines: Array.isArray(result?.lines) ? result.lines : [],
        commits: result?.commits !== null && typeof result?.commits === 'object' ? result.commits : {},
        truncated: result?.truncated === true,
        at: Date.now(),
      })
      // The annotate column stops at the host's line limit; say so once, or a
      // long file would silently lose its lower half.
      if (result?.truncated === true) this.toast('info', this.t('blame.truncated'))
    } catch (error) {
      if (token !== this.blameToken) return
      const message = error instanceof Error ? error.message : String(error)
      this.patch('blame', { loading: false, error: message })
      this.toast('error', this.t('blame.failed'), message)
    }
  }

  /** Close the annotate column (also cancels an answer that is still in flight). */
  closeBlame() {
    this.blameToken += 1
    if (this.state.blame.open !== true && this.state.blame.path === '') return
    this.set({ blame: emptyBlame() })
  }

  /**
   * Jump to one annotated commit in the Git window.
   *
   * The commit is selected and its detail drawer is opened; a commit that the
   * drawer already shows is not fetched again, so the reader does not lose the
   * scroll position of the drawer by clicking another line of it.
   * @param {string} hash the commit of the cell
   */
  openBlameCommit(hash) {
    if (typeof hash !== 'string' || hash === '' || /^0+$/.test(hash)) return
    this.showTool('git')
    this.selectCommit(hash)
    if (this.state.git.detailHash === hash && this.state.git.detail !== null) return
    void this.openCommitDetail(hash)
  }

  /**
   * Close the blame panel when the document it annotates is off screen.
   *
   * The rows name the lines of ONE document; leaving that document with the
   * panel open would show them next to another file (and the line numbers
   * would point at the wrong code).
   * @param {string | null} activeId the tab that is active now
   */
  #syncBlameToTab(activeId) {
    if (this.state.blame.open !== true) return
    const active = this.state.tabs.find(tab => tab.id === activeId)
    const path = active?.kind === 'file' ? active.path : ''
    if (path !== this.state.blame.path) this.closeBlame()
  }

  /**
   * UI entry for branch switching: refuse a dirty worktree, then confirm.
   * `checkout` itself stays the transport call.
   */
  requestCheckout(ref) {
    if (typeof ref !== 'string' || ref === '') return
    if (ref === this.state.status.branch) return
    const dirty = (this.state.status.entries ?? []).filter(entry => entry.ignored !== true)
    if (dirty.length > 0) {
      this.toast('error', this.t('git.checkoutBlocked'), this.t('git.checkoutBlockedHint'))
      return
    }
    this.askChoice(
      this.t('git.checkout'),
      /^[0-9a-f]{7,40}$/i.test(ref) ? this.t('git.checkoutConfirm') : this.t('git.checkoutBranchConfirm'),
      [
        { key: 'cancel', label: this.t('common.cancel'), action: () => {} },
        {
          key: 'checkout', label: this.t('git.checkout'), primary: true,
          action: () => { void this.checkout(ref) },
        },
      ],
    )
  }

  async checkout(ref) {
    try {
      const result = await call('git.checkout', { root: this.gitRoot, ref })
      const activeBranch = typeof result?.branch === 'string' && result.branch !== '' ? result.branch : ref
      this.toast('success', this.t('git.branchSwitched'), activeBranch)
      const detached = /^[0-9a-f]{7,40}$/i.test(ref) && !(typeof result?.branch === 'string' && result.branch !== '')
      this.patch('git', {
        branchInitialized: true,
        filters: { ...this.state.git.filters, branch: detached ? '' : activeBranch },
        selectedHash: null,
        detail: null,
        detailHash: null,
      })
      await this.refreshStatus({ initial: true })
      void this.loadBranches()
      void this.loadLog(true)
    } catch (error) {
      this.toast('error', this.t('git.checkoutFailed'), error instanceof Error ? error.message : String(error))
    }
  }

  async revert(hash) {
    try {
      await call('git.revert', { root: this.gitRoot, hash })
      this.toast('success', this.t('git.reverted'))
      await this.refreshStatus({ initial: true })
      void this.loadLog(true)
    } catch (error) {
      this.toast('error', this.t('commit.failed'), error instanceof Error ? error.message : String(error))
    }
  }

  // ── terminal ──────────────────────────────────────────────────────────
  async refreshShells() {
    try {
      const result = await call('terminal.shells')
      this.patch('terminal', { shells: result.shells, shellsLoaded: true })
    } catch {
      this.patch('terminal', { shellsLoaded: true })
    }
  }

  /** Create one terminal session key (the view owns the socket). */
  addTerminal(options = {}) {
    const id = nextId('term')
    const shells = this.state.terminal.shells
    const preferred = this.state.settings?.terminal?.shell
    const shell = options.shellId ?? (preferred === 'auto' || preferred === undefined ? shells[0]?.id : preferred)
    const customTitle = typeof options.title === 'string' && options.title.trim() !== '' ? options.title.trim() : null
    const pendingCommand = typeof options.command === 'string' && options.command.trim() !== '' ? options.command.trim() : null
    const session = {
      key: id,
      id: undefined,
      title: customTitle ?? shells.find(item => item.id === shell)?.label ?? this.t('terminal.title'),
      titleRenamed: customTitle !== null,
      shell: shell ?? '',
      cwd: options.cwd ?? this.state.root,
      status: 'starting',
      exitCode: null,
      error: null,
      runConfigId: typeof options.runConfigId === 'string' ? options.runConfigId : null,
      pendingCommand,
      commandSeq: pendingCommand !== null ? 1 : 0,
    }
    const sessions = [...this.state.terminal.sessions, session]
    const layout = {
      ...this.state.layout,
      bottom: 'terminal',
      ...(this.state.stacked === true ? { left: null } : {}),
    }
    this.lastToolGroup = 'bottom'
    this.set({
      terminal: { ...this.state.terminal, sessions, activeKey: id },
      layout,
    })
    this.persist()
    return id
  }

  patchTerminal(key, patch) {
    const sessions = this.state.terminal.sessions.map(session => (session.key === key ? { ...session, ...patch } : session))
    this.set({ terminal: { ...this.state.terminal, sessions } })
  }

  activateTerminal(key) {
    const layout = {
      ...this.state.layout,
      bottom: 'terminal',
      ...(this.state.stacked === true ? { left: null } : {}),
    }
    this.lastToolGroup = 'bottom'
    this.set({ terminal: { ...this.state.terminal, activeKey: key }, layout })
    this.persist()
  }

  async closeTerminal(key) {
    const session = this.state.terminal.sessions.find(item => item.key === key)
    if (session === undefined) return
    const remove = () => {
      if (this.state.root !== '') {
        void call('terminal.close', { id: `${this.state.root}::${this.instanceId}::${key}` }).catch(() => {})
      } else if (session.id !== undefined) {
        void call('terminal.close', { id: session.id }).catch(() => {})
      }
      const sessions = this.state.terminal.sessions.filter(item => item.key !== key)
      const activeKey = this.state.terminal.activeKey === key ? (sessions[sessions.length - 1]?.key ?? null) : this.state.terminal.activeKey
      const layout = sessions.length === 0 ? { ...this.state.layout, bottom: null } : this.state.layout
      this.set({ terminal: { ...this.state.terminal, sessions, activeKey }, layout })
      this.persist()
    }
    // Every live or recovering state may still have a foreground command:
    // `connecting` / `degraded` / `reconnecting` must ask just like `running`.
    const liveStates = new Set(['running', 'connecting', 'degraded', 'reconnecting'])
    if (session.id !== undefined && liveStates.has(session.status)) {
      try {
        const activity = await call('terminal.activity', { id: session.id })
        if (activity.state === 'busy') {
          this.askConfirm(
            this.t('terminal.close'),
            this.t('terminal.closeRunning'),
            this.t('terminal.close'),
            remove,
            false,
          )
          return
        }
      } catch {
        // Unknown activity: closing is still allowed.
      }
    }
    remove()
  }

  closeActiveTerminal() {
    if (this.state.terminal.activeKey !== null) void this.closeTerminal(this.state.terminal.activeKey)
  }

  // ── layout ────────────────────────────────────────────────────────────
  /**
   * Record the pane's layout mode. `transition` is only true for a measured
   * width change, never the first measurement of a freshly mounted pane.
   *
   * The stacked mode should not show four docks around a narrow content area:
   * a real width transition hides whatever is open, and a fresh mount hides
   * only when both groups are already open (a single default tool stays).
   * The hidden layout is kept for Ctrl+Shift+F12.
   * @param {boolean} stacked
   * @param {{ transition?: boolean }} [options]
   */
  setStacked(stacked, options = {}) {
    const next = stacked === true
    if (this.state.stacked === next) return
    const was = this.state.stacked === true
    this.set({ stacked: next })
    if (!was && next) {
      const layout = this.state.layout
      const hasLeft = layout.left !== null && layout.left !== undefined
      const hasBottom = layout.bottom !== null && layout.bottom !== undefined
      const crowded = hasLeft && hasBottom
      if (crowded || (options.transition === true && (hasLeft || hasBottom))) {
        this.hiddenLayout = { left: layout.left ?? null, bottom: layout.bottom ?? null }
        this.set({ layout: { ...layout, left: null, bottom: null } })
      }
    }
  }

  toggleTool(tool) {
    if (tool === 'project' || tool === 'commit') {
      const next = this.state.layout.left === tool ? null : tool
      const layout = {
        ...this.state.layout,
        left: next,
        ...(next !== null && this.state.stacked === true ? { bottom: null } : {}),
      }
      this.set({ layout })
      if (next !== null) this.lastToolGroup = 'left'
      if (layout.left === 'commit') this.#focusCommitLater()
      if (layout.left === 'project') this.set({ treeFocusTick: (this.state.treeFocusTick ?? 0) + 1 })
    } else {
      const next = this.state.layout.bottom === tool ? null : tool
      if (next === 'terminal' && this.state.terminal.sessions.length === 0) {
        this.addTerminal()
        return
      }
      this.set({
        layout: {
          ...this.state.layout,
          bottom: next,
          ...(next !== null && this.state.stacked === true ? { left: null } : {}),
        },
      })
      if (next !== null) this.lastToolGroup = 'bottom'
    }
    this.persist()
  }

  showTool(tool) {
    if (tool === 'project' || tool === 'commit') {
      this.set({
        layout: {
          ...this.state.layout,
          left: tool,
          ...(this.state.stacked === true ? { bottom: null } : {}),
        },
      })
      this.lastToolGroup = 'left'
      if (tool === 'commit') this.#focusCommitLater()
      if (tool === 'project') this.set({ treeFocusTick: (this.state.treeFocusTick ?? 0) + 1 })
      this.persist()
    } else if (tool === 'terminal' && this.state.terminal.sessions.length === 0) {
      this.addTerminal()
    } else {
      this.set({
        layout: {
          ...this.state.layout,
          bottom: tool,
          ...(this.state.stacked === true ? { left: null } : {}),
        },
      })
      this.lastToolGroup = 'bottom'
      this.persist()
    }
  }

  setLayout(patch) {
    this.set({ layout: { ...this.state.layout, ...patch } })
    this.persist()
  }

  /** Hide all tool windows (Ctrl+Shift+F12); a second call restores them. */
  toggleHideAll() {
    const layout = this.state.layout
    const visible = (layout.left !== null && layout.left !== undefined)
      || (layout.bottom !== null && layout.bottom !== undefined)
    if (visible) {
      this.hiddenLayout = { left: layout.left ?? null, bottom: layout.bottom ?? null }
      this.set({ layout: { ...layout, left: null, bottom: null } })
    } else {
      const saved = this.hiddenLayout ?? { left: 'project', bottom: null }
      // The stacked layout admits one group at a time: restore the group the
      // user opened last (or the only saved one) instead of re-creating the
      // cramped four-dock arrangement.
      const restore = this.state.stacked === true
        ? (saved.left !== null && saved.left !== undefined && (this.lastToolGroup === 'left' || saved.bottom === null || saved.bottom === undefined)
            ? { left: saved.left, bottom: null }
            : { left: null, bottom: saved.bottom ?? null })
        : saved
      this.set({ layout: { ...layout, ...restore } })
    }
    this.persist()
  }

  /** Cursor position from the code editor (status bar Ln:Col). */
  setCursor(cursor) {
    const current = this.state.cursor
    if (current !== null && cursor !== null && current.line === cursor.line && current.col === cursor.col) return
    this.set({ cursor })
    const active = this.activeTab
    if (active?.kind === 'file' && Number.isInteger(cursor?.line)) {
      this.#recordNav(active.path, cursor.line, cursor.col ?? 1, true)
    }
  }

  // ── Phase 3 Git, Compare, Terminal Split & AI Diagnostics ─────────────

  /** Send an error block (terminal / pre-commit task / diff review) to the DSH chat input. */
  sendDiagnosticToChat({ title, body, path = '' }) {
    const sessionId = this.ctx.sidebarRight?.mounted?.getSnapshot?.()
    if (typeof sessionId !== 'string' || sessionId === '') {
      this.toast('error', this.t('chat.unavailable'))
      return false
    }
    const header = path !== '' ? `${title} (${formatFileMention(this.relOf(path) || path)})` : title
    const snippet = String(body ?? '').trim().slice(-6000)
    const block = `${header}\n\n\`\`\`text\n${snippet}\n\`\`\`\n`
    const ok = insertChatText(sessionId, block)
    if (ok) this.toast('success', this.t('chat.sent'))
    else this.toast('error', this.t('chat.unavailable'))
    return ok
  }

  /** Collect static error/warning diagnostics from active and recently cached editor buffers. */
  collectEditorDiagnostics() {
    const out = []
    const seen = new Set()
    const pushItem = (item) => {
      if (!item || typeof item.path !== 'string' || item.path === '') return
      const rel = (this.relOf(item.path) || item.path).replace(/\\/g, '/')
      const key = `${rel}:${item.line}:${item.message}`
      if (seen.has(key)) return
      seen.add(key)
      out.push({ ...item, path: rel })
    }
    try {
      for (const item of (this.activeEditorApi?.getDiagnostics?.() ?? [])) pushItem(item)
    } catch { /* ignore */ }
    for (const snap of this.sessionPool.sessions.values()) {
      if (Array.isArray(snap?.diagnostics)) {
        for (const item of snap.diagnostics) pushItem(item)
      }
    }
    return out
  }

  /**
   * Prepare a deterministic host review / commit-digest snapshot for the
   * checked Commit panel files (or active Changelist) and insert a concise
   * 2-line review brief into the DSH chat composer.
   */
  async sendCommitChangesToChat(mode = 'message') {
    if (this.state.commit?.preparingAi === true) return false
    const entries = this.changedEntries
    if (entries.length === 0) return false
    const sessionId = this.ctx.sidebarRight?.mounted?.getSnapshot?.()
    if (typeof sessionId !== 'string' || sessionId === '' || !hasChatInput(sessionId)) {
      this.toast('error', this.t('chat.unavailable'))
      return false
    }

    const checkedList = [...this.checkedCommitPaths]
    let targets
    if (checkedList.length > 0) {
      targets = checkedList
    } else {
      const changelists = this.state.changelists ?? { active: DEFAULT_CHANGELIST, lists: {} }
      const activeList = changelists.active ?? DEFAULT_CHANGELIST
      if (activeList !== DEFAULT_CHANGELIST) {
        const scoped = entries.filter(e => !e.untracked && changelistOf(e.path, changelists.lists) === activeList)
        targets = (scoped.length > 0 ? scoped : entries).map(e => e.path)
      } else {
        targets = entries.map(e => e.path)
      }
    }

    const purpose = mode === 'review' ? 'review' : 'commit_message'
    this.set({ commit: { ...this.state.commit, preparingAi: true } })
    try {
      const prepared = await call('review.prepare', {
        root: this.gitRoot,
        mode: 'workspace',
        purpose,
        paths: targets,
        diagnostics: this.collectEditorDiagnostics(),
      })
      if (purpose === 'review' && (Number(prepared?.reviewableCount) || 0) === 0) {
        this.toast('info', this.t('ai.reviewNoSourceChanges'))
        return false
      }
      const prompt = composeAiReviewComposerPrompt(prepared, this.t, formatTemplate)
      const ok = insertChatText(sessionId, prompt)
      if (ok) {
        const filesCount = Number(prepared?.reviewableCount) || targets.length
        const groupsCount = Math.max(1, Number(prepared?.groupCount) || 1)
        this.toast(
          'success',
          purpose === 'review'
            ? formatTemplate(this.t('ai.reviewPreparedToast'), { files: filesCount, groups: groupsCount })
            : this.t('chat.sent'),
        )
      } else {
        this.toast('error', this.t('chat.unavailable'))
      }
      return ok
    } catch (error) {
      this.toast('error', errorMessage(error))
      return false
    } finally {
      this.set({ commit: { ...this.state.commit, preparingAi: false } })
    }
  }

  /**
   * Prepare a deterministic host review snapshot for a historical commit in
   * the Git log / CommitDrawer and insert a concise 2-line review brief into Chat.
   * @param {string} hash commit SHA
   */
  async reviewCommitInChat(hash) {
    if (typeof hash !== 'string' || hash.trim() === '') return false
    if (this.state.commit?.preparingAi === true) return false
    const sessionId = this.ctx.sidebarRight?.mounted?.getSnapshot?.()
    if (typeof sessionId !== 'string' || sessionId === '' || !hasChatInput(sessionId)) {
      this.toast('error', this.t('chat.unavailable'))
      return false
    }

    this.set({ commit: { ...this.state.commit, preparingAi: true } })
    try {
      const prepared = await call('review.prepare', {
        root: this.gitRoot,
        mode: 'commit',
        purpose: 'review',
        commit: hash.trim(),
      })
      if ((Number(prepared?.reviewableCount) || 0) === 0) {
        this.toast('info', this.t('ai.reviewNoSourceChanges'))
        return false
      }
      const prompt = composeAiReviewComposerPrompt(prepared, this.t, formatTemplate)
      const ok = insertChatText(sessionId, prompt)
      if (ok) {
        this.toast(
          'success',
          formatTemplate(this.t('ai.reviewPreparedToast'), {
            files: Number(prepared?.reviewableCount) || 0,
            groups: Math.max(1, Number(prepared?.groupCount) || 1),
          }),
        )
      } else {
        this.toast('error', this.t('chat.unavailable'))
      }
      return ok
    } catch (error) {
      this.toast('error', errorMessage(error))
      return false
    } finally {
      this.set({ commit: { ...this.state.commit, preparingAi: false } })
    }
  }

  /** Compare any two files selected in the Project tree side-by-side in DiffView. */
  async compareTwoFiles(leftPath, rightPath) {
    if (typeof leftPath !== 'string' || typeof rightPath !== 'string' || leftPath === '' || rightPath === '') return
    const leftRel = this.relOf(leftPath) || baseName(leftPath)
    const rightRel = this.relOf(rightPath) || baseName(rightPath)
    try {
      const [leftDoc, rightDoc] = await Promise.all([
        call('fs.read', { root: this.state.root, path: leftPath }),
        call('fs.read', { root: this.state.root, path: rightPath }),
      ])
      if (leftDoc?.kind !== 'text' || rightDoc?.kind !== 'text') {
        this.toast('error', this.t('common.binary'))
        return
      }
      const leftLines = normalizeNewlines(leftDoc.content ?? '').split('\n')
      const rightLines = normalizeNewlines(rightDoc.content ?? '').split('\n')
      const hunkHeader = `@@ -1,${leftLines.length} +1,${rightLines.length} @@`
      const diffLines = [
        `diff --git a/${leftRel} b/${rightRel}`,
        `--- a/${leftRel}`,
        `+++ b/${rightRel}`,
        hunkHeader,
        ...leftLines.map(line => `-${line}`),
        ...rightLines.map(line => `+${line}`),
      ]
      const id = `diff:files:${leftPath}::${rightPath}`
      const tab = {
        id,
        kind: 'diff',
        readOnly: true,
        path: `${leftRel} vs ${rightRel}`,
        rel: `${baseName(leftPath)} vs ${baseName(rightPath)}`,
        name: `${baseName(leftPath)} vs ${baseName(rightPath)}`,
        preview: false,
        pinned: true,
        loading: false,
        error: null,
        scrollTop: 0,
        mode: this.state.commit.mode,
        payload: { untracked: false, diff: diffLines.join('\n') },
      }
      const others = this.state.tabs.filter(item => item.id !== id)
      this.set({ tabs: [...others, tab], activeId: id })
    } catch (error) {
      this.toast('error', this.t('common.error'), errorMessage(error))
    }
  }

  async fetchRemote() {
    if (this.state.git.fetching) return
    this.patch('git', { fetching: true })
    try {
      await call('git.fetch', { root: this.gitRoot })
      this.toast('success', this.t('git.fetched'))
      await this.refreshStatus({ initial: false, force: true })
      void this.loadBranches()
      void this.loadLog(true, { silent: true })
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
    } finally {
      this.patch('git', { fetching: false })
    }
  }

  async pull(options = {}) {
    if (this.state.git.pulling) return
    this.patch('git', { pulling: true })
    try {
      await call('git.pull', { root: this.gitRoot, rebase: options.rebase === true })
      this.toast('success', this.t('git.pulled'))
      await this.refreshStatus({ initial: false, force: true })
      void this.loadLog(true, { silent: true })
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
    } finally {
      this.patch('git', { pulling: false })
    }
  }

  async publishBranch(branchName = '') {
    this.patch('commit', { pushing: true })
    try {
      const res = await call('git.publish', { root: this.gitRoot, branch: branchName })
      this.toast('success', this.t('git.published'), res?.branch ?? branchName)
      await this.refreshStatus({ initial: false, force: true })
    } catch (error) {
      this.toast('error', this.t('commit.pushFailed'), errorMessage(error))
    } finally {
      this.patch('commit', { pushing: false })
    }
  }

  async createBranch(name, options = {}) {
    const clean = String(name ?? '').trim()
    if (clean === '') return false
    try {
      await call('git.branch-create', {
        root: this.gitRoot,
        name: clean,
        startPoint: options.startPoint ?? '',
        checkout: options.checkout !== false,
      })
      this.toast('success', this.t('git.branchCreated'), clean)
      await this.refreshStatus({ initial: true })
      void this.loadBranches()
      void this.loadLog(true)
      return true
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
      return false
    }
  }

  async deleteBranch(name, options = {}) {
    const clean = String(name ?? '').trim()
    if (clean === '') return false
    try {
      await call('git.branch-delete', { root: this.gitRoot, name: clean, force: options.force === true })
      this.toast('success', this.t('git.branchDeleted'), clean)
      void this.loadBranches()
      void this.loadLog(true, { silent: true })
      return true
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
      return false
    }
  }

  async loadStashes() {
    if (this.state.status?.isRepo !== true && this.gitRoot === '') return []
    try {
      const res = await call('git.stash-list', { root: this.gitRoot })
      const stashes = Array.isArray(res?.stashes) ? res.stashes : []
      this.patch('git', { stashes })
      return stashes
    } catch {
      return []
    }
  }

  async stashPush(message = '') {
    this.patch('git', { stashing: true })
    try {
      await call('git.stash-push', { root: this.gitRoot, message, includeUntracked: true })
      this.toast('success', this.t('git.stashed'))
      await this.refreshStatus({ initial: false, force: true })
      await this.loadStashes()
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
    } finally {
      this.patch('git', { stashing: false })
    }
  }

  async stashApply(index = 0, pop = false) {
    try {
      await call('git.stash-apply', { root: this.gitRoot, index, pop })
      this.toast('success', pop ? this.t('git.stashPopped') : this.t('git.stashApplied'))
      await this.refreshStatus({ initial: false, force: true })
      await this.loadStashes()
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
    }
  }

  async stashDrop(index = 0) {
    try {
      await call('git.stash-drop', { root: this.gitRoot, index })
      this.toast('success', this.t('git.stashDropped'))
      await this.loadStashes()
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
    }
  }

  async cherryPick(hash) {
    try {
      await call('git.cherry-pick', { root: this.gitRoot, hash })
      this.toast('success', this.t('git.cherryPicked'), String(hash).slice(0, 7))
      await this.refreshStatus({ initial: false, force: true })
      void this.loadLog(true)
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
      await this.refreshStatus({ initial: false, force: true })
    }
  }

  /** Open the 3-way conflict resolver tab for an unmerged path. */
  async openConflictResolver(relPath) {
    if (typeof relPath !== 'string' || relPath === '') return
    const id = `conflict:${relPath}`
    const existing = this.state.tabs.find(t => t.id === id)
    if (existing !== undefined) {
      this.set({ activeId: id })
    } else {
      const tab = {
        id,
        kind: 'conflict',
        path: joinPath(this.gitRoot, relPath),
        rel: relPath,
        name: baseName(relPath),
        preview: false,
        pinned: true,
        loading: true,
        error: null,
        payload: null,
      }
      this.set({ tabs: [...this.state.tabs, tab], activeId: id })
    }
    try {
      const sides = await call('git.merge-sides', { root: this.gitRoot, path: relPath })
      this.#updateTab(id, { loading: false, error: null, payload: sides })
    } catch (error) {
      this.#updateTab(id, { loading: false, error: errorMessage(error) })
    }
  }

  /** Save resolved conflict content and stage the file to mark conflict resolved. */
  async resolveConflictFile(relPath, resolvedContent, encoding = 'utf-8') {
    const absPath = joinPath(this.gitRoot, relPath)
    try {
      await call('fs.write', { root: this.gitRoot, path: absPath, content: resolvedContent, encoding })
      await call('git.stage', { root: this.gitRoot, paths: [relPath] })
      this.toast('success', this.t('git.conflictResolved'), baseName(relPath))
      this.closeTab(`conflict:${relPath}`, { force: true })
      await this.refreshStatus({ initial: false, force: true })
    } catch (error) {
      this.toast('error', this.t('commit.failed'), errorMessage(error))
    }
  }

  /** Toggle a side-by-side split terminal inside the Terminal tool window. */
  toggleTerminalSplit(secondKey = null) {
    const sessions = this.state.terminal.sessions ?? []
    const activeKey = this.state.terminal.activeKey
    const currentSplit = this.state.terminal.splitKey ?? null
    if (currentSplit !== null && secondKey === null) {
      this.patch('terminal', { splitKey: null })
      return
    }
    let target = secondKey
    if (target === null) {
      const other = sessions.find(s => s.key !== activeKey)
      target = other !== undefined ? other.key : this.addTerminal()
    }
    if (target !== activeKey) {
      this.patch('terminal', { activeKey: activeKey ?? sessions[0]?.key ?? null, splitKey: target })
    }
  }

  /** Toggle the captured IDE pane's presentation, preserving the browser window. */
  toggleFullscreen(element) {
    const sidebar = this.ctx.sidebarRight
    if (sidebar === undefined) return false
    const target = sidebar.commandTarget(element)
    if (target === undefined) return false
    sidebar.toggleFullscreen(target)
    return true
  }

  #focusCommitLater() {
    // The Commit panel focuses its textarea when this counter changes.
    this.patch('commit', { focusTick: (this.state.commit.focusTick ?? 0) + 1 })
  }

  focusCommit() {
    this.set({
      layout: {
        ...this.state.layout,
        left: 'commit',
        ...(this.state.stacked === true ? { bottom: null } : {}),
      },
    })
    this.lastToolGroup = 'left'
    this.#focusCommitLater()
    this.persist()
  }

  // ── settings ──────────────────────────────────────────────────────────
  async updateSettings(patch) {
    try {
      const result = await call('settings.update', { patch })
      const before = this.state.settings?.project?.showIgnored === true
      const after = result.value?.project?.showIgnored === true
      const hiddenBefore = this.state.settings?.project?.showHidden !== false
      const hiddenAfter = result.value?.project?.showHidden !== false
      this.set({ settings: result.value })
      // The host always asks git for the ignored entries; the setting only
      // decides whether they are shown. The status therefore has to be
      // re-read as soon as the toggle changed.
      if (before !== after) void this.refreshStatus({ silent: true, force: true })
      if (hiddenBefore !== hiddenAfter && this.state.root !== '') {
        for (const dir of [...this.state.dirs.keys()]) {
          void this.loadDir(dir, { force: true })
        }
      }
    } catch (error) {
      this.toast('error', this.t('commit.failed'), error instanceof Error ? error.message : String(error))
    }
  }

  openRootPicker() {
    this.set({ rootPicker: true })
  }

  closeRootPicker() {
    this.set({ rootPicker: false })
  }

  async addWorkspace(path) {
    try {
      const workspace = await call('workspace.add', { path })
      const items = this.state.workspaces.some(item => item.path === workspace.path)
        ? this.state.workspaces
        : [...this.state.workspaces, workspace]
      this.set({ workspaces: items, rootPicker: false })
      await this.setRoot(workspace.path)
    } catch (error) {
      this.toast('error', this.t('project.openWorkspace'), error instanceof Error ? error.message : String(error))
    }
  }

  /** Human summary for the status bar. */
  summary() {
    const status = this.state.status
    if (status.isRepo !== true) return { branch: undefined, changes: 0, ahead: undefined, behind: undefined }
    return {
      branch: status.branch,
      changes: (status.entries ?? []).filter(entry => entry.ignored !== true).length,
      ahead: status.ahead,
      behind: status.behind,
    }
  }
}
