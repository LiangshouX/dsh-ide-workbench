/**
 * Pure document statistics, path helpers, Git status comparison and initial
 * workbench state factory extracted from `store.js`.
 */
import { isMarkdownFile } from './file-types.js'

let sequence = 0

/** A process-local id for transient UI keys. */
export function nextId(prefix = 'id') {
  sequence += 1
  return `${prefix}-${sequence}`
}

/** Coarse file kind used for the welcome screen and icons. */
export function extOf(name) {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

/** Whether a file opens in the rendered Markdown view by default. */
export function isMarkdownPath(path) {
  return isMarkdownFile(path)
}

/** Parent directory path (both separators). */
export function parentPath(path) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index <= 0 ? path : path.slice(0, index)
}

/** Join a workspace-relative path to an absolute root using the root's own separator. */
export function joinPath(root, rel) {
  const separator = root.includes('\\') ? '\\' : '/'
  return `${root.replace(/[\\/]$/, '')}${separator}${String(rel).split('/').join(separator)}`
}

/** Human-readable message of any thrown value. */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a thrown value is the abort of a request the user cancelled.
 * @param {unknown} error the thrown value
 * @returns {boolean}
 */
export function isAborted(error) {
  if (error === null || error === undefined) return false
  const name = error.name
  if (name === 'AbortError') return true
  const code = error.code
  return code === 'cancelled' || code === 'ABORT_ERR'
}

/**
 * Whether two git status snapshots say the same thing (PRD-v5 §7.2 PERF-01).
 * @param {any} previous
 * @param {any} next
 * @returns {boolean}
 */
export function sameGitStatus(previous, next) {
  if (previous === null || typeof previous !== 'object') return false
  if (next === null || typeof next !== 'object') return false
  if (previous.isRepo !== next.isRepo) return false
  if (previous.branch !== next.branch) return false
  if (previous.detached !== next.detached) return false
  if (previous.oid !== next.oid) return false
  if (previous.upstream !== next.upstream) return false
  if (previous.ahead !== next.ahead) return false
  if (previous.behind !== next.behind) return false
  if (previous.truncated !== next.truncated) return false
  if (previous.entryLimit !== next.entryLimit) return false
  if (previous.root !== next.root) return false
  const left = Array.isArray(previous.entries) ? previous.entries : []
  const right = Array.isArray(next.entries) ? next.entries : []
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const before = left[index]
    const after = right[index]
    if (before.path !== after.path) return false
    if (before.xy !== after.xy) return false
    if (before.staged !== after.staged) return false
    if (before.unstaged !== after.unstaged) return false
    if (before.untracked !== after.untracked) return false
    if (before.conflict !== after.conflict) return false
    if (before.ignored !== after.ignored) return false
    if (before.ignoredDir !== after.ignoredDir) return false
    if (before.stagedLines !== after.stagedLines) return false
    if (before.unstagedLines !== after.unstagedLines) return false
  }
  return true
}

/**
 * Whether one link path is a plain relative path (no leading slash at all).
 * @param {unknown} path
 * @returns {boolean}
 */
export function isPlainRelativeLinkPath(path) {
  if (typeof path !== 'string' || path === '') return false
  return !path.replace(/\\/g, '/').startsWith('/')
}

/**
 * Editor buffers are CRLF-agnostic: CodeMirror always hands back `\n`, while a
 * CRLF file on disk reads back as `\r\n`.
 */
export function normalizeNewlines(text) {
  return typeof text === 'string' ? text.replace(/\r\n/g, '\n') : text
}

const COUNTED_EXTENSIONS = /\.(md|markdown|mdx|txt)$/i
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const WORD_CHARACTER = /[\p{L}\p{N}]/u

/**
 * Count the words of one plain text — 口径 B (A1).
 * @param {string} text
 * @returns {number}
 */
export function countWords(text) {
  if (typeof text !== 'string' || text === '') return 0
  let cjk = 0
  const rest = text.replace(CJK_RUN, run => {
    cjk += [...run].length
    return ' '
  })
  let words = 0
  for (const token of rest.split(/\s+/)) {
    if (token === '') continue
    if (WORD_CHARACTER.test(token)) words += 1
  }
  return cjk + words
}

/**
 * The numbers the status bar shows for one document (A1).
 * @param {string} path
 * @param {string|null} content
 * @param {boolean} [truncated]
 * @returns {{ lines: number|undefined, words: number|undefined }}
 */
export function documentStats(path, content, truncated = false) {
  if (typeof content !== 'string') return { lines: undefined, words: undefined }
  let lines = 1
  for (let at = content.indexOf('\n'); at !== -1; at = content.indexOf('\n', at + 1)) lines += 1
  const words = truncated !== true && COUNTED_EXTENSIONS.test(String(path ?? ''))
    ? countWords(content)
    : undefined
  return { lines, words }
}

/**
 * The segments of one project-root-relative path, or `null` when illegal (R5).
 * @param {unknown} path
 * @returns {string[]|null}
 */
export function relativeSegments(path) {
  if (typeof path !== 'string') return null
  const value = path.trim().replace(/\\/g, '/')
  if (value === '') return null
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null
  }
  return segments
}

/**
 * The empty state of the Git Blame panel.
 */
export function emptyBlame() {
  return {
    open: false,
    path: '',
    line: null,
    loading: false,
    error: null,
    lines: [],
    commits: {},
    truncated: false,
    at: 0,
  }
}

/** The initial state, also the shape persisted UI is merged into. */
export function initialState() {
  return {
    phase: 'booting',
    active: false,
    error: null,
    fatal: null,
    workspaceRoot: '',
    root: '',
    gitRepoRoot: '',
    gitRepos: [],
    projects: [],
    projectPicker: false,
    home: '',
    workspaces: [],
    settings: null,
    status: { isRepo: false, entries: [], branch: undefined, detached: false, ahead: undefined, behind: undefined, root: null },
    statusError: null,
    statusAt: 0,
    statusStale: false,
    layout: { left: 'project', leftWidth: 300, bottom: null, bottomHeight: 270, gitDrawerWidth: 420 },
    stacked: false,
    dirs: new Map(),
    expanded: new Set(),
    selectedPath: '',
    selectedPaths: new Set(),
    anchorPath: '',
    clipboard: null,
    pasteBusy: false,
    filter: '',
    filterMode: 'tree',
    fileIndex: [],
    fileIndexRoot: '',
    fileIndexLoading: false,
    fileIndexError: null,
    quickOpen: false,
    quickOpenQuery: '',
    quickOpenIndex: 0,
    quickOpenTab: 'files',
    workspaceSymbols: [],
    workspaceSymbolsLoading: false,
    recentFiles: [],
    recentPopup: { open: false, editedOnly: false },
    structurePopup: { open: false },
    historyPopup: { open: false, path: '', rel: '', loading: false, entries: [], selectedId: null, detail: null, restoring: false },
    runPopup: { open: false },
    scratchPopup: { open: false, loading: false, items: [] },
    runDiscovery: { projects: [], configs: [], selectedId: '', pinned: false, loading: false },
    tabs: [],
    activeId: null,
    search: {
      query: '',
      caseSensitive: false,
      wholeWord: false,
      regexp: false,
      include: '',
      exclude: '',
      replaceMode: false,
      replacing: false,
      textMatch: false,
      loading: false,
      error: null,
      results: [],
      tookMs: 0,
      truncated: false,
      token: 0,
    },
    searchPopup: { open: false, index: 0, generation: 0 },
    commit: {
      subTab: 'commit',
      shelves: [],
      message: '',
      amend: false,
      messages: [],
      messagesLoading: false,
      committing: false,
      pushing: false,
      error: null,
      lastTaskFailure: null,
      mode: 'side',
      checked: new Set(),
      unchecked: new Set(),
      buckets: {},
      pendingStage: new Set(),
      selectedPath: '',
      tasks: { tests: false, optimize: false, cleanup: false },
    },
    git: {
      commits: [],
      skip: 0,
      hasMore: true,
      loading: false,
      fetching: false,
      pulling: false,
      stashing: false,
      stashes: [],
      error: null,
      filters: { branch: '', author: '', query: '', path: '', since: '' },
      branches: [],
      remoteBranches: [],
      branchInitialized: false,
      selectedHash: null,
      compare: [],
      detail: null,
      detailHash: null,
      detailLoading: false,
    },
    terminal: {
      sessions: [],
      activeKey: null,
      splitKey: null,
      shells: [],
      shellsLoaded: false,
    },
    nav: {
      canBack: false,
      canForward: false,
      splitTabId: null,
    },
    followAgent: false,
    settingsOpen: false,
    blame: emptyBlame(),
    rootPicker: false,
    confirm: null,
    toast: null,
    cursor: null,
    treeFocusTick: 0,
    localeTick: 0,
  }
}
