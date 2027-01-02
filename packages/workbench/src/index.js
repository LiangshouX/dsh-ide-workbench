/**
 * dsh-ide-workbench — Host half.
 *
 * One fenced HTTP surface (`/ide-workbench/api/<method>`) and one WebSocket
 * upgrade (`/ide-workbench/ws/terminal`) back the four tool windows:
 *
 *   Project   fs.tree / fs.read / fs.reveal / git.status
 *   Commit    git.status / diff / stage / unstage / discard / applyPatch / commit
 *   Git       git.log / branches / checkout / revert / detail / push
 *   Terminal  ws terminal + terminal.shells / terminal.activity
 *   Shell     shell.openExternal (validated URL → OS default handler)
 *
 * Git is always the system CLI (argv arrays, never a shell string), so the
 * user's own credential manager, hooks and config apply. Every request is
 * admitted through the public Connection service (the same fence `/api` uses).
 */
import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink } from 'node:fs/promises'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import {
  runGit, repoRootOf, status as gitStatus, diff as gitDiff, diffRev as gitDiffRev, diffRefs as gitDiffRefs,
  stage as gitStage, unstage as gitUnstage, discard as gitDiscard, applyPatch as gitApplyPatch,
  commit as gitCommit, push as gitPush, fetchRemote as gitFetch, pull as gitPull, publishBranch as gitPublishBranch,
  createBranch as gitCreateBranch, deleteBranch as gitDeleteBranch,
  stashList as gitStashList, stashPush as gitStashPush, stashApply as gitStashApply, stashDrop as gitStashDrop,
  cherryPick as gitCherryPick, mergeSides as gitMergeSides,
  log as gitLog, branches as gitBranches, checkout as gitCheckout, revert as gitRevert,
  commitDetail, commitFileDiff, showFile, recentMessages, blame as gitBlame,
} from './host/git.js'
import {
  SettingsStore, deepMerge, readProjectSettingsOverlay, setProfileBase, settingsFile, terminalOutputLimit,
} from './host/settings-store.js'
import { openInIdea, openInIde } from './host/idea.js'
import { openExternalUrl } from './host/shell.js'
import {
  canonicalRoot, isInsidePath, listDirectory, listProjectCandidates, MAX_PDF_BYTES, readFileForPreview,
  resolveInside, resolveRealInside, revealInExplorer, runCommand, samePath, shellArgv, shellCandidates,
  terminalEnv, toRelative, writeFileText,
} from './host/workspace.js'
import {
  appendIgnore, createEntry, deleteEntries, duplicateEntry, moveEntries, renameEntry,
} from './host/fileops.js'
import { listFiles, searchFiles } from './host/search.js'
import { scanWorkspaceSymbols } from './host/symbols.js'
import { replaceInFiles } from './host/replace.js'
import {
  listFileHistory, readHistoryRevision, recordFileHistory, snapshotDiskFile,
} from './host/local-history.js'
import { discoverRunConfigs } from './host/run-configs.js'
import {
  createScratch, createShelf, deleteScratch, deleteShelf, ensureScratchRoot,
  getShelfDetail, isScratchPathCandidate, listScratches, listShelves, unshelveChanges,
} from './host/shelf-scratch.js'
import {
  ReviewSnapshotStore, prepareReviewSnapshot, queryReviewSnapshot,
} from './host/review-snapshot.js'
import { mountReviewTools } from './host/review-tools.js'
import { StatusCache } from './host/status-cache.js'
import { guardEmitter } from './host/guard.js'
import { createPtyWriter, PTY_WRITE_TIMEOUT_MS } from './host/terminal-liveness.js'
import {
  ApiError, optionalBoolean, optionalInteger, readJsonBody, requireString, stringArray,
  writeError, writeOk,
} from './host/wire.js'
import { CONTRACT_VERSION, HOST_SERVICE } from './contract/index.js'
import { installPluginFaultBoundary } from './contract/fault-registry.js'

export const name = 'dsh-ide-workbench'

/** Services the host half needs before it can mount. */
export const inject = ['webServer', 'connection', 'subprocess', 'workspaceRegistry']

const API_PREFIX = '/ide-workbench/api/'
const WS_PATH = '/ide-workbench/ws/terminal'
/**
 * The prefix of the binary route.
 *
 * The bytes of a document do not travel through the JSON API: a PDF of
 * 20 MiB becomes a string of 27 MiB in a JSON answer, and the answer is
 * parsed into the store of the renderer (PRD-v8 PDF-01). The binary route
 * serves the bytes as bytes.
 */
const RAW_PREFIX = '/ide-workbench/raw'
const ASSETS_PREFIX = '/ide-workbench/assets'
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The directory of the plugin's own sources.
 *
 * The error boundary below has to tell "an error of this plugin" from "an
 * error of the host", and a stack trace is the only evidence it has. The
 * plugin's own directory is the precise marker: the path of the plugin is
 * part of the stack of every frame of its own code, and of no other.
 */
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url)).split(sep).join('/')

/**
 * Make one emitter safe.
 *
 * An 'error' event without a listener is an uncaught exception, and an
 * uncaught exception ends the DSH host process. Every socket and every
 * server of the plugin therefore carries a listener: a terminal that cannot
 * be opened must not take the IDE down with it.
 *
 * The helper lives in `host/guard.js` so that the host half and the plugin
 * entry can share it; it is re-exported here because the plugin entry is
 * the public face of the package.
 */
export { guardEmitter } from './host/guard.js'
export { createPtyWriter, PTY_WRITE_TIMEOUT_MS } from './host/terminal-liveness.js'

/** Clamp a numeric query parameter. */
function clamp(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(Math.trunc(number), min), max)
}

/**
 * The origin the client used to reach this server.
 *
 * The plugin's route runs inside the host process, so the host's own API is
 * one request away - but only when the address of the server is known. The
 * Host header of the request carries it.
 *
 * @param {any} req the incoming request
 * @returns {string} the origin, '' when the request carries no host
 */
function originOf(req) {
  const host = req?.headers?.host
  if (typeof host !== 'string' || host === '') return ''
  const forwarded = req?.headers?.['x-forwarded-proto']
  const protocol = typeof forwarded === 'string' && forwarded !== '' ? forwarded : 'http'
  return `${protocol}://${host}`
}

/**
 * Cut one chunk of output to the bytes that still fit into a budget.
 *
 * The cut is made on a boundary of the UTF-8 encoding: a character that
 * would be cut in half is dropped as a whole, so the client never receives
 * a broken character (a replacement character is three bytes, and it would
 * push the session over its budget again).
 *
 * @param {Buffer} bytes the chunk
 * @param {number} room how many bytes may still be sent
 * @returns {Buffer} the part that fits
 */
function sliceUtf8(bytes, room) {
  if (room <= 0) return Buffer.alloc(0)
  if (bytes.length <= room) return bytes
  let end = room
  // The byte at `end` is the first one that does not fit: when it is a
  // continuation byte, the character it belongs to was cut in half.
  let start = end
  while (start > 0 && (bytes[start] & 0xC0) === 0x80) start -= 1
  if (start < end) end = start
  return bytes.subarray(0, end)
}

/**
 * The replay text that starts at the absolute byte offset `fromOffset`.
 *
 * `replayChunks` keeps the tail of the session output and `sentBytes` is the
 * absolute number of committed bytes, so a reconnecting client that already
 * received `since` bytes only needs the suffix after that offset - the bytes
 * it has on screen are never sent twice.
 *
 * @param {{ text: string, byteSize: number }[]} chunks the retained replay chunks
 * @param {number} sentBytes total committed bytes
 * @param {number} replayBytes bytes retained in `chunks`
 * @param {number} fromOffset absolute byte offset to start from
 * @returns {string[]} the texts to send, in order
 */
function replayTextsFromOffset(chunks, sentBytes, replayBytes, fromOffset) {
  let cursor = sentBytes - replayBytes
  const out = []
  for (const item of chunks) {
    const end = cursor + item.byteSize
    if (end > fromOffset) {
      if (cursor >= fromOffset) {
        out.push(item.text)
      } else {
        const skip = fromOffset - cursor
        const bytes = Buffer.from(item.text, 'utf8')
        let start = skip
        // Do not start in the middle of a multi-byte character.
        while (start < bytes.length && (bytes[start] & 0xC0) === 0x80) start += 1
        const text = bytes.subarray(start).toString('utf8')
        if (text !== '') out.push(text)
      }
    }
    cursor = end
  }
  return out
}

/**
 * Mount the plugin.
 * @param {any} ctx cordis host context
 */
export function apply(ctx) {
  // Which profile this process really serves. `DSH_PROFILE_DIR` is inherited
  // from the shell that launched the app, so a DSH booted from another DSH's
  // terminal carries the wrong one; the profileContext service is the truth.
  // Recorded before the settings store can write, and before any route reads
  // the document (PRD-v6 enhancement: the settings must never land in the
  // profile of a different instance).
  setProfileBase(ctx.get?.('profileContext')?.dir ?? '')
  // The store takes the context: a settings document that cannot be written
  // has to leave a trace in the log of the plugin (review R3).
  const settings = new SettingsStore(ctx)
  /** Live terminal handles by session id, for the activity endpoint and unload. */
  const terminals = new Map()
  /** Persistent workspace terminal sessions keyed by `clientId`, surviving DSH session switches. */
  const persistentTerminals = new Map()

  /**
   * The cached status of the repositories, and the watch on their work trees.
   *
   * The client polls the git status every two seconds. The poll runs in the
   * HOST process - the process of DSH itself - so every tick that runs a git
   * subprocess is a tick the host pays for. The cache lets the host answer
   * "nothing changed" without running git at all, and the watch tells it when
   * the answer changed.
   */
  const statusCache = new StatusCache()
  /** Bounded LRU+TTL snapshot pool for pull-based AI Code Review & Commit Digests. */
  const reviewSnapshots = new ReviewSnapshotStore()
  const reviewTools = mountReviewTools(ctx, reviewSnapshots)

  /**
   * Mark cached Git status snapshots dirty whenever a mutating `fs.*` or `git.*`
   * route touches the workspace, so the next poll refreshes immediately even on
   * platforms or network mounts where recursive `fs.watch` drops an event.
   * @param {...(string|undefined|null)} roots
   */
  const invalidateStatusRoots = (...roots) => {
    for (const candidate of roots) {
      if (typeof candidate !== 'string' || candidate === '') continue
      for (const entry of statusCache.entries.values()) {
        if (entry.root !== '' && (samePath(entry.root, candidate) || isInsidePath(entry.root, candidate) || isInsidePath(candidate, entry.root))) {
          statusCache.invalidate(entry)
        }
      }
      statusCache.invalidate(statusCache.entry(candidate))
    }
  }

  /**
   * The root of the project the user is working in.
   *
   * The core knows two roots: the workspace root (the DSH workspace the
   * client opened) and the project root (the folder of that workspace the
   * user picked as the IDE project). Both live in the settings document:
   * `lastRoot` is the workspace, `projectRoots[workspace]` is the project.
   *
   * @type {string}
   */
  let projectRoot = ''

  /**
   * The listeners that want to know when the project root changes.
   *
   * @type {Set<(root: string) => void>}
   */
  const projectListeners = new Set()

  /**
   * The project root of a settings document.
   *
   * @param {any} document the settings document
   * @returns {string} the absolute project root, '' when there is none
   */
  function projectRootOf(document) {
    if (document === null || typeof document !== 'object') return ''
    const workspaceRoot = typeof document.lastRoot === 'string' ? document.lastRoot : ''
    if (workspaceRoot === '') return ''
    const selected = document.projectRoots?.[workspaceRoot]
    return typeof selected === 'string' && selected !== '' ? selected : workspaceRoot
  }

  /**
   * Read the settings document and publish a changed project root.
   *
   * The document is the only place the core hears about a project change:
   * the client writes the settings when the user picks another project, and
   * the host reads them.
   *
   * @returns {Promise<string>} the project root
   */
  async function refreshProjectRoot() {
    const document = await settings.get()
    const root = projectRootOf(document)
    if (samePath(root, projectRoot)) return projectRoot
    projectRoot = root
    for (const listener of projectListeners) {
      try {
        listener(projectRoot)
      } catch (error) {
        ctx.logger?.warn?.(
          'dsh-ide-workbench: a listener of the project change failed: %s',
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return projectRoot
  }

  /**
   * Whether the request carries no browser confused-deputy marker.
   *
   * The routes declare `auth: 'required'` (see the registrations below), so
   * from DSH 0.2.2-rc.2 on the WebServer carrier has already checked the
   * Host/Origin fence and the credential before this handler runs. The fence
   * must NOT re-run `connection.admit()`: a second admission of the same
   * request is not idempotent across every provider (the desktop credential,
   * the token ledger and the remote-session provider all keep per-login
   * state), and on 0.3.0 it refused requests the carrier had just admitted -
   * every route answered the plugin's own 403 "forbidden".
   *
   * What is kept is the defense the carrier cannot know about: a browser page
   * used as a confused deputy. A request with no Origin is a non-browser
   * client (or the Desktop shell's forwarder, which strips it); a browser
   * request must name this very authority.
   *
   * @param {import('node:http').IncomingMessage} req the request
   * @returns {boolean} true when the request carries no cross-site marker
   */
  const fenceByMarkers = (req) => {
    const headers = req?.headers ?? {}
    if (headers['sec-fetch-site'] === 'cross-site') return false
    const origin = typeof headers.origin === 'string' ? headers.origin : ''
    if (origin === '') return true
    if (origin === 'null') return false
    try {
      return new URL(origin).host === headers.host
    } catch {
      return false
    }
  }

  /**
   * The request fence of the plugin's own routes.
   *
   * `admit()` is the current Connection API (0.2.2-rc.2 and later). Its
   * presence marks a host whose routes are authenticated by the carrier, so
   * the local markers are the whole fence. Before that release the plugin
   * routes were public and `requestRejection()` WAS the authentication - that
   * call is kept for those hosts. A connection that offers neither method
   * denies: the plugin must not open a surface it cannot fence.
   *
   * @param {import('node:http').IncomingMessage} req the request
   * @returns {boolean} true when the request may be served
   */
  const fence = (req) => {
    const connection = ctx.connection
    if (typeof connection?.admit === 'function') return fenceByMarkers(req)
    if (typeof connection?.requestRejection === 'function') {
      try {
        return connection.requestRejection(req) === undefined
      } catch (error) {
        ctx.logger?.warn?.(
          'dsh-ide-workbench: the admission of the request failed: %s',
          error instanceof Error ? error.message : String(error),
        )
        return false
      }
    }
    return false
  }

  /**
   * Canonicalize `input` and verify that it belongs to a workspace registered
   * in the host `workspaceRegistry`, an active/persisted DSH session cwd, or
   * a workspace/project root persisted in the host's own settings document
   * whenever the host maintains a non-empty registry list.
   *
   * @param {unknown} input candidate workspace or sub-project root
   * @returns {Promise<string>} canonical directory path
   */
  const authorizedRoot = async (input) => {
    const root = await canonicalRoot(input)
    const registered = typeof ctx.workspaceRegistry?.list === 'function'
      ? ctx.workspaceRegistry.list()
      : []
    if (!Array.isArray(registered) || registered.length === 0) return root
    const rawCandidates = registered
      .map(item => item?.path)
      .filter(value => typeof value === 'string' && value.trim() !== '')
    const defaultDir = ctx.get?.('workingDirectory')?.defaultDirectory
    if (typeof defaultDir === 'string' && defaultDir.trim() !== '') rawCandidates.push(defaultDir)
    // Include canonical session cwds indexed by DSH's WorkspaceRegistry (covers
    // standalone sessions whose directory was removed from the sidebar workspace list).
    if (ctx.workspaceRegistry?.sessionPaths instanceof Map) {
      for (const sessionCwd of ctx.workspaceRegistry.sessionPaths.values()) {
        if (typeof sessionCwd === 'string' && sessionCwd.trim() !== '') rawCandidates.push(sessionCwd)
      }
    }
    // Include roots persisted in the host's own durable profile settings (`lastRoot`
    // and `projectRoots`), which `workspace.list` itself hands out as `defaultRoot`.
    try {
      const saved = await settings.get()
      if (typeof saved?.lastRoot === 'string' && saved.lastRoot.trim() !== '') {
        rawCandidates.push(saved.lastRoot)
      }
      if (saved?.projectRoots && typeof saved.projectRoots === 'object') {
        for (const [wsKey, projVal] of Object.entries(saved.projectRoots)) {
          if (typeof wsKey === 'string' && wsKey.trim() !== '') rawCandidates.push(wsKey)
          if (typeof projVal === 'string' && projVal.trim() !== '') rawCandidates.push(projVal)
        }
      }
    } catch {
      /* ignore unreadable settings */
    }
    if (rawCandidates.length === 0) return root
    const uniqueCandidates = [...new Set(rawCandidates)]
    const canonicalAllowed = (await Promise.all(
      uniqueCandidates.map(candidate => canonicalRoot(candidate).catch(() => null)),
    )).filter(Boolean)
    if (canonicalAllowed.length > 0 && !canonicalAllowed.some(base => isInsidePath(base, root))) {
      throw new ApiError('forbidden', 'workspace root is not registered in the host', 403)
    }
    return root
  }

  /**
   * Canonical workspace root + git command environment.
   *
   * Supports both topologies:
   *   1. Monorepo sub-package (`toplevel` is an ancestor of `workspaceRoot`,
   *      e.g. `packages/workbench` inside `dsh-ide-workbench`): `subPrefix`
   *      maps workspace-relative `src/index.js` <-> repo-relative
   *      `packages/workbench/src/index.js`.
   *   2. Container workspace (`workspaceRoot` is an ancestor of `toplevel`):
   *      `prefix` maps workspace-relative `repo/src/a.js` <-> `src/a.js`.
   */
  const repoEnv = async (payload) => {
    const current = await settings.get()
    const workspaceRoot = await authorizedRoot(payload?.root)
    const toplevel = await repoRootOf({ gitPath: current.git.path, root: workspaceRoot })
    const root = toplevel ?? workspaceRoot
    let prefix = ''
    let subPrefix = ''
    if (toplevel !== null && !samePath(toplevel, workspaceRoot)) {
      if (isInsidePath(toplevel, workspaceRoot)) {
        subPrefix = relative(toplevel, workspaceRoot).split(sep).join('/')
      } else if (isInsidePath(workspaceRoot, toplevel)) {
        prefix = relative(workspaceRoot, toplevel).split(sep).join('/')
      }
    }
    return {
      root,
      workspaceRoot,
      repoRoot: toplevel ?? null,
      isRepo: toplevel !== null,
      prefix,
      subPrefix,
      gitPath: current.git.path,
    }
  }

  /** Workspace-relative path → repository-relative path. */
  const toRepoPath = (env, path) => {
    const fenced = resolveInside(env.workspaceRoot, path)
    const normalized = toRelative(env.workspaceRoot, fenced)
    if (env.subPrefix !== undefined && env.subPrefix !== '') {
      return normalized === '' ? env.subPrefix : `${env.subPrefix}/${normalized}`
    }
    if (env.prefix === '') return normalized
    if (normalized === env.prefix) return ''
    const prefix = `${env.prefix}/`
    if (!normalized.startsWith(prefix)) {
      throw new ApiError('forbidden', 'path is outside the repository', 403)
    }
    return normalized.slice(prefix.length)
  }

  /**
   * Repository-relative path → workspace-relative path.
   * Returns `null` when `env.subPrefix` is active and `path` belongs to a
   * sibling directory outside `env.workspaceRoot`.
   */
  const fromRepoPath = (env, path) => {
    const normalized = String(path).split('\\').join('/')
    if (env.subPrefix !== undefined && env.subPrefix !== '') {
      if (normalized === env.subPrefix) return ''
      if (normalized.startsWith(`${env.subPrefix}/`)) return normalized.slice(env.subPrefix.length + 1)
      return null
    }
    return env.prefix === '' ? normalized : `${env.prefix}/${normalized}`
  }

  /**
   * Forward one request to the host's own review API.
   *
   * The data of a conversation turn lives in the host, and the host serves it
   * on its own origin (`/api/changes.summary`, `/api/changes.diff`). The
   * client of the workbench cannot always reach that origin itself, so the
   * plugin's own route forwards the request inside the host process - with the
   * credentials of the caller, so the host's fence sees the same client.
   *
   * The document is passed through unchanged: the plugin does not interpret
   * the turn, it only carries the request to the place where the turn is.
   *
   * @param {{ origin?: string, headers?: Record<string, string> }} request the
   *   context of the incoming request
   * @param {'summary' | 'diff'} kind the document to read
   * @param {any} payload the coordinates of the turn
   * @returns {Promise<unknown>} the document of the host
   */
  async function forwardHostChanges(request, kind, payload) {
    const origin = typeof request?.origin === 'string' ? request.origin : ''
    if (origin === '') throw new ApiError('unavailable', 'the origin of the host is unknown', 503)
    const query = new URLSearchParams()
    for (const key of ['sessionId', 'seq', 'turn', 'index', 'path']) {
      const value = payload?.[key]
      if (value === undefined || value === null || value === '') continue
      query.set(key, String(value))
    }
    const headers = { accept: 'application/json' }
    for (const name of ['cookie', 'authorization']) {
      const value = request?.headers?.[name]
      if (typeof value === 'string' && value !== '') headers[name] = value
    }
    let response
    try {
      response = await fetch(`${origin}/api/changes.${kind}?${query.toString()}`, { method: 'GET', headers })
    } catch (error) {
      throw new ApiError(
        'unavailable',
        `the host did not answer: ${error instanceof Error ? error.message : String(error)}`,
        503,
      )
    }
    const text = await response.text()
    if (!response.ok) {
      // A turn that is gone answers 404: the client reads that as "expired"
      // and hands the link back to the host's own review tab.
      throw new ApiError(
        response.status === 404 ? 'not-found' : 'http',
        `the host answered ${response.status}`,
        response.status === 404 ? 404 : 502,
      )
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new ApiError('http', 'the host answered with a document that is not JSON', 502)
    }
  }

  /** All tool-window API methods. */
  const api = {
    // ── workspaces ───────────────────────────────────────────────────────
    'workspace.list': async () => {
      const current = await settings.get()
      const items = ctx.workspaceRegistry.list().map(item => ({
        id: item.id,
        path: item.path,
        title: item.title,
        updatedAt: item.updatedAt,
      }))
      let defaultRoot
      const candidates = [current.lastRoot, items.slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]?.path]
      for (const candidate of candidates) {
        if (typeof candidate !== 'string' || candidate === '') continue
        try {
          const info = await stat(candidate)
          if (info.isDirectory()) { defaultRoot = candidate; break }
        } catch { /* try the next candidate */ }
      }
      return {
        items,
        defaultRoot,
        defaultDirectory: ctx.get?.('workingDirectory')?.defaultDirectory ?? undefined,
      }
    },

    'workspace.add': async (payload) => {
      const path = requireString(payload, 'path')
      const workspace = await ctx.workspaceRegistry.create(path)
      return { id: workspace.id, path: workspace.path, title: workspace.title }
    },

    /** Root + first-level folders that can be selected as the IDE project. */
    'workspace.projects': async (payload) => {
      const root = await authorizedRoot(payload?.root)
      return listProjectCandidates(root)
    },

    // ── filesystem ───────────────────────────────────────────────────────
    'fs.tree': async (payload) => {
      const current = await settings.get()
      const root = await authorizedRoot(payload.root)
      const path = typeof payload.path === 'string' && payload.path !== '' ? payload.path : root
      const listing = await listDirectory(root, path, { showHidden: current.project.showHidden })
      return { root, ...listing }
    },

    'fs.read': async (payload) => {
      const targetPath = requireString(payload, 'path')
      const root = isScratchPathCandidate(targetPath)
        ? await ensureScratchRoot()
        : await authorizedRoot(payload.root)
      return readFileForPreview(root, targetPath)
    },

    'fs.files': async (payload) => {
      const env = await repoEnv(payload)
      return listFiles(env)
    },

    'fs.symbols': async (payload) => {
      const env = await repoEnv(payload)
      return scanWorkspaceSymbols(env, {
        query: typeof payload?.query === 'string' ? payload.query : '',
        limit: optionalInteger(payload, 'limit', 200),
      })
    },

    'fs.stat': async (payload) => {
      const targetPath = requireString(payload, 'path')
      const root = isScratchPathCandidate(targetPath)
        ? await ensureScratchRoot()
        : await authorizedRoot(payload.root)
      const absolute = await resolveRealInside(root, targetPath, { followLeaf: true })
      try {
        const info = await stat(absolute)
        return { path: toRelative(root, absolute), size: info.size, mtimeMs: info.mtimeMs, isDirectory: info.isDirectory() }
      } catch {
        throw new ApiError('not-found', 'file not found', 404)
      }
    },

    'fs.search': async (payload, request) => {
      const env = await repoEnv(payload)
      const query = requireString(payload, 'query')
      const timeoutMs = Number.isFinite(payload?.timeoutMs)
        ? clamp(payload.timeoutMs, 100, 30_000, 30_000)
        : undefined
      return searchFiles(env, {
        query,
        caseSensitive: optionalBoolean(payload, 'caseSensitive', false),
        wholeWord: optionalBoolean(payload, 'wholeWord', false),
        regexp: optionalBoolean(payload, 'regexp', false),
        include: stringArray(payload, 'include'),
        exclude: stringArray(payload, 'exclude'),
        maxResults: optionalInteger(payload, 'maxResults', 2000),
        timeoutMs,
        // The client aborts a scan that is outdated: the host stops reading
        // the workspace instead of scanning it for an answer nobody reads.
        signal: request?.signal,
      })
    },

    'fs.replace': async (payload, request) => {
      const env = await repoEnv(payload)
      const query = requireString(payload, 'query')
      const replacement = requireString(payload, 'replacement', { allowEmpty: true })
      const dryRun = optionalBoolean(payload, 'dryRun', false)
      const replaced = await replaceInFiles(env, {
        query,
        replacement,
        caseSensitive: optionalBoolean(payload, 'caseSensitive', false),
        wholeWord: optionalBoolean(payload, 'wholeWord', false),
        regexp: optionalBoolean(payload, 'regexp', false),
        include: stringArray(payload, 'include'),
        exclude: stringArray(payload, 'exclude'),
        paths: stringArray(payload, 'paths'),
        dryRun,
        signal: request?.signal,
      })
      if (!dryRun && replaced.filesChanged > 0) {
        invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      }
      return replaced
    },

    'fs.write': async (payload) => {
      const path = requireString(payload, 'path')
      const isScratch = isScratchPathCandidate(path)
      const root = isScratch ? await ensureScratchRoot() : await authorizedRoot(payload.root)
      const content = requireString(payload, 'content', { allowEmpty: true })
      const encoding = typeof payload.encoding === 'string' ? payload.encoding : 'utf-8'
      const expectedMtimeMs = Number.isFinite(payload.expectedMtimeMs) ? payload.expectedMtimeMs : undefined
      const current = await settings.get()
      await snapshotDiskFile(root, path, 'before-save', current.history)
      const written = await writeFileText(root, path, content, encoding, { expectedMtimeMs })
      const absTarget = resolveInside(root, path)
      const label = typeof payload.label === 'string' && payload.label.trim() !== '' ? payload.label : 'save'
      await recordFileHistory(absTarget, content, { label, policy: current.history }).catch(() => {})
      if (!isScratch) invalidateStatusRoots(root, payload.root)
      return written
    },

    'fs.reveal': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const absolute = await resolveRealInside(root, requireString(payload, 'path'), { followLeaf: true })
      return { revealed: revealInExplorer(absolute), path: toRelative(root, absolute) }
    },

    'fs.openInIde': async (payload) => {
      const ide = requireString(payload, 'ide')
      if (!['idea', 'webstorm', 'vscode'].includes(ide)) throw new ApiError('bad-request', 'Unknown IDE: choose idea, webstorm or vscode')
      if (payload?.root !== undefined) await authorizedRoot(payload.root)
      const current = await settings.get()
      return openInIde(payload, current[ide].path)
    },

    'fs.openInIdea': async (payload) => {
      if (payload?.root !== undefined) await authorizedRoot(payload.root)
      const current = await settings.get()
      // Use the selected IDE project root, never repoEnv's git toplevel.
      return openInIdea(payload, current.idea.path)
    },

    'shell.openExternal': async (payload) => {
      const allowedRoot = typeof payload?.root === 'string' && payload.root.trim() !== ''
        ? await authorizedRoot(payload.root)
        : undefined
      return openExternalUrl(payload, { allowedRoot })
    },

    'fs.create': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const created = await createEntry(root, {
        parent: requireString(payload, 'parent'),
        name: requireString(payload, 'name'),
        isDir: optionalBoolean(payload, 'isDir', false),
        content: typeof payload.content === 'string' ? payload.content : '',
      })
      invalidateStatusRoots(root, payload.root)
      return created
    },

    'fs.rename': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const renamed = await renameEntry(root, {
        path: requireString(payload, 'path'),
        name: requireString(payload, 'name'),
      })
      invalidateStatusRoots(root, payload.root)
      return renamed
    },

    'fs.duplicate': async (payload, request) => {
      const root = await authorizedRoot(payload.root)
      const duplicated = await duplicateEntry(root, { path: requireString(payload, 'path'), signal: request?.signal })
      invalidateStatusRoots(root, payload.root)
      return duplicated
    },

    'fs.move': async (payload, request) => {
      const root = await authorizedRoot(payload.root)
      const conflict = ['error', 'skip', 'rename', 'overwrite'].includes(payload.conflict)
        ? payload.conflict
        : 'error'
      const moved = await moveEntries(root, {
        paths: stringArray(payload, 'paths'),
        target: requireString(payload, 'target'),
        copy: optionalBoolean(payload, 'copy', false),
        conflict,
        signal: request?.signal,
      })
      invalidateStatusRoots(root, payload.root)
      return moved
    },

    'fs.delete': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const current = await settings.get()
      const targetPaths = stringArray(payload, 'paths')
      for (const item of targetPaths) {
        await snapshotDiskFile(root, item, 'before-delete', current.history)
      }
      const deleted = await deleteEntries(root, {
        paths: targetPaths,
        trash: optionalBoolean(payload, 'trash', current.delete?.useRecycleBin !== false),
        allowPermanent: optionalBoolean(payload, 'allowPermanent', false),
      })
      invalidateStatusRoots(root, payload.root)
      return deleted
    },

    'git.ignore': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const repoRoot = typeof payload.repoRoot === 'string' ? payload.repoRoot : undefined
      const ignored = await appendIgnore(root, { path: requireString(payload, 'path'), repoRoot })
      invalidateStatusRoots(root, repoRoot, payload.root)
      return ignored
    },

    // ── git ──────────────────────────────────────────────────────────────
    'git.status': async (payload) => {
      const current = await settings.get()
      const ignored = current.project.showIgnored === true
      const numstat = payload?.numstat === true
      // The options are part of the identity of a snapshot: a client that
      // asks for the line counts needs a snapshot that carries them.
      const options = `${numstat ? 'n' : '-'}${ignored ? 'i' : '-'}`
      const entry = statusCache.entry(typeof payload?.root === 'string' ? payload.root : '')
      // The cheap path: the client holds the snapshot of the host and the
      // work tree did not change since. The snapshot does not travel again -
      // in a repository with a large untracked tree it is megabytes of JSON
      // that the browser parses on its main thread.
      if (statusCache.isCurrent(entry, payload?.since, options)) {
        return { unchanged: true, revision: entry.revision }
      }
      const env = await repoEnv(payload)
      // The watch is on the work tree of the repository: it is what tells the
      // host that the snapshot has to be taken again. It is established
      // BEFORE the snapshot is taken, so a change that happens while git
      // reads the tree is seen by the next request.
      statusCache.watchTree(entry, env.root, env.isRepo === true)
      // The number of changes the snapshot starts from: a change that arrives
      // while git reads the work tree keeps the entry stale instead of being
      // swallowed by the snapshot that did not see it.
      const seen = statusCache.changesOf(entry)
      let snapshot
      try {
        snapshot = await gitStatus(env, {
          ignored,
          levels: ignored,
          numstat,
        })
      } catch (error) {
        // A failed call leaves no snapshot: the next request has to try
        // again, or the client would keep the error for ever.
        statusCache.invalidate(entry)
        throw error
      }
      const revision = statusCache.publish(entry, options, seen)
      return {
        ...snapshot,
        revision,
        root: env.workspaceRoot,
        workspaceRoot: env.workspaceRoot,
        repoRoot: snapshot.root ?? null,
        entries: (snapshot.entries ?? [])
          .map((item) => {
            const mapped = fromRepoPath(env, item.path)
            return mapped === null || mapped === '' ? null : { ...item, path: mapped }
          })
          .filter(Boolean),
        gitPath: env.gitPath,
      }
    },

    'git.diff': async (payload) => {
      const env = await repoEnv(payload)
      const path = requireString(payload, 'path')
      const staged = optionalBoolean(payload, 'staged', false)
      const untracked = optionalBoolean(payload, 'untracked', false)
      if (untracked) {
        const file = await readFileForPreview(env.workspaceRoot, path)
        return { untracked: true, ...file }
      }
      return { untracked: false, diff: await gitDiff(env, toRepoPath(env, path), staged) }
    },

    'git.diff-refs': async (payload) => {
      const env = await repoEnv(payload)
      const a = requireString(payload, 'a')
      const b = requireString(payload, 'b')
      return { diff: await gitDiffRefs(env, a, b) }
    },

    'git.commit-file-diff': async (payload) => {
      const env = await repoEnv(payload)
      const hash = requireString(payload, 'hash')
      const path = toRepoPath(env, requireString(payload, 'path'))
      return { diff: await commitFileDiff(env, hash, path) }
    },

    'git.stage': async (payload) => {
      const env = await repoEnv(payload)
      await gitStage(env, stringArray(payload, 'paths').map(path => toRepoPath(env, path)))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return { ok: true }
    },

    'git.unstage': async (payload) => {
      const env = await repoEnv(payload)
      await gitUnstage(env, stringArray(payload, 'paths').map(path => toRepoPath(env, path)))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return { ok: true }
    },

    'git.discard': async (payload) => {
      const env = await repoEnv(payload)
      const current = await settings.get()
      const rawPaths = stringArray(payload, 'paths')
      const paths = rawPaths.map(path => toRepoPath(env, path))
      const untracked = stringArray(payload, 'untracked')
      for (const wsPath of [...rawPaths, ...untracked]) {
        await snapshotDiskFile(env.workspaceRoot, wsPath, 'before-rollback', current.history)
      }
      for (const path of untracked) {
        const target = await resolveRealInside(env.workspaceRoot, path, { followLeaf: false })
        await unlink(target).catch(() => {})
      }
      if (paths.length > 0) await gitDiscard(env, paths)
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return { ok: true }
    },

    'git.apply-patch': async (payload) => {
      const env = await repoEnv(payload)
      const direction = payload.direction === 'unstage' ? 'unstage' : 'stage'
      await gitApplyPatch(env, requireString(payload, 'patch'), direction)
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return { ok: true }
    },

    'git.diff-rev': async (payload) => {
      const env = await repoEnv(payload)
      const path = toRepoPath(env, requireString(payload, 'path'))
      const rev = requireString(payload, 'rev')
      return { diff: await gitDiffRev(env, path, rev) }
    },

    'run.command': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const current = await settings.get()
      const commitCfg = current?.commit ?? {}
      const taskMap = {
        tests: commitCfg.testCommand,
        testCommand: commitCfg.testCommand,
        optimize: commitCfg.optimizeImportsCommand,
        optimizeImportsCommand: commitCfg.optimizeImportsCommand,
        cleanup: commitCfg.cleanupCommand,
        cleanupCommand: commitCfg.cleanupCommand,
      }
      let command = ''
      if (typeof payload?.task === 'string' && payload.task !== '') {
        if (!Object.prototype.hasOwnProperty.call(taskMap, payload.task)) {
          throw new ApiError('bad-request', `unknown commit task: ${payload.task}`, 400)
        }
        command = typeof taskMap[payload.task] === 'string' ? taskMap[payload.task].trim() : ''
        if (command === '') throw new ApiError('bad-request', `commit task "${payload.task}" is empty`, 400)
      } else {
        const asked = requireString(payload, 'command').trim()
        const allowed = [
          commitCfg.testCommand,
          commitCfg.optimizeImportsCommand,
          commitCfg.cleanupCommand,
        ].some(configured => typeof configured === 'string' && configured.trim() !== '' && configured.trim() === asked)
        if (!allowed) {
          throw new ApiError('forbidden', 'command is not configured as an allowed pre-commit task', 403)
        }
        command = asked
      }
      const timeoutMs = optionalInteger(payload, 'timeoutMs', 600_000)
      return runCommand(root, command, { timeoutMs })
    },

    'git.commit': async (payload) => {
      const env = await repoEnv(payload)
      const committed = await gitCommit(env, requireString(payload, 'message'), optionalBoolean(payload, 'amend', false))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return committed
    },

    'git.push': async (payload) => {
      const env = await repoEnv(payload)
      const pushed = await gitPush(env)
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return pushed
    },

    'git.fetch': async (payload) => {
      const env = await repoEnv(payload)
      const fetched = await gitFetch(env)
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return fetched
    },

    'git.pull': async (payload) => {
      const env = await repoEnv(payload)
      const pulled = await gitPull(env, { rebase: optionalBoolean(payload, 'rebase', false) })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return pulled
    },

    'git.publish': async (payload) => {
      const env = await repoEnv(payload)
      const branch = typeof payload.branch === 'string' ? payload.branch : ''
      const remote = typeof payload.remote === 'string' && payload.remote.trim() !== '' ? payload.remote : 'origin'
      const published = await gitPublishBranch(env, branch, remote)
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return published
    },

    'git.branch-create': async (payload) => {
      const env = await repoEnv(payload)
      const created = await gitCreateBranch(env, requireString(payload, 'name'), {
        startPoint: typeof payload.startPoint === 'string' ? payload.startPoint : '',
        checkout: optionalBoolean(payload, 'checkout', true),
      })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return created
    },

    'git.branch-delete': async (payload) => {
      const env = await repoEnv(payload)
      const deleted = await gitDeleteBranch(env, requireString(payload, 'name'), {
        force: optionalBoolean(payload, 'force', false),
      })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return deleted
    },

    'git.stash-list': async (payload) => {
      const env = await repoEnv(payload)
      return { stashes: await gitStashList(env) }
    },

    'git.stash-push': async (payload) => {
      const env = await repoEnv(payload)
      const stashed = await gitStashPush(env, {
        message: typeof payload.message === 'string' ? payload.message : '',
        includeUntracked: optionalBoolean(payload, 'includeUntracked', true),
      })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return stashed
    },

    'git.stash-apply': async (payload) => {
      const env = await repoEnv(payload)
      const applied = await gitStashApply(env, optionalInteger(payload, 'index', 0), {
        pop: optionalBoolean(payload, 'pop', false),
      })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return applied
    },

    'git.stash-drop': async (payload) => {
      const env = await repoEnv(payload)
      const dropped = await gitStashDrop(env, optionalInteger(payload, 'index', 0))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return dropped
    },

    'git.cherry-pick': async (payload) => {
      const env = await repoEnv(payload)
      const picked = await gitCherryPick(env, requireString(payload, 'hash'))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return picked
    },

    'git.merge-sides': async (payload) => {
      const env = await repoEnv(payload)
      const repoPath = toRepoPath(env, requireString(payload, 'path'))
      const sides = await gitMergeSides(env, repoPath)
      const current = await readFileForPreview(env.root, repoPath).catch(() => null)
      return {
        ...sides,
        worktree: current?.kind === 'text' ? current.content : null,
        encoding: current?.encoding ?? 'utf-8',
        mtimeMs: current?.mtimeMs,
      }
    },

    'git.log': async (payload) => {
      const env = await repoEnv(payload)
      const path = typeof payload.path === 'string' && payload.path !== '' ? toRepoPath(env, payload.path) : undefined
      const commits = await gitLog(env, {
        skip: optionalInteger(payload, 'skip', 0),
        count: optionalInteger(payload, 'count', 200),
        branch: typeof payload.branch === 'string' ? payload.branch : undefined,
        author: typeof payload.author === 'string' ? payload.author : undefined,
        query: typeof payload.query === 'string' ? payload.query : undefined,
        since: typeof payload.since === 'string' ? payload.since : undefined,
        regex: optionalBoolean(payload, 'regex', false),
        path,
      })
      return { commits, hasMore: commits.length > 0 }
    },

    'git.branches': async (payload) => {
      const env = await repoEnv(payload)
      return gitBranches(env)
    },

    'git.checkout': async (payload) => {
      const env = await repoEnv(payload)
      const checkedOut = await gitCheckout(env, requireString(payload, 'ref'))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return checkedOut
    },

    'git.revert': async (payload) => {
      const env = await repoEnv(payload)
      const reverted = await gitRevert(env, requireString(payload, 'hash'))
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return reverted
    },

    'git.detail': async (payload) => {
      const env = await repoEnv(payload)
      return commitDetail(env, requireString(payload, 'hash'))
    },

    /** Annotate one file: the commit of every line of its worktree version. */
    'git.blame': async (payload) => {
      const env = await repoEnv(payload)
      const path = toRepoPath(env, requireString(payload, 'path'))
      return gitBlame(env, path)
    },

    'git.show': async (payload) => {
      const env = await repoEnv(payload)
      const content = await showFile(env, requireString(payload, 'rev'), toRepoPath(env, requireString(payload, 'path')))
      return { content }
    },

    'git.messages': async (payload) => {
      const env = await repoEnv(payload)
      return { messages: await recentMessages(env, optionalInteger(payload, 'count', 10)) }
    },

    // ── terminal ─────────────────────────────────────────────────────────
    'terminal.shells': async () => ({ shells: shellCandidates() }),

    'terminal.activity': async (payload) => {
      const id = requireString(payload, 'id')
      const handle = terminals.get(id) ?? persistentTerminals.get(id)?.handle
      if (handle === undefined) return { state: 'unknown' }
      try {
        return await handle.inspectActivity()
      } catch {
        return { state: 'unknown' }
      }
    },

    'terminal.close': async (payload) => {
      const id = requireString(payload, 'id')
      const persistent = persistentTerminals.get(id)
      if (persistent !== undefined) {
        persistent.dispose()
        return { closed: true }
      }
      const handle = terminals.get(id)
      if (handle !== undefined) {
        terminals.delete(id)
        await handle.terminate().catch(() => {})
        return { closed: true }
      }
      return { closed: false }
    },

    // ── the review of a chat turn ─────────────────────────────────────────
    'changes.summary': async (payload, request) => forwardHostChanges(request, 'summary', payload),
    'changes.diff': async (payload, request) => forwardHostChanges(request, 'diff', payload),

    // ── settings ─────────────────────────────────────────────────────────
    'settings.get': async (payload) => {
      const base = await settings.get()
      if (typeof payload?.root === 'string' && payload.root.trim() !== '') {
        const root = await authorizedRoot(payload.root)
        const projectOverlay = await readProjectSettingsOverlay(root)
        const value = Object.keys(projectOverlay).length > 0 ? deepMerge(base, projectOverlay) : base
        return { value, file: settingsFile(), projectOverlay }
      }
      return { value: base, file: settingsFile() }
    },

    'settings.update': async (payload) => {
      const patch = payload?.patch
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new ApiError('bad-request', 'invalid settings patch')
      }
      const value = await settings.update(patch)
      await refreshProjectRoot()
      return { value }
    },

    // ── Local History (Phase 6 Tier 2) ───────────────────────────────────
    'history.list': async (payload) => {
      const targetPath = requireString(payload, 'path')
      const root = isScratchPathCandidate(targetPath)
        ? await ensureScratchRoot()
        : await authorizedRoot(payload.root)
      const absTarget = resolveInside(root, targetPath)
      return listFileHistory(absTarget)
    },

    'history.get': async (payload) => {
      const targetPath = requireString(payload, 'path')
      const id = requireString(payload, 'id')
      const root = isScratchPathCandidate(targetPath)
        ? await ensureScratchRoot()
        : await authorizedRoot(payload.root)
      const absTarget = resolveInside(root, targetPath)
      const rev = await readHistoryRevision(absTarget, id)
      let currentContent = ''
      try {
        const preview = await readFileForPreview(root, targetPath)
        if (preview.kind === 'text') currentContent = preview.content
      } catch { /* deleted or missing on disk */ }
      return { ...rev, currentContent }
    },

    'history.record': async (payload) => {
      const targetPath = requireString(payload, 'path')
      const root = isScratchPathCandidate(targetPath)
        ? await ensureScratchRoot()
        : await authorizedRoot(payload.root)
      const absTarget = resolveInside(root, targetPath)
      const current = await settings.get()
      const label = typeof payload.label === 'string' && payload.label.trim() !== '' ? payload.label : 'snapshot'
      const forceLabel = optionalBoolean(payload, 'forceLabel', false)
      let text = typeof payload.content === 'string' ? payload.content : null
      if (text === null) {
        const preview = await readFileForPreview(root, targetPath)
        if (preview.kind !== 'text') return { entry: null }
        text = preview.content
      }
      const entry = await recordFileHistory(absTarget, text, { label, forceLabel, policy: current.history })
      return { entry }
    },

    'history.restore': async (payload) => {
      const targetPath = requireString(payload, 'path')
      const id = requireString(payload, 'id')
      const isScratch = isScratchPathCandidate(targetPath)
      const root = isScratch ? await ensureScratchRoot() : await authorizedRoot(payload.root)
      const absTarget = resolveInside(root, targetPath)
      const current = await settings.get()
      await snapshotDiskFile(root, targetPath, 'before-restore', current.history)
      const rev = await readHistoryRevision(absTarget, id)
      const written = await writeFileText(root, targetPath, rev.content, 'utf-8', { allowCreate: true })
      await recordFileHistory(absTarget, rev.content, { label: 'restore', policy: current.history }).catch(() => {})
      if (!isScratch) invalidateStatusRoots(root, payload.root)
      return { restored: true, content: rev.content, mtimeMs: written.mtimeMs, size: written.size }
    },

    // ── Multi-Project Adaptive Run Discovery (Phase 6 Tier 2) ────────────
    'run.discover': async (payload) => {
      const root = await authorizedRoot(payload.root)
      const current = await settings.get()
      const savedRuns = Array.isArray(payload?.customRuns)
        ? payload.customRuns
        : (current?.workspaceState?.[root]?.customRuns ?? [])
      return discoverRunConfigs(root, {
        activePath: typeof payload?.activePath === 'string' ? payload.activePath : '',
        customRuns: savedRuns,
      })
    },

    // ── Git Shelf (Phase 6 Tier 2) ───────────────────────────────────────
    'shelf.list': async (payload) => {
      const env = await repoEnv(payload)
      if (env.isRepo !== true) return { shelves: [] }
      return listShelves(env.root)
    },

    'shelf.detail': async (payload) => {
      const env = await repoEnv(payload)
      if (env.isRepo !== true) throw new ApiError('bad-request', 'Workspace is not a Git repository', 400)
      return getShelfDetail(env.root, requireString(payload, 'id'))
    },

    'shelf.create': async (payload) => {
      const env = await repoEnv(payload)
      const current = await settings.get()
      const created = await createShelf(env, {
        name: typeof payload?.name === 'string' ? payload.name : '',
        paths: stringArray(payload, 'paths'),
        toRepoPath: p => toRepoPath(env, p),
        removeChanges: optionalBoolean(payload, 'removeChanges', true),
        onBeforeDiscard: async (wsPaths) => {
          for (const wsPath of wsPaths) {
            await snapshotDiskFile(env.workspaceRoot, wsPath, 'before-shelve', current.history)
          }
        },
      })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return created
    },

    'shelf.unshelve': async (payload) => {
      const env = await repoEnv(payload)
      const result = await unshelveChanges(env, {
        id: requireString(payload, 'id'),
        paths: stringArray(payload, 'paths'),
        removeAfterApply: optionalBoolean(payload, 'removeAfterApply', false),
      })
      invalidateStatusRoots(env.root, env.workspaceRoot, payload.root)
      return result
    },

    'shelf.delete': async (payload) => {
      const env = await repoEnv(payload)
      if (env.isRepo !== true) return { deleted: false }
      return deleteShelf(env.root, requireString(payload, 'id'))
    },

    // ── Scratch Files (Phase 6 Tier 2) ───────────────────────────────────
    'scratch.list': async () => listScratches(),

    'scratch.create': async (payload) => createScratch({
      lang: typeof payload?.lang === 'string' ? payload.lang : 'ts',
      name: typeof payload?.name === 'string' ? payload.name : '',
      content: typeof payload?.content === 'string' ? payload.content : '',
    }),

    // ── Deterministic AI Review & Commit Digest Snapshots ────────────────
    'review.prepare': async (payload) => {
      const env = await repoEnv(payload)
      const mode = ['workspace', 'commit', 'range'].includes(payload?.mode) ? payload.mode : 'workspace'
      const purpose = payload?.purpose === 'commit_message' ? 'commit_message' : 'review'
      return prepareReviewSnapshot({
        env,
        toRepoPath,
        fromRepoPath,
        store: reviewSnapshots,
        mode,
        purpose,
        paths: stringArray(payload, 'paths'),
        commit: typeof payload?.commit === 'string' ? payload.commit : '',
        from: typeof payload?.from === 'string' ? payload.from : '',
        to: typeof payload?.to === 'string' ? payload.to : '',
        diagnostics: Array.isArray(payload?.diagnostics) ? payload.diagnostics : [],
        toolAvailable: reviewTools.isAvailable(),
      })
    },

    'review.query': async (payload) => {
      const rootHint = typeof payload?.root === 'string' && payload.root.trim() !== ''
        ? await authorizedRoot(payload.root)
        : ''
      const text = queryReviewSnapshot(reviewSnapshots, {
        snapshotId: typeof payload?.snapshotId === 'string' ? payload.snapshotId : '',
        action: typeof payload?.action === 'string' ? payload.action : '',
        groupId: payload?.groupId !== undefined ? Number(payload.groupId) : undefined,
        path: typeof payload?.path === 'string' ? payload.path : '',
        hunkOffset: payload?.hunkOffset !== undefined ? Number(payload.hunkOffset) : undefined,
        hunkLimit: payload?.hunkLimit !== undefined ? Number(payload.hunkLimit) : undefined,
        rootHint,
      })
      return { text }
    },

    'scratch.delete': async (payload) => deleteScratch(requireString(payload, 'name')),

  }

  // ── the host service of the contract ───────────────────────────────────
  /**
   * The host service other plugins read (PRD-v6 §3.2).
   *
   * The service is generic: it knows the project the user is working in and
   * the files of that project - nothing about the plugin that consumes it. A
   * consumer reads it with `ctx.get(HOST_SERVICE)` and uses what it needs;
   * the core does not know who that is, and does not have to.
   *
   * @type {import('./contract/host-api.d.ts').WorkbenchHostApi}
   */
  const hostApi = {
    version: CONTRACT_VERSION,

    /**
     * The root of the project the user is working in.
     *
     * @returns {string} the absolute root, '' when no project is open
     */
    getProjectRoot: () => projectRoot,

    /**
     * The root of the scope the core serves.
     *
     * The core knows no scope that is narrower than the project: the scope
     * root is the project root. A plugin that works in a narrower range (an
     * index of a part of the project, for instance) keeps that range to
     * itself.
     *
     * @returns {string} the absolute root, '' when no project is open
     */
    getScopeRoot: () => projectRoot,

    /**
     * Read one file of the project.
     *
     * The path has to be inside the project: a path outside it is refused,
     * exactly as the file routes of the workbench refuse it.
     *
     * @param {string} absolutePath the absolute path of the file
     * @returns {Promise<string>} the content of the file
     */
    readFile: async (absolutePath) => {
      const root = await canonicalRoot(projectRoot)
      const file = await readFileForPreview(root, absolutePath)
      if (file.kind !== 'text') throw new ApiError('bad-request', 'not a text file')
      return file.content
    },

    /**
     * Search the files of the project for a piece of text.
     *
     * The engine is the one of the workbench - the same one the Find in
     * Files window uses, with the same limits.
     *
     * @param {{query: string, caseSensitive?: boolean, wholeWord?: boolean, regexp?: boolean, limit?: number}} options the search
     * @returns {Promise<{files: object[], truncated: boolean}>} the hits, grouped by file
     */
    searchFiles: async (options) => {
      const root = await canonicalRoot(projectRoot)
      const result = await api['fs.search']({
        root,
        query: typeof options?.query === 'string' ? options.query : '',
        caseSensitive: options?.caseSensitive === true,
        wholeWord: options?.wholeWord === true,
        regexp: options?.regexp === true,
        include: typeof options?.include === 'string' ? options.include : undefined,
        exclude: typeof options?.exclude === 'string' ? options.exclude : undefined,
        maxResults: Number.isSafeInteger(options?.limit) ? options.limit : undefined,
      })
      return {
        files: (result.files ?? []).map(file => ({
          path: file.path,
          hits: (file.matches ?? []).map(hit => ({
            line: hit.line,
            column: hit.column,
            text: hit.preview,
            before: hit.before,
            after: hit.after,
            binary: hit.binary === true,
          })),
        })),
        truncated: result.truncated === true,
      }
    },

    /**
     * Subscribe to the changes of the project root.
     *
     * @param {(root: string) => void} cb the listener
     * @returns {() => void} the unsubscribe
     */
    onProjectChanged: (cb) => {
      if (typeof cb !== 'function') return () => {}
      projectListeners.add(cb)
      return () => { projectListeners.delete(cb) }
    },

    /**
     * The health of the core.
     *
     * @returns {{ok: boolean}} the health
     */
    health: () => ({ ok: true }),
  }
  try {
    ctx.provide?.(HOST_SERVICE, hostApi)
  } catch {
    /* fallback to global contract symbol below */
  }
  const hostContractSymbol = Symbol.for(HOST_SERVICE)
  globalThis[hostContractSymbol] = hostApi
  ctx.effect(() => () => {
    if (globalThis[hostContractSymbol] === hostApi) {
      delete globalThis[hostContractSymbol]
    }
  }, 'dsh-ide-workbench: host contract symbol')

  // ── JSON API route ─────────────────────────────────────────────────────
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/ide-workbench/api',
    // The carrier authenticates every request before this handler runs. The
    // fence below still checks the browser markers, but it must not re-run
    // the admission (see the fence).
    auth: 'required',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeError(res, new ApiError('forbidden', 'forbidden', 403))
        return
      }
      if (req.method !== 'POST') {
        writeError(res, new ApiError('method-error', 'method not allowed', 405))
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const method = pathname.startsWith(API_PREFIX) ? pathname.slice(API_PREFIX.length) : undefined
      if (method === undefined || method === '' || method.includes('/')) {
        writeError(res, new ApiError('not-found', 'unknown API method', 404))
        return
      }
      // The signal of the request: a client that goes away (an aborted
      // search) must not leave the host reading the workspace.
      const controller = new AbortController()
      const onClose = () => {
        if (res.writableEnded !== true) controller.abort()
      }
      // A response that cannot report its close (a test double) is no reason
      // to fail the request.
      if (typeof res.on === 'function') res.on('close', onClose)
      try {
        // The settings document holds the project the client is working in:
        // a consumer of the host service has to see it.
        await refreshProjectRoot()
        const payload = await readJsonBody(req)
        const handler = Object.hasOwn(api, method) ? api[method] : undefined
        if (typeof handler !== 'function') throw new ApiError('not-found', `unknown API method "${method}"`, 404)
        // The context of the request travels with the payload: a method that
        // forwards to the host itself (the review of a chat turn) needs the
        // origin of the server and the credentials of the caller.
        const result = await handler(payload, {
          origin: originOf(req),
          headers: req?.headers,
          signal: controller.signal,
        })
        // The client may be gone: an answer to nobody is not written.
        if (res.writableEnded === true || res.destroyed === true) return
        writeOk(res, result)
      } catch (error) {
        // An aborted request has no client left to answer.
        if (controller.signal.aborted === true) return
        writeError(res, error)
      } finally {
        if (typeof res.off === 'function') res.off('close', onClose)
      }
    },
  }), 'dsh-ide-workbench: JSON API')

  // ── the binary route ───────────────────────────────────────────────────
  /**
   * The path a raw request asks for.
   *
   * The path may travel in the query (`?path=…`) or behind the prefix
   * (`/ide-workbench/raw/docs/report.pdf`); the query wins, because it is
   * the form the client builds.
   *
   * @param {URL} url the URL of the request
   * @returns {string} the path, '' when the request asks for none
   */
  const rawPathOf = (url) => {
    const asked = url.searchParams.get('path')
    if (asked !== null && asked !== '') return asked
    if (!url.pathname.startsWith(RAW_PREFIX)) return ''
    const rest = url.pathname.slice(RAW_PREFIX.length).replace(/^\/+/, '')
    if (rest === '') return ''
    try {
      return decodeURIComponent(rest)
    } catch {
      throw new ApiError('bad-request', 'the path of the request is not valid')
    }
  }

  /**
   * Serve the bytes of one document of the workspace.
   *
   * The route answers bytes, not JSON: the PDF of the viewer travels here
   * (PRD-v8 PDF-02). It passes the same fence as the JSON API and the same
   * workspace fence - a path outside of the root is refused, and so is
   * everything that is not a PDF.
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: RAW_PREFIX,
    auth: 'required',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeError(res, new ApiError('forbidden', 'forbidden', 403))
        return
      }
      if (req.method !== 'GET') {
        writeError(res, new ApiError('method-error', 'method not allowed', 405))
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const root = await authorizedRoot(url.searchParams.get('root'))
        const absolute = await resolveRealInside(root, rawPathOf(url), { followLeaf: true })
        let info
        try {
          info = await stat(absolute)
        } catch {
          throw new ApiError('not-found', 'file not found', 404)
        }
        if (!info.isFile()) throw new ApiError('bad-request', 'the path is not a file', 400)
        if (extname(absolute).toLowerCase() !== '.pdf') {
          throw new ApiError('bad-request', 'the binary route serves PDF documents only', 400)
        }
        if (info.size > MAX_PDF_BYTES) {
          throw new ApiError('too-large', `the document exceeds the ${MAX_PDF_BYTES} byte limit`, 413)
        }
        const bytes = await readFile(absolute)
        // The client may be gone: an answer to nobody is not written.
        if (res.writableEnded === true || res.destroyed === true) return
        res.writeHead(200, {
          'content-type': 'application/pdf',
          'content-length': String(bytes.length),
          'cache-control': 'no-store',
        })
        res.end(bytes)
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-ide-workbench: binary route')

  // ── Static package assets (on-demand PDF.js worker) ────────────────────
  let cachedPdfWorkerBytes = null
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ASSETS_PREFIX,
    auth: 'required',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeError(res, new ApiError('forbidden', 'forbidden', 403))
        return
      }
      if (req.method !== 'GET') {
        writeError(res, new ApiError('method-error', 'method not allowed', 405))
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const asset = url.pathname.slice(ASSETS_PREFIX.length).replace(/^\/+/, '')
        if (asset !== 'pdf.worker.mjs') {
          throw new ApiError('not-found', 'asset not found', 404)
        }
        if (cachedPdfWorkerBytes === null) {
          cachedPdfWorkerBytes = await readFile(resolve(PACKAGE_DIR, 'dist', 'pdf.worker.min.mjs'))
        }
        if (res.writableEnded === true || res.destroyed === true) return
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(cachedPdfWorkerBytes.length),
          'cache-control': 'private, max-age=86400',
        })
        res.end(cachedPdfWorkerBytes)
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-ide-workbench: static assets')

  // ── Terminal WebSocket ─────────────────────────────────────────────────
  const wss = new WebSocketServer({ noServer: true })
  // The WebSocket server is a source of errors of its own. An 'error' event
  // without a listener is an uncaught exception, and an uncaught exception
  // ends the DSH host process - a terminal that cannot be opened must not
  // take the whole IDE with it.
  guardEmitter(ctx, wss, 'WebSocket server')

  /** Max scrollback replay kept per persistent workspace terminal (256 KiB). */
  const MAX_TERMINAL_REPLAY_BYTES = 256 * 1024
  /** Detached persistent terminal TTL when no socket reconnects (30 minutes). */
  const PERSISTENT_TERMINAL_IDLE_MS = 30 * 60 * 1000
  /** Micro-frame output coalescing window (4 ms) and immediate flush threshold (32 KiB). */
  const TERMINAL_COALESCE_MS = 4
  const TERMINAL_COALESCE_MAX_BYTES = 32 * 1024
  /** WebSocket bufferedAmount high/low watermarks for PTY output stream backpressure. */
  const TERMINAL_WS_HIGH_WATERMARK = 512 * 1024
  const TERMINAL_WS_LOW_WATERMARK = 128 * 1024
  /** Protocol heartbeat of every terminal socket: 15 s ping, 2 missed pongs terminate. */
  const TERMINAL_PING_INTERVAL_MS = 15 * 1000
  const TERMINAL_PONG_MISS_LIMIT = 2
  /** Frames accepted before a socket is bound to its PTY (settings lookup / spawn). */
  const TERMINAL_EARLY_MAX_FRAMES = 256
  const TERMINAL_EARLY_MAX_BYTES = 64 * 1024
  const TERMINAL_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGTSTP', 'SIGHUP'])
  const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

  /**
   * Bind micro-frame output coalescing and WebSocket backpressure around a PTY
   * `handle.output` stream while enforcing the exact byte cap of `TERM-01..06`.
   */
  const bindTerminalOutputPump = ({ handle, getSocket, limit, getSentBytes, addSentBytes, isTruncated, markTruncated, onChunkCommitted }) => {
    let pendingText = ''
    let pendingBytes = 0
    let coalesceTimer = null
    let backpressureTimer = null
    let paused = false

    const resumeIfDrained = () => {
      if (!paused) return
      const active = getSocket()
      if (active === null || active.readyState !== WebSocket.OPEN || (active.bufferedAmount ?? 0) <= TERMINAL_WS_LOW_WATERMARK) {
        paused = false
        if (backpressureTimer !== null) {
          clearInterval(backpressureTimer)
          backpressureTimer = null
        }
        try { handle.output.resume?.() } catch { /* stream may not be a Readable */ }
      }
    }

    const applyBackpressure = () => {
      const active = getSocket()
      if (active === null || active.readyState !== WebSocket.OPEN) return
      if (!paused && (active.bufferedAmount ?? 0) > TERMINAL_WS_HIGH_WATERMARK && typeof handle.output.pause === 'function') {
        paused = true
        try { handle.output.pause() } catch { paused = false; return }
        if (backpressureTimer === null) {
          backpressureTimer = setInterval(resumeIfDrained, 16)
          backpressureTimer.unref?.()
        }
      }
    }

    const flushPending = () => {
      if (coalesceTimer !== null) {
        clearTimeout(coalesceTimer)
        coalesceTimer = null
      }
      if (pendingText === '') return
      const chunk = pendingText
      pendingText = ''
      pendingBytes = 0
      const active = getSocket()
      if (active !== null && active.readyState === WebSocket.OPEN) {
        active.send(JSON.stringify({ type: 'data', data: chunk }))
        applyBackpressure()
      }
    }

    const queueChunk = (text, byteLength) => {
      onChunkCommitted?.(text, byteLength)
      pendingText += text
      pendingBytes += byteLength
      if (pendingBytes >= TERMINAL_COALESCE_MAX_BYTES) {
        flushPending()
        return
      }
      if (coalesceTimer === null) {
        coalesceTimer = setTimeout(flushPending, TERMINAL_COALESCE_MS)
        coalesceTimer.unref?.()
      }
    }

    const emitTruncatedOnce = () => {
      flushPending()
      if (isTruncated()) return
      markTruncated()
      const active = getSocket()
      if (active !== null && active.readyState === WebSocket.OPEN) {
        active.send(JSON.stringify({ type: 'truncated', bytes: getSentBytes(), limit }))
      }
    }

    handle.output.setEncoding('utf8')
    handle.output.on('data', (chunk) => {
      if (isTruncated()) return
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (text === '') return
      const size = Buffer.byteLength(text, 'utf8')
      const room = limit - getSentBytes()
      if (room <= 0) {
        emitTruncatedOnce()
        return
      }
      if (size <= room) {
        addSentBytes(size)
        queueChunk(text, size)
        return
      }
      const part = sliceUtf8(Buffer.from(text, 'utf8'), room)
      if (part.length > 0) {
        const partText = part.toString('utf8')
        addSentBytes(part.length)
        queueChunk(partText, part.length)
      }
      emitTruncatedOnce()
    })

    const stopPump = () => {
      flushPending()
      if (backpressureTimer !== null) {
        clearInterval(backpressureTimer)
        backpressureTimer = null
      }
      if (paused) {
        paused = false
        try { handle.output.resume?.() } catch { /* ignore */ }
      }
    }

    return { flushPending, stopPump }
  }

  /** Parse one WebSocket frame; malformed frames are ignored. */
  const parseTerminalFrame = (raw) => {
    let frame
    try {
      frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    } catch {
      return null
    }
    return frame !== null && typeof frame === 'object' ? frame : null
  }

  /**
   * The one frame handler both the persistent and the one-shot session use.
   * Input goes through the ordered PTY writer; ping/pong is the application
   * heartbeat the browser needs (its WebSocket API cannot see protocol pongs).
   */
  const createTerminalFrameHandler = ({ handle, writer, send, cols, rows, onTerminate }) => {
    let lastCols = cols
    let lastRows = rows
    // Resize / signal are non-fatal: ConPTY refusing a resize while the shell
    // exits is common and must not replace the terminal with an error screen.
    const report = (error) => {
      send({ type: 'warning', message: errorMessage(error) })
    }
    return (raw) => {
      const frame = parseTerminalFrame(raw)
      if (frame === null) return
      if (frame.type === 'input') {
        if (typeof frame.data === 'string' && frame.data !== '') writer.write(frame.data)
      } else if (frame.type === 'resize') {
        lastCols = clamp(frame.cols, 20, 400, lastCols)
        lastRows = clamp(frame.rows, 5, 200, lastRows)
        try {
          void Promise.resolve(handle.resize(lastCols, lastRows)).catch(report)
        } catch (error) {
          report(error)
        }
      } else if (frame.type === 'signal') {
        if (TERMINAL_SIGNALS.has(frame.signal)) {
          try {
            void Promise.resolve(handle.signalForeground(frame.signal)).catch(report)
          } catch (error) {
            report(error)
          }
        }
      } else if (frame.type === 'terminate') {
        onTerminate?.()
      } else if (frame.type === 'ping') {
        send({ type: 'pong', t: frame.t })
      }
    }
  }

  /**
   * Serve one terminal socket: allocate (or resume when `clientId` is given) a
   * real PTY, stream output, accept input/resize/signal/terminate frames, and
   * clean up cleanly without leaking processes on early disconnect.
   */
  const attachTerminal = async (ws, req) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    guardEmitter(ctx, ws, 'terminal socket')
    let socketClosed = false
    ws.once('close', () => { socketClosed = true })

    // ── protocol heartbeat: 15 s ping, 2 consecutive missed pongs terminate ──
    let missedPongs = 0
    ws.on('pong', () => { missedPongs = 0 })
    const pingTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (missedPongs >= TERMINAL_PONG_MISS_LIMIT) {
        ws.terminate()
        return
      }
      missedPongs += 1
      try { ws.ping() } catch { /* the socket is going away */ }
    }, TERMINAL_PING_INTERVAL_MS)
    pingTimer.unref?.()
    ws.once('close', () => clearInterval(pingTimer))

    // ── Frames are accepted before the session is bound ────────────────────
    // settings.get(), the root fence and spawnTerminal all await; anything the
    // client sends in that window (resize, the first keys) used to be dropped
    // because ws.on('message') was registered only after the spawn. Queue the
    // frames here, bounded, and replay them in order once bound.
    let frameHandler = null
    const earlyFrames = []
    let earlyBytes = 0
    let earlyOverflowNotified = false
    ws.on('message', (raw) => {
      if (frameHandler !== null) {
        frameHandler(raw)
        return
      }
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const bytes = Buffer.byteLength(text, 'utf8')
      if (earlyFrames.length >= TERMINAL_EARLY_MAX_FRAMES || earlyBytes + bytes > TERMINAL_EARLY_MAX_BYTES) {
        // Never drop silently: log once and tell the client with a non-fatal warning.
        if (!earlyOverflowNotified) {
          earlyOverflowNotified = true
          const message = 'terminal input arrived before the session was ready and the queue is full; dropped'
          ctx.logger?.warn?.('dsh-ide-workbench: %s', message)
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'warning', message }))
        }
        return
      }
      earlyFrames.push(text)
      earlyBytes += bytes
    })
    const bindFrames = (handler) => {
      if (frameHandler !== null) return
      frameHandler = handler
      const queued = earlyFrames.splice(0, earlyFrames.length)
      earlyBytes = 0
      for (const raw of queued) handler(raw)
    }

    let handle
    const clientId = (url.searchParams.get('clientId') ?? '').trim()
    const instanceId = (url.searchParams.get('instanceId') ?? '').trim()
    const sinceNumber = Number(url.searchParams.get('since'))
    const resumeSince = Number.isFinite(sinceNumber) && sinceNumber >= 0 ? Math.floor(sinceNumber) : 0
    const knownSession = (url.searchParams.get('session') ?? '').trim()
    const resumePlan = { since: resumeSince, knownSession }
    let sessionId = randomUUID()
    try {
      const current = await settings.get()
      const root = await authorizedRoot(url.searchParams.get('root'))
      const requestedCwd = url.searchParams.get('cwd')
      const cwd = requestedCwd !== null && requestedCwd !== ''
        ? await resolveRealInside(root, requestedCwd, { followLeaf: true })
        : root
      const cols = clamp(url.searchParams.get('cols'), 20, 400, 80)
      const rows = clamp(url.searchParams.get('rows'), 5, 200, 24)

      // ── Resume an existing persistent workspace terminal across DSH Session switches ──
      // The `instanceId` names one page load of the store: a refreshed page
      // starts with a new id and must never attach to a PTY a previous page
      // left behind (its cwd/shell would be ignored and a stuck PTY reused).
      if (clientId !== '') {
        const existing = persistentTerminals.get(clientId)
        if (existing !== undefined && !existing.exited
          && existing.instanceId === instanceId
          && samePath(existing.root, root)) {
          if (socketClosed || ws.readyState !== WebSocket.OPEN) return
          existing.attachSocket(ws, cols, rows, bindFrames, resumePlan)
          return
        }
        if (existing !== undefined) existing.dispose()
      }

      const shells = shellCandidates()
      const requestedShell = url.searchParams.get('shell') ?? current.terminal.shell
      const shell = shells.find(item => item.id === requestedShell) ?? shells[0]
      if (shell === undefined) throw new ApiError('terminal-unavailable', 'no supported shell was found')
      handle = await ctx.subprocess.spawnTerminal({
        argv: shellArgv(shell.id, shell.path),
        cwd,
        env: terminalEnv(),
        rows,
        cols,
        terminalType: 'xterm-256color',
        graceMs: 2000,
      })
      if (socketClosed || ws.readyState !== WebSocket.OPEN) {
        void Promise.resolve(handle.terminate()).catch((error) => {
          ctx.logger?.warn?.('dsh-ide-workbench: terminal %s terminate failed: %s', sessionId, errorMessage(error))
        })
        return
      }
      terminals.set(sessionId, handle)
      const info = { id: sessionId, shell: { id: shell.id, label: shell.label, path: shell.path }, cwd, root }
      const limit = terminalOutputLimit(current)

      if (clientId !== '') {
        const record = {
          id: sessionId,
          clientId,
          instanceId,
          root,
          info,
          handle,
          limit,
          ws: null,
          sentBytes: 0,
          truncated: false,
          exited: false,
          degraded: false,
          replayChunks: [],
          replayBytes: 0,
          idleTimer: null,
          pump: null,
          writer: null,
          send(frame) {
            if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(JSON.stringify(frame))
            }
          },
          reportError(error) {
            this.degraded = true
            this.send({ type: 'error', message: errorMessage(error) })
          },
          pushReplay(text, byteSize) {
            this.replayChunks.push({ text, byteSize })
            this.replayBytes += byteSize
            while (this.replayBytes > MAX_TERMINAL_REPLAY_BYTES && this.replayChunks.length > 1) {
              const removed = this.replayChunks.shift()
              this.replayBytes -= removed.byteSize
            }
          },
          dispose() {
            this.pump?.stopPump()
            this.writer?.dispose()
            if (this.idleTimer !== null) {
              clearTimeout(this.idleTimer)
              this.idleTimer = null
            }
            if (persistentTerminals.get(this.clientId) === this) persistentTerminals.delete(this.clientId)
            terminals.delete(this.id)
            const active = this.ws
            this.ws = null
            if (active !== null && active.readyState === WebSocket.OPEN) active.close()
            if (!this.exited) {
              this.exited = true
              void this.handle.terminate().catch((error) => {
                ctx.logger?.warn?.('dsh-ide-workbench: terminal %s terminate failed: %s', sessionId, errorMessage(error))
              })
            }
          },
          attachSocket(socket, nextCols, nextRows, bind, resume) {
            if (this.idleTimer !== null) {
              clearTimeout(this.idleTimer)
              this.idleTimer = null
            }
            // Flush coalesced output BEFORE switching the socket. The chunk
            // is already recorded in replayChunks/sentBytes; flushing while
            // the old socket (or null) is still current means it goes there
            // or is dropped, and the coalesce timer is cleared - the replay
            // below is the only copy the new socket receives.
            this.pump?.flushPending()
            const previous = this.ws
            this.ws = socket
            if (previous !== null && previous !== socket && previous.readyState === WebSocket.OPEN) {
              previous.close()
            }
            // Replay only what this tab has not received yet. `since` is the
            // number of output bytes the xterm already displayed; `session`
            // names the PTY it came from. A different PTY or a gap older
            // than the replay ring resets the screen instead.
            const ringStart = this.sentBytes - this.replayBytes
            let reset = false
            let baseOffset = ringStart
            if (resume !== undefined && resume !== null) {
              const since = Number.isFinite(resume.since) ? Math.max(0, resume.since) : 0
              const knownSession = typeof resume.knownSession === 'string' ? resume.knownSession : ''
              if (knownSession !== '' && knownSession !== this.id) {
                reset = true
              } else if (since > this.sentBytes || since < ringStart) {
                reset = true
              } else {
                baseOffset = since
              }
            }
            const resumed = this.replayChunks.length > 0 || this.sentBytes > 0
            this.send({ type: 'ready', info: this.info, resumed, reset, baseOffset, degraded: this.degraded })
            if (baseOffset < this.sentBytes) {
              for (const text of replayTextsFromOffset(this.replayChunks, this.sentBytes, this.replayBytes, baseOffset)) {
                this.send({ type: 'data', data: text })
              }
            }
            if (this.truncated) {
              this.send({ type: 'truncated', bytes: this.sentBytes, limit: this.limit })
            }
            void Promise.resolve(this.handle.resize(nextCols, nextRows)).catch((error) => {
              this.send({ type: 'warning', message: errorMessage(error) })
            })
            const handleFrame = createTerminalFrameHandler({
              handle: this.handle,
              writer: this.writer,
              send: (frame) => this.send(frame),
              cols: nextCols,
              rows: nextRows,
              onTerminate: () => this.dispose(),
            })
            bind((raw) => {
              if (this.ws !== socket) return
              handleFrame(raw)
            })
            socket.on('close', () => {
              if (this.ws !== socket) return
              this.ws = null
              if (!this.exited && persistentTerminals.get(this.clientId) === this) {
                this.idleTimer = setTimeout(() => this.dispose(), PERSISTENT_TERMINAL_IDLE_MS)
                this.idleTimer.unref?.()
              }
            })
          },
        }
        record.writer = createPtyWriter(handle, {
          timeoutMs: PTY_WRITE_TIMEOUT_MS,
          onStall: (message) => {
            ctx.logger?.warn?.('dsh-ide-workbench: terminal %s %s', sessionId, message)
            record.degraded = true
            record.send({ type: 'input-stalled' })
          },
          onResumed: () => {
            record.degraded = false
            record.send({ type: 'input-resumed' })
          },
          onError: (message) => {
            ctx.logger?.warn?.('dsh-ide-workbench: terminal %s write failed: %s', sessionId, message)
            record.send({ type: 'warning', message })
          },
          onOverflow: (message) => {
            ctx.logger?.warn?.('dsh-ide-workbench: terminal %s %s', sessionId, message)
            record.send({ type: 'warning', message })
          },
        })
        persistentTerminals.set(clientId, record)
        record.pump = bindTerminalOutputPump({
          handle,
          getSocket: () => record.ws,
          limit: record.limit,
          getSentBytes: () => record.sentBytes,
          addSentBytes: (delta) => { record.sentBytes += delta },
          isTruncated: () => record.truncated,
          markTruncated: () => { record.truncated = true },
          onChunkCommitted: (text, byteLength) => record.pushReplay(text, byteLength),
        })
        handle.output.on('error', (error) => {
          record.pump?.flushPending()
          record.reportError(error)
        })
        handle.done.then((outcome) => {
          record.pump?.stopPump()
          record.writer?.dispose()
          record.exited = true
          record.send({ type: 'exit', exitCode: outcome.exitCode, signal: outcome.signal })
          const active = record.ws
          record.ws = null
          if (record.idleTimer !== null) clearTimeout(record.idleTimer)
          if (persistentTerminals.get(clientId) === record) persistentTerminals.delete(clientId)
          terminals.delete(sessionId)
          active?.close()
        }).catch((error) => {
          record.pump?.stopPump()
          record.writer?.dispose()
          record.exited = true
          record.reportError(error)
          const active = record.ws
          record.ws = null
          if (record.idleTimer !== null) clearTimeout(record.idleTimer)
          if (persistentTerminals.get(clientId) === record) persistentTerminals.delete(clientId)
          terminals.delete(sessionId)
          active?.close()
        })
        record.attachSocket(ws, cols, rows, bindFrames, resumePlan)
        return
      }

      const send = (frame) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame))
      }
      // A one-shot session always starts a brand-new PTY: a tab that had a
      // previous screen clears it when the session id it knew was different.
      send({
        type: 'ready',
        info,
        resumed: false,
        reset: knownSession !== '' || resumeSince > 0,
        baseOffset: 0,
        degraded: false,
      })
      let sentBytes = 0
      let truncated = false
      const pump = bindTerminalOutputPump({
        handle,
        getSocket: () => ws,
        limit,
        getSentBytes: () => sentBytes,
        addSentBytes: (delta) => { sentBytes += delta },
        isTruncated: () => truncated,
        markTruncated: () => { truncated = true },
      })
      const writer = createPtyWriter(handle, {
        timeoutMs: PTY_WRITE_TIMEOUT_MS,
        onStall: (message) => {
          ctx.logger?.warn?.('dsh-ide-workbench: terminal %s %s', sessionId, message)
          send({ type: 'input-stalled' })
        },
        onResumed: () => {
          send({ type: 'input-resumed' })
        },
        onError: (message) => {
          ctx.logger?.warn?.('dsh-ide-workbench: terminal %s write failed: %s', sessionId, message)
          send({ type: 'warning', message })
        },
        onOverflow: (message) => {
          ctx.logger?.warn?.('dsh-ide-workbench: terminal %s %s', sessionId, message)
          send({ type: 'warning', message })
        },
      })
      const reportError = (error) => {
        send({ type: 'error', message: errorMessage(error) })
      }
      handle.output.on('error', (error) => {
        pump.flushPending()
        reportError(error)
      })
      handle.done.then((outcome) => {
        pump.stopPump()
        writer.dispose()
        send({ type: 'exit', exitCode: outcome.exitCode, signal: outcome.signal })
        ws.close()
      }).catch((error) => {
        pump.stopPump()
        writer.dispose()
        reportError(error)
        ws.close()
      })

      const handleFrame = createTerminalFrameHandler({
        handle,
        writer,
        send,
        cols,
        rows,
        onTerminate: () => {
          // A terminate frame ends this one-shot session: closing the socket
          // runs the same cleanup path as a client disconnect.
          ws.close()
        },
      })
      bindFrames(handleFrame)
      ws.on('close', () => {
        writer.dispose()
        pump.stopPump()
        terminals.delete(sessionId)
        void Promise.resolve(handle.terminate()).catch((error) => {
          ctx.logger?.warn?.('dsh-ide-workbench: terminal %s terminate failed: %s', sessionId, errorMessage(error))
        })
      })
    } catch (error) {
      const message = errorMessage(error)
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', message }))
      ws.close()
      if (handle !== undefined) {
        terminals.delete(sessionId)
        void Promise.resolve(handle.terminate()).catch((terminateError) => {
          ctx.logger?.warn?.('dsh-ide-workbench: terminal %s terminate failed: %s', sessionId, errorMessage(terminateError))
        })
      }
    }
  }

  ctx.effect(() => ctx.webServer.registerUpgrade({
    path: WS_PATH,
    auth: 'required',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        void attachTerminal(ws, req)
      })
    },
  }), 'dsh-ide-workbench: terminal WebSocket')

  // ── error boundary ─────────────────────────────────────────────────────
  // A broken feature must never take the whole IDE down with it. The
  // boundary is an effect, so it goes away with the plugin and leaves no
  // listener behind in the host.
  //
  // The boundary itself is the one of the contract: there is exactly one
  // handler for `uncaughtException` in the process, and every plugin of the
  // family claims the faults of its own sources through the registry. The
  // core claims the directory of its own sources - a fault of the core is
  // contained, a fault of the host stays the business of the host.
  ctx.effect(() => installPluginFaultBoundary(ctx, PLUGIN_DIR, (error) => {
    // A fault of the core is contained: the feature that broke is lost, the
    // IDE keeps running. There is nothing else to do - the core has no
    // session of its own to degrade.
    ctx.logger?.error?.(
      'dsh-ide-workbench: contained a fault of the core: %s',
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    )
  }), 'dsh-ide-workbench: error boundary')

  // ── teardown ───────────────────────────────────────────────────────────
  ctx.effect(() => () => {
    for (const client of wss.clients) client.close()
    wss.close()
    for (const [, record] of [...persistentTerminals]) {
      record.dispose()
    }
    for (const [id, handle] of terminals) {
      terminals.delete(id)
      void handle.terminate().catch(() => {})
    }
    projectListeners.clear()
    reviewTools.dispose()
    reviewSnapshots.clear()
    // The watch on the work trees belongs to the plugin: it closes with it,
    // and no handle of the host process outlives the plugin.
    statusCache.clear()
  }, 'dsh-ide-workbench: teardown')

  ctx.effect(() => {
    // The project root is read once at the start, so that a consumer of the
    // host service gets an answer before the first request comes in.
    void refreshProjectRoot()
    return () => {}
  }, 'dsh-ide-workbench: project root')

  ctx.effect(() => {
    ctx.logger?.info?.('dsh-ide-workbench ready (API %s, terminal %s)', API_PREFIX, WS_PATH)
    return () => {}
  }, 'dsh-ide-workbench: announce')
}
