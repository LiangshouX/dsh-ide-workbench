/**
 * The workbench's LSP workspace (PRD-v5 §3.4 / LSP-03 / LSP-04).
 *
 * `@codemirror/lsp-client` asks the host of the editor for five things, and
 * this class is that host. The default workspace of the library only knows
 * about files that have an editor, and it reads the editor's document - but
 * the workbench has a second source of truth: the tab draft. A user who
 * types a new symbol and does not save it must still see that symbol in the
 * completion list and in the reference list, so the *draft* is what the
 * language server has to see, never the file on disk (PRD risk #7).
 *
 * The other half of the job is the fence, and there are two of them:
 *
 *   - **The fence of the workbench** is the workspace root. A language server
 *     may answer with a path outside of it. Such a path is never opened and
 *     never read; `displayFile` returns `null` and the user gets a toast.
 *   - **The fence of the server** is the *scope root* of the project
 *     (PRD-v5 §4.2): the language server builds its program for that
 *     directory, so a document outside of it is never announced to it - the
 *     server only knows the documents of its project and complains about the
 *     others.
 *
 * The two fences are not the same: the workbench may still open and show
 * every file of the workspace, even one the server knows nothing about.
 *
 * A third job was added later (PRD-v5 §3.2, USAGE-01): the library asks the
 * workspace for the file of *every* reference it got, and its own answer
 * only knows the files that have an editor. Every reference in a file that
 * is not open was therefore dropped, and "find usages" was almost always
 * empty. `requestFile` reads those files from the disk (through the contract
 * of the core, so the fence of the host applies) and answers with a document
 * that has no editor - no tab is opened for it.
 *
 * Dependencies on the store (kept defensive so the module can be unit tested
 * with a small fake):
 *
 * - `store.state.root` - the current project root, the fence of the workspace.
 * - `store.state.documents` - the documents the core reports; one entry
 *   carries `uri`, `absolutePath`, `languageId`, `content` (the draft of an
 *   unsaved file) and `dirty`.
 * - `store.readFile(path)` - reads a file through the contract of the core.
 * - `store.openFile(path, options)` - shows a file in the editor of the core.
 * - `store.toast(kind, text, detail)` - the transient notification.
 * - `store.t(key)` - the translation helper.
 */
import { ChangeSet, Text } from '@codemirror/state'
import { lspLibrary } from './lsp-lib.js'
import { languageIdForPath, pathOfFileUri } from './lsp-uri.js'
import { isPathWithin, normalizeScopePath } from './workspace-scope.js'

/** How long `displayFile` waits for the editor of a freshly opened file. */
const VIEW_WAIT_MS = 5000

/**
 * How many files the workspace keeps in the request cache.
 *
 * One "find usages" can touch dozens of files, and every one of them has to
 * be read from the disk. The cache holds the files of the current find
 * cycle, so a file with many hits is read only once; the cap keeps the
 * memory of a huge project bounded.
 */
const REQUEST_CACHE_LIMIT = 64

/**
 * Split a text into lines, keeping the line break at the end of each line.
 * @param {string} text the text
 * @returns {string[]} the lines
 */
function splitLines(text) {
  const lines = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines.push(text.slice(start, index + 1))
      start = index + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

/**
 * The character offset of every line start.
 * @param {string[]} lines the lines
 * @returns {number[]} the offsets, one longer than the line list
 */
function lineOffsets(lines) {
  const offsets = [0]
  let total = 0
  for (const line of lines) {
    total += line.length
    offsets.push(total)
  }
  return offsets
}

/**
 * The longest common subsequence of two line lists, as index pairs.
 * @param {string[]} a the first list
 * @param {string[]} b the second list
 * @returns {Array<[number, number]> | null} the pairs, or `null` when the
 *   inputs are too large for the quadratic table
 */
function lcsMatches(a, b) {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) return []
  // A quadratic table over huge files would cost more than it saves; the
  // caller falls back to one wide replacement in that case.
  if (n * m > 250000) return null
  const width = m + 1
  const table = new Int32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j]
        ? table[(i + 1) * width + (j + 1)] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)])
    }
  }
  const matches = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      matches.push([i, j])
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      i += 1
    } else {
      j += 1
    }
  }
  return matches
}

/**
 * One replacement of a region, reduced to its common prefix and suffix.
 *
 * The reduction matters twice: the server receives a small range update
 * instead of a whole-line rewrite, and the position mapping of the library
 * (PRD §3.5) can still map an old position onto the new document.
 * @param {number} from the offset of the region in the old document
 * @param {string} oldText the old text of the region
 * @param {string} newText the new text of the region
 * @returns {{from: number, to: number, insert: string}} the change
 */
function regionChange(from, oldText, newText) {
  let prefix = 0
  const maxPrefix = Math.min(oldText.length, newText.length)
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix += 1
  let suffix = 0
  const maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix)
  while (suffix < maxSuffix && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix += 1
  return {
    from: from + prefix,
    to: from + prefix + (oldText.length - suffix - prefix),
    insert: newText.slice(prefix, newText.length - suffix),
  }
}

/**
 * The incremental change set that turns one text into another.
 *
 * The comparison is line based, so two edits in two places produce two
 * changes instead of one rewrite of everything between them. Inside a
 * changed region the change is reduced to its common prefix and suffix, so
 * the language server receives a small range update - and the position
 * mapping of the library stays exact.
 * @param {string} previous the text before the edit
 * @param {string} next the text after the edit
 * @returns {import('@codemirror/state').ChangeSet} the change set
 */
export function computeChanges(previous, next) {
  if (previous === next) return ChangeSet.empty(previous.length)
  if (previous === '') return ChangeSet.of([{ from: 0, to: 0, insert: next }], 0)
  if (next === '') return ChangeSet.of([{ from: 0, to: previous.length, insert: '' }], previous.length)
  const before = splitLines(previous)
  const after = splitLines(next)

  // Fast O(N) common prefix & suffix line trimming: single-line and single-block
  // edits (99.9% of typing/pasting, even in 20,000-line files) bypass quadratic
  // Int32Array LCS table allocation completely while keeping multi-region edits exact.
  let top = 0
  const maxTop = Math.min(before.length, after.length)
  while (top < maxTop && before[top] === after[top]) top += 1

  let bottom = 0
  const maxBottom = Math.min(before.length - top, after.length - top)
  while (bottom < maxBottom && before[before.length - 1 - bottom] === after[after.length - 1 - bottom]) {
    bottom += 1
  }

  const beforeEnd = before.length - bottom
  const afterEnd = after.length - bottom
  const midBefore = before.slice(top, beforeEnd)
  const midAfter = after.slice(top, afterEnd)

  let topOffset = 0
  for (let i = 0; i < top; i += 1) topOffset += before[i].length

  if (midBefore.length <= 1 || midAfter.length <= 1) {
    const oldText = midBefore.join('')
    const newText = midAfter.join('')
    if (oldText === newText) return ChangeSet.empty(previous.length)
    return ChangeSet.of([regionChange(topOffset, oldText, newText)], previous.length)
  }

  const offsets = lineOffsets(midBefore).map(off => off + topOffset)
  const matches = lcsMatches(midBefore, midAfter)
  if (matches === null) {
    return ChangeSet.of([regionChange(topOffset, midBefore.join(''), midAfter.join(''))], previous.length)
  }
  const specs = []
  let beforeIndex = 0
  let afterIndex = 0
  const pushRegion = (toLine, toAfterLine) => {
    const oldText = midBefore.slice(beforeIndex, toLine).join('')
    const newText = midAfter.slice(afterIndex, toAfterLine).join('')
    if (oldText === newText) return
    specs.push(regionChange(offsets[beforeIndex], oldText, newText))
  }
  for (const [matchBefore, matchAfter] of matches) {
    if (matchBefore > beforeIndex || matchAfter > afterIndex) {
      pushRegion(matchBefore, matchAfter)
    }
    beforeIndex = matchBefore + 1
    afterIndex = matchAfter + 1
  }
  if (beforeIndex < midBefore.length || afterIndex < midAfter.length) {
    pushRegion(midBefore.length, midAfter.length)
  }
  return ChangeSet.of(specs, previous.length)
}

/**
 * The `Text` of one document.
 *
 * `Text.of` takes the *lines* of a document, not the document itself - a
 * string with line breaks in it would become one very long line, and every
 * position of the protocol would be wrong.
 * @param {string} content the content of the document
 * @returns {import('@codemirror/state').Text} the text
 */
function textOf(content) {
  return Text.of(String(content ?? '').split('\n'))
}

/**
 * The workbench workspace of the LSP client.
 *
 * It maps the workbench tabs onto the documents of the language server and
 * enforces the workspace fence.
 */
/**
 * The class of the workspace, built on demand.
 *
 * The base class comes from `@codemirror/lsp-client`, whose own module body
 * touches `@codemirror/state` - and that package is aliased to the Proxy
 * shim of this plugin. Reading the base class while the module is
 * evaluated would therefore throw in a plugin that is installed alone
 * (DEG-01), so the class is built when the first workspace is really
 * needed - long after the core bound the runtime.
 * @returns {any} the class of the workspace
 */
function workspaceClass() {
  if (workspaceClass.value === null) {
    // The library of the language-server client is loaded lazily (see
    // `lsp-lib.js`): its own module body needs the CodeMirror runtime of the
    // core, so it may only be read when the core is there.
    const library = lspLibrary()
    if (library === null) {
      throw new Error('The language-server client library is not loaded yet - the IDE workbench plugin is not installed.')
    }
    workspaceClass.value = class WorkbenchWorkspace extends library.Workspace {
    /**
     * @param {import('@codemirror/lsp-client').LSPClient} client the client
     * @param {any} store the workbench store
     * @param {{viewRegistry?: {waitForEditorView?: (uri: string, timeoutMs?: number) => Promise<any>}}} [options]
     */
    constructor(client, store, options = {}) {
      super(client)
      this.store = store
      this.options = options
      this.viewRegistry = options.viewRegistry ?? null
      /** @type {Array<any>} the documents the server knows about */
      this.files = []
      /** @type {Map<string, any>} the files that were read for the references */
      this.requestCache = new Map()
      /** True once the current `client.initializing` handshake resolved at least once. */
      this.hasCompletedHandshake = false
    }

    /**
     * The document of one absolute path, when the core reported it.
     *
     * The paths are compared in their normalized form: the core spells a
     * path with the separator of the project root, while the LSP URI always
     * uses slashes - and on Windows the case does not matter either.
     * @param {string} absolute the absolute path
     * @returns {any} the document, or `undefined`
     */
    tabFor(absolute) {
      const documents = this.store?.state?.documents
      if (!Array.isArray(documents)) return undefined
      const wanted = normalizeScopePath(absolute)
      if (wanted === '') return undefined
      return documents.find(document => {
        if (typeof document?.absolutePath !== 'string') return false
        return normalizeScopePath(document.absolutePath) === wanted
      })
    }

    /**
     * The current content of one document.
     *
     * The editor is the freshest source: the user may have typed a character
     * that the core has not broadcast yet. When no editor is available the
     * document of the core is used, and there the DRAFT wins over the file on
     * the disk - an unsaved symbol must be visible to the language server.
     * @param {string} uri the document URI
     * @param {any} [view] the editor, when there is one
     * @returns {string} the content
     */
    contentOf(uri, view = null) {
      if (view !== null && view !== undefined && typeof view.state?.doc?.toString === 'function') {
        return view.state.doc.toString()
      }
      const absolute = pathOfFileUri(uri)
      if (absolute === null) return ''
      const document = this.tabFor(absolute)
      if (document === undefined) return ''
      return typeof document.content === 'string' ? document.content : ''
    }

    /**
     * The editor that shows one document, when the workbench has one.
     * @param {string} uri the document URI
     * @returns {any} the editor, or `null`
     */
    viewOf(uri) {
      const file = this.getFile(uri)
      if (file !== null && file !== undefined) {
        const view = file.getView()
        if (view !== null && view !== undefined) return view
      }
      if (this.viewRegistry !== null && typeof this.viewRegistry.get === 'function') {
        const view = this.viewRegistry.get(uri)
        if (view !== null && view !== undefined) return view
      }
      return null
    }

    /**
     * Open one document with the server.
     *
     * The content that is announced is the editor buffer (the draft), never the
     * file on disk.
     *
     * A document outside the scope is *not* announced: the language server only
     * knows the documents of the project it builds its program for and complains
     * about the others ("Unexpected resource …"), and that complaint reaches the
     * workbench as a fake error (review S8). The file itself stays known to the
     * editor - the tab needs it - it is only kept away from the server.
     * @param {string} uri the document URI
     * @param {string} languageId the LSP language id
     * @param {any} view the editor
     */
    openFile(uri, languageId, view) {
      const existing = this.getFile(uri)
      if (existing !== null && existing !== undefined) {
        existing.languageId = languageId
        existing.view = view
        return
      }
      const content = this.contentOf(uri, view)
      const file = {
        uri,
        languageId,
        version: 1,
        doc: textOf(content),
        view,
        /** Whether the server was told about this document. */
        announced: false,
        /** @returns {any} the editor that shows this document */
        getView() {
          return this.view ?? null
        },
      }
      this.files.push(file)
      // The fence of the *server*: the language server is scoped to the scope
      // root of the project, and a URI that is not a file path cannot belong to
      // it.
      const absolute = pathOfFileUri(uri)
      if (absolute === null || !this.insideScope(absolute)) return
      // The library drops a notification that is sent without a transport: a
      // client that is not connected yet knows nothing about the document. The
      // document is announced when the connection arrives (`connected()`).
      if (this.client.connected === false) return
      file.announced = true
      this.trackHandshakeCompletion()
      this.client.didOpen(file)
    }

    trackHandshakeCompletion() {
      const init = this.client?.initializing
      if (init && typeof init.then === 'function') {
        init.then(
          () => { if (this.client?.initializing === init) this.hasCompletedHandshake = true },
          () => {},
        )
      } else {
        this.hasCompletedHandshake = true
      }
    }

    /**
     * The file of one URI, whether or not it is open in an editor.
     *
     * The library's own answer only knows the files that have an editor, and
     * `findReferences` drops every reference whose file is not in that list -
     * which is why the usages of a symbol, which usually live in other files,
     * were almost never shown. This method reads the missing files from the
     * disk instead.
     *
     * Three rules keep the method harmless:
     *
     * 1. **No tab is opened.** The file is only needed to render the context
     *    of a reference row; opening it would turn one search into a batch of
     *    opened files.
     * 2. **The fence holds.** A path outside the workspace is not read and
     *    does not even produce a toast - one search may touch dozens of files,
     *    and dozens of toasts would bury the panel.
     * 3. **The file is cached.** One search reads the same file again for
     *    every reference in it.
     * @param {string} uri the document URI
     * @returns {Promise<any>} the file, or `null` when it cannot be read
     */
    async requestFile(uri) {
      const existing = this.getFile(uri)
      if (existing !== null && existing !== undefined) return existing
      const cached = this.requestCache.get(uri)
      if (cached !== undefined) return cached
      const absolute = pathOfFileUri(uri)
      if (absolute === null) return null
      if (!this.insideRoot(absolute)) return null
      const content = await this.readFileContent(absolute)
      if (content === null) return null
      const file = {
        uri,
        languageId: languageIdForPath(absolute),
        version: 1,
        doc: textOf(content),
        /** The file is only read, never announced to the server. */
        announced: false,
        /** @returns {any} the editor - there is none, the file is only read */
        getView() {
          return null
        },
      }
      this.rememberRequest(file)
      return file
    }

    /**
     * The content of one file on disk, read through the contract.
     *
     * The contract of the core resolves the path inside the project root, so
     * the fence of the core applies a second time - the plugin never builds a
     * path of its own.
     * @param {string} absolute the absolute path
     * @returns {Promise<string | null>} the content, or `null` when the file
     *   cannot be read
     */
    async readFileContent(absolute) {
      const store = this.store
      if (store === null || store === undefined) return null
      // A store that cannot read (a test double) falls back to nothing: the
      // panel then shows the hits it has, without the context.
      if (typeof store.readFile !== 'function') return null
      try {
        const content = await store.readFile(absolute)
        return typeof content === 'string' ? content : null
      } catch (error) {
        console.warn('[lsp] the file could not be read:', absolute, error instanceof Error ? error.message : error)
        return null
      }
    }

    /**
     * Remember one requested file, dropping the oldest one when the cache is
     * full.
     * @param {any} file the file
     */
    rememberRequest(file) {
      this.requestCache.set(file.uri, file)
      while (this.requestCache.size > REQUEST_CACHE_LIMIT) {
        const oldest = this.requestCache.keys().next()
        if (oldest.done === true) break
        this.requestCache.delete(oldest.value)
      }
    }

    /**
     * Forget the files that were read for the last find cycle.
     *
     * The session calls this when a new reference request starts, so that
     * every search reads the files of the project as they are *now*.
     */
    clearRequestCache() {
      this.requestCache.clear()
    }

    /**
     * The document of one URI, when the workspace knows it.
     *
     * The library maps the positions of a reference with the workspace
     * mapping it created when the search started; that mapping only knows the
     * documents that were open at that moment. This method gives the mapping
     * the document of a file that was read for the panel.
     * @param {string} uri the document URI
     * @returns {any} the document, or `null` when the URI is unknown
     */
    documentFor(uri) {
      const open = this.getFile(uri)
      if (open !== null && open !== undefined) return open.doc ?? null
      const requested = this.requestCache.get(uri)
      if (requested !== undefined) return requested.doc ?? null
      return null
    }

    /**
     * Push the pending edits of every open document to the server.
     *
     * Only the documents that actually changed are reported, and the change is
     * incremental. A document that was never announced to the server (a file
     * outside the project) is kept up to date locally, but it is not reported:
     * the server does not know it and would complain about an unknown
     * document.
     * @returns {Array<any>} the updates
     */
    syncFiles() {
      const updates = []
      for (const file of this.files) {
        const view = file.getView()
        const next = this.contentOf(file.uri, view)
        const previous = file.doc.toString()
        if (next === previous) continue
        const changes = computeChanges(previous, next)
        const prevDoc = file.doc
        file.doc = textOf(next)
        file.version += 1
        if (file.announced !== true) continue
        updates.push({ file, prevDoc, changes })
      }
      return updates
    }

    /**
     * Whether one path is inside the current project.
     *
     * The fence of the *workbench*: the project is the workspace root, and the
     * workbench may open and show every file of it.
     * @param {string} absolute the absolute path
     * @returns {boolean} true when the path may be opened
     */
    insideRoot(absolute) {
      const root = this.store?.state?.root
      if (typeof root !== 'string' || root === '') return false
      return isPathWithin(root, absolute)
    }

    /**
     * Whether one path is inside the scope of the language server.
     *
     * The server is scoped to the *scope root* of the project (PRD-v5 §4.2):
     * it builds its program for that directory, and a document outside of it is
     * not part of the project. Such a document is never announced - the server
     * would answer with a complaint ("not part of the workspace") that the
     * workbench would have to swallow.
     *
     * The scope root comes from the store, which mirrors what the host reports.
     * Without one the workspace root is the scope: the server knows the whole
     * workspace then, and every document of it may be announced.
     *
     * The workbench itself is *not* fenced by the scope: the workbench may
     * still open and show every file of the workspace - the scope is a fact
     * about the server, not about the files.
     * @param {string} absolute the absolute path
     * @returns {boolean} true when the server may know the file
     */
    insideScope(absolute) {
      const explicitScope = this.options?.scopeRoot
      const scope = typeof explicitScope === 'string' && explicitScope !== ''
        ? explicitScope
        : this.store?.state?.lsp?.scopeRoot
      const root = typeof scope === 'string' && scope !== '' ? scope : this.store?.state?.root
      if (typeof root !== 'string' || root === '') return false
      return isPathWithin(root, absolute)
    }

    /**
     * Tell the user that a path is outside the project.
     * @param {string} absolute the absolute path
     */
    notifyOutside(absolute) {
      const store = this.store
      if (store === null || store === undefined) return
      const text = typeof store.t === 'function' ? store.t('lsp.outsideProject') : 'lsp.outsideProject'
      if (typeof store.toast === 'function') {
        try {
          store.toast('error', text, absolute)
        } catch {
          /* a broken toast must not break the jump */
        }
      }
    }

    /**
     * Show another document to the user.
     *
     * A path outside the workspace is refused: it is neither opened nor read.
     * The scope of the language server does not narrow this: a file of the
     * workspace that the server knows nothing about may still be shown - the
     * server mentioned it, and the user has to see it.
     * @param {string} uri the document URI
     * @returns {Promise<any>} the editor, or `null` when it cannot be shown
     */
    async displayFile(uri) {
      const absolute = pathOfFileUri(uri)
      if (absolute === null) return null
      if (!this.insideRoot(absolute)) {
        this.notifyOutside(absolute)
        return null
      }
      const store = this.store
      if (store === null || store === undefined || typeof store.openFile !== 'function') return null
      try {
        // No reveal line is passed on purpose: the library dispatches the exact
        // target position into the editor it gets back, and a reveal line would
        // move the cursor away from it right after.
        store.openFile(absolute, { preview: false })
      } catch (error) {
        this.notifyOutside(absolute)
        return null
      }
      const registry = this.viewRegistry
      if (registry === null || registry === undefined) return null
      if (typeof registry.waitForEditorView === 'function') {
        try {
          const waitMs = /\.(?:md|markdown|mdx|svg)$/i.test(absolute) ? 350 : VIEW_WAIT_MS
          return await registry.waitForEditorView(uri, waitMs)
        } catch {
          return null
        }
      }
      if (typeof registry.get === 'function') return registry.get(uri) ?? null
      return null
    }

    /**
     * The connection to the server is live.
     *
     * The default implementation of the library re-opens every document here.
     * That is wrong for a *re*connection: the language server still knows the
     * documents, and a second `didOpen` for the same URI breaks the protocol.
     * The documents are opened by `openFile()` - the editor plugin calls it as
     * soon as the plugin extension exists - and the host re-opens them itself
     * after a crash restart.
     *
     * One exception: a document that was opened *before* the client was
     * connected was never announced - the library drops a notification that is
     * sent without a transport, and the client is connected a moment after it
     * was created (the scope root of the project is asked for before the
     * handshake goes out, PRD-v5 §4.2). Such a document is announced now.
     */
    connected() {
      this.trackHandshakeCompletion()
      for (const file of this.files) {
        if (file.announced === true) continue
        const absolute = pathOfFileUri(file.uri)
        if (absolute === null || !this.insideScope(absolute)) continue
        file.announced = true
        this.client.didOpen(file)
      }
    }

    disconnected() {
      // If `client.disconnect()` replaced `client.initializing` before the
      // previous handshake finished, any `didOpen` queued on that discarded
      // promise never reached the transport or host. Reset `announced` so the
      // next `connected()` re-announces open buffers on the fresh handshake.
      if (!this.hasCompletedHandshake) {
        for (const file of this.files) {
          file.announced = false
        }
      }
      this.hasCompletedHandshake = false
    }

    /**
     * Apply a server initiated change to one document.
     * @param {string} uri the document URI
     * @param {any} transaction the transaction
     */
    updateFile(uri, transaction) {
      const file = this.getFile(uri)
      const view = file?.getView?.() ?? this.viewOf(uri)
      if (view !== null && view !== undefined) {
        try {
          view.dispatch(transaction)
        } catch {
          /* the editor may already be gone */
        }
        return
      }
      // Cross-file refactoring (e.g. Shift+F6 Rename or Quick Fix touching an
      // unopened project file): open the file into an editor tab and apply.
      void this.displayFile(uri).then((openedView) => {
        if (openedView !== null && openedView !== undefined) {
          try {
            openedView.dispatch(transaction)
          } catch { /* view closed */ }
        }
      }).catch(() => {})
    }

    /**
     * Close one document with the server.
     *
     * A document that was never announced (a file outside the project) is
     * closed locally only: the server does not know it, and a `didClose` for
     * an unknown document is another complaint it would answer with.
     * @param {string} uri the document URI
     */
    closeFile(uri) {
      const index = this.files.findIndex(file => file.uri === uri)
      if (index < 0) return
      const [file] = this.files.splice(index, 1)
      if (file.announced !== true) return
      this.client.didClose(uri)
    }
    }
  }
  return workspaceClass.value
}

/** The one built class of the workspace. */
workspaceClass.value = null

/**
 * The workspace of the LSP client.
 *
 * The export is a Proxy: `new WorkbenchWorkspace(...)` keeps working, but
 * the class behind it is built when the call happens - and not while the
 * module is evaluated.
 * @type {any}
 */
export const WorkbenchWorkspace = new Proxy(function WorkbenchWorkspaceProxy() {}, {
  construct(_target, args) {
    return Reflect.construct(workspaceClass(), args)
  },
  get(_target, key) {
    return Reflect.get(workspaceClass(), key)
  },
})
