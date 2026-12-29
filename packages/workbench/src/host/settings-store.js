/**
 * Durable plugin settings.
 *
 * DSH has no "plugin KV" service in this build; the profile directory is the
 * one durable, profile-scoped location every deployment has. One JSON file per
 * profile, written atomically (temp + rename), read once and cached in memory.
 */
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ApiError } from './wire.js'

/**
 * The settings schema version this build writes.
 *
 * The number went DOWN once (5 to 3), and that was not a rollback: the file
 * format changed. The document of the core no longer carries the section of
 * the code intelligence plugin, and the version said so - a document written
 * by that build is not a document of the old schema any more, even though it
 * has fewer keys.
 *
 * Version 4 (the V6 enhancements) adds two keys and nothing else:
 * `git.wordLevel` (word-level highlighting, on by default) and
 * `layout.entrySide` (`'left'` or `'right'`: where the four tool-window
 * entries sit). The migration is the deep merge below: a version-3 document
 * has neither key, every missing key is filled from DEFAULT_SETTINGS, and
 * every key the document does carry - above all the settings of the user -
 * is kept. Reading an old file is therefore additive, never destructive.
 *
 * Version 5 (PRD-v8 SET-03) adds one key and nothing else: `ui.density`
 * (`'comfortable'` or `'compact'`: how much room every row of the settings
 * page takes). A version-4 document has no `ui.density`, the deep merge
 * fills it from DEFAULT_SETTINGS, and every other key of the user survives -
 * the same additive rule as version 4 followed.
 *
 * Version 6 REMOVES the keys that nothing reads. A setting that no code
 * reads is worse than a missing one: the user changes it and nothing
 * happens, and the page would offer it as if it worked. The keys are
 * dropped from the defaults and taken out of a document that still carries
 * them - the only destructive step this store ever takes, and the backup
 * of the file (written on a version change) holds the old document.
 */
export const SETTINGS_VERSION = 6

/**
 * The keys of the settings document that no code reads.
 *
 * Every key of this list was a default that nothing ever looked at: the
 * workbench never read it, so changing it did nothing. They are removed
 * instead of being left in the document as a promise the IDE cannot keep.
 *
 * The keys of the OTHER plugin are not here: they are taken out of the
 * document of the core and written back to the file (see `FOREIGN_SECTION`).
 *
 * @type {ReadonlyArray<[string, string]>} the section and the key
 */
export const DEAD_SETTINGS = Object.freeze([
  ['editor', 'wordWrap'],
  ['git', 'diffStyle'],
  ['git', 'structuralOnly'],
  ['git', 'logPageSize'],
  ['terminal', 'cwdMode'],
  ['delete', 'confirm'],
  ['ui', 'showStatusBar'],
  ['shortcuts', 'compare'],
  ['shortcuts', 'renameRefs'],
  ['shortcuts', 'searchEverywhere'],
  ['shortcuts', 'revertCommit'],
  ['shortcuts', 'openEntry'],
])

/**
 * The keys of the settings document that belong to another plugin.
 *
 * The core does not know the code intelligence plugin: it knows only that
 * these keys are not its own. The migration takes them out of the document
 * the core works with, and the store puts them back into the FILE on the
 * next write - so a user who downgrades the IDE keeps the settings of the
 * other plugin (PRD-v6 §7).
 */
const FOREIGN_SECTION = 'lsp'

/** The shortcuts of the document that belong to another plugin. */
const FOREIGN_SHORTCUTS = Object.freeze(['findUsages', 'findUsagesText', 'goToDefinition', 'complete'])

/**
 * The default cap of the output of one terminal session, in bytes (8 MiB).
 *
 * The output of a terminal used to reach the renderer without a limit, and a
 * `cat` of a big file filled the heap of the browser until the whole IDE
 * died with it (PRD-v8 TERM-01). The cap is a setting, so a document can
 * carry anything - and a value that is not a positive number is not a cap.
 */
export const DEFAULT_TERMINAL_OUTPUT_LIMIT = 8 * 1024 * 1024

/** Deep defaults; a saved document is merged over this at load time. */
export const DEFAULT_SETTINGS = {
  version: SETTINGS_VERSION,
  /** Last root the user worked in (absolute path). */
  lastRoot: '',
  idea: { path: '' },
  webstorm: { path: '' },
  vscode: { path: '' },
  git: {
    path: '',
    colors: true,
    commitTemplate: '',
    /**
     * Word-level highlighting of the changed lines of a diff (the 'Aa'
     * button). On by default (V6): reading the file with `!== false` keeps an
     * old document - and a document that has not loaded yet - enabled, and
     * only the explicit `false` of the user who turned it off disables it.
     */
    wordLevel: true,
  },
  terminal: {
    /** 'auto' or a shell id from terminal.shells. */
    shell: 'auto',
    copyOnSelect: false,
    fontSize: 13,
    /**
     * The cap of the output of one terminal session, in bytes.
     *
     * The bytes of a session travel into the renderer of the IDE, so the
     * stream has to end somewhere (PRD-v8 TERM-01). The session survives the
     * cap - only the output stops.
     */
    outputLimitBytes: DEFAULT_TERMINAL_OUTPUT_LIMIT,
  },
  project: {
    alwaysSelectOpened: true,
    showHidden: true,
    /** List .gitignore'd entries (greyed) in the tree. */
    showIgnored: false,
    /** IDEA "Open files with single click": single click opens a preview tab. */
    singleClickOpen: false,
    /** Directories treated as excluded (yellow-brown background). */
    excluded: [],
    /** Per-path file type overrides (`{ path: kind }`). */
    fileTypes: {},
  },
  editor: {
    keymap: 'jetbrains',
    autoSave: 'off',
    fontSize: 13,
    sideBySide: true,
    highlight: true,
    /**
     * 'auto' = editable up to editableMaxBytes, read-only above it.
     * 'editable' / 'readonly' force one mode. `defaultReadOnly` is kept for
     * documents written by 0.3.x (read-only when true, but 'auto' wins).
     */
    openMode: 'auto',
    editableMaxBytes: 1 << 20,
    /** @deprecated V2 behaviour; migrated by the client to openMode. */
    defaultReadOnly: true,
    /** Markdown files open rendered rather than as source. */
    markdownPreview: true,
  },
  commit: {
    groupByDirectory: false,
    testCommand: '',
    cleanupCommand: '',
    optimizeImportsCommand: '',
  },
  /** Where links to files in the conversation open. */
  links: {
    /** 'ide' = this plugin's workbench; 'sidebar' = DSH's own right-sidebar preview. */
    chatFiles: 'ide',
  },
  /** Tool-window layout, per tool: dock side, mode, pin/auto-hide, size. */
  layout: {
    /**
     * Where the four tool-window entries (Project / Commit / Git / Terminal)
     * live: the vertical stripe on the left edge, or the mirror image on the
     * right edge.
     *
     * The default is 'right' (V6): the workbench is usually docked beside the
     * conversation, and 'right' keeps the chat next to the code instead of
     * putting the file tree between them. 'left' is the layout every version
     * up to 0.5.1 shipped, and it keeps working exactly as before.
     */
    entrySide: 'right',
    tools: {
      project: { dock: 'left', mode: 'docked', pinned: true, autoHide: false, size: 300 },
      commit: { dock: 'left', mode: 'docked', pinned: true, autoHide: false, size: 300 },
      terminal: { dock: 'bottom', mode: 'docked', pinned: true, autoHide: false, size: 270 },
      git: { dock: 'bottom', mode: 'docked', pinned: true, autoHide: false, size: 270 },
    },
    floating: {},
    split: {},
  },
  /** Changelists per workspace root (client-side grouping only). */
  changelists: {},
  /** Local-history retention policy. */
  history: { maxPerFile: 100, maxBytes: 209715200, maxDays: 90 },
  delete: { useRecycleBin: true },
  ui: {
    /**
     * The density of the settings page (PRD-v8 SET-03).
     *
     * 'comfortable' is the default: every row carries its own explanation,
     * and the explanation is what makes a setting findable. 'compact' drops
     * the extra room of the rows for the screens that are short.
     */
    density: 'comfortable',
  },
  shortcuts: {
    project: 'Alt+1',
    commit: 'Alt+0',
    git: 'Alt+9',
    terminal: 'Alt+F12',
    focusCommit: 'Ctrl+K',
    push: 'Ctrl+Shift+K',
    synchronize: 'Ctrl+Alt+Y',
    findInFiles: 'Ctrl+Shift+R',
    /** Fallback because some Electron shells swallow Ctrl+Shift+… combos. */
    findInFilesAlt: 'Ctrl+Alt+F',
    openCommitDetail: 'Ctrl+Alt+D',
    quickOpen: 'Ctrl+Shift+N',
    rename: 'F2',
    duplicate: 'F5',
    move: 'F6',
    delete: 'Delete',
    hideAll: 'Ctrl+Shift+F12',
    jumpToSource: 'F4',
  },
  /** Selected IDE project root per workspace root. */
  projectRoots: {},
  /** Per-project UI state: expanded dirs, open tabs, dock geometry. */
  workspaceState: {},
}

/**
 * The profile directory the running app was actually booted for.
 *
 * `DSH_PROFILE_DIR` is inherited from whatever shell started the process, so
 * it is only correct when the launcher set it for THIS process. A DSH instance
 * started from a terminal of another DSH (or from a fixture script) carries the
 * variable of the OTHER profile - and a settings write would then land in that
 * profile's directory. The host publishes the truth as the `profileContext`
 * service (`{ name, dir }`, provided by the CLI before the plugins mount), and
 * `apply()` records it here before the first write.
 *
 * Kept as a module-level value because `settingsFile()` is a plain function
 * (the tests call it without a context); `''` means "no context yet, use the
 * environment".
 * @type {string}
 */
let bootedProfileDir = ''

/**
 * Record the profile directory of the running app (or forget it with `''`).
 * @param {string} [directory] the directory the app was booted for
 */
export function setProfileBase(directory) {
  bootedProfileDir = typeof directory === 'string' ? directory.trim() : ''
}

/** The directory of the active DSH profile (falls back to the home install). */
export function profileBase() {
  // The booted profile wins over the variable: the variable may describe a
  // different profile than the one this process serves (see above).
  if (bootedProfileDir !== '') return bootedProfileDir
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir !== '') return profileDir
  const dshHome = process.env.DSH_HOME
  if (typeof dshHome === 'string' && dshHome !== '') return dshHome
  return join(homedir(), '.dsh')
}

/** Absolute settings file path. */
export function settingsFile() {
  return join(profileBase(), 'ide-workbench', 'settings.json')
}

/**
 * Separate file for high-frequency transient per-project UI layout state
 * (expanded directories, open tabs, dock widths/heights). Keeping it out of
 * `settings.json` stops 700 ms UI layout saves from rewriting user preferences.
 */
export function workspaceStateFile() {
  return join(profileBase(), 'ide-workbench', 'workspace-state.json')
}

/**
 * Safe project-scoped settings file path (`<workspaceRoot>/.dsh/ide-workbench.json`).
 * @param {string} workspaceRoot
 */
export function projectSettingsFile(workspaceRoot) {
  return join(workspaceRoot, '.dsh', 'ide-workbench.json')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Recursive merge of `patch` into a clone of `base` (guarded against prototype pollution). */
export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return base
  const output = isPlainObject(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue
    if (isPlainObject(value) && isPlainObject(output[key])) output[key] = deepMerge(output[key], value)
    else output[key] = value
  }
  return output
}

/**
 * Rewrite the shortcut combos that PRD-v4 moved.
 *
 * The global find moved to `Ctrl+Shift+R`; a document written before that
 * still carries the old combo, and keeping it would make `Ctrl+Shift+F` open
 * the global view again — the one thing the change must prevent. Only the
 * exact legacy combo is rewritten, so a shortcut the user picked themselves
 * is never touched, and nothing else in the document is migrated.
 * @param {any} value the merged settings document
 * @returns {any} the same document, migrated in place
 */
export function migrateLegacyShortcuts(value) {
  if (!isPlainObject(value) || !isPlainObject(value.shortcuts)) return value
  if (value.shortcuts.findInFiles === 'Ctrl+Shift+F') value.shortcuts.findInFiles = 'Ctrl+Shift+R'
  return value
}

/**
 * The densities the settings page knows.
 *
 * A value that is not one of them is not a density: the document of the
 * profile is a file the user may edit, and a broken value falls back to the
 * default instead of reaching the panel as a broken control.
 */
export const SETTINGS_DENSITIES = Object.freeze(['comfortable', 'compact'])
export const SETTINGS_KEYMAPS = Object.freeze(['jetbrains', 'vscode'])
export const SETTINGS_AUTOSAVE_MODES = Object.freeze(['off', 'focusChange', 'afterDelay'])

/**
 * Take the settings that nothing reads out of a document.
 *
 * The keys of `DEAD_SETTINGS` are not in the defaults any more, but a
 * document written before they were removed still carries them. A key that
 * nothing reads is a promise the IDE cannot keep, so it is dropped here -
 * the backup of the file (written on a version change) keeps the old
 * document.
 *
 * @param {any} value the merged settings document
 * @returns {any} the same document, migrated in place
 */
export function dropDeadSettings(value) {
  if (!isPlainObject(value)) return value
  for (const [section, key] of DEAD_SETTINGS) {
    const group = value[section]
    if (!isPlainObject(group)) continue
    delete group[key]
    // A section that held nothing but a dead key is gone with it.
    if (Object.keys(group).length === 0) delete value[section]
  }
  return value
}

/**
 * Migrate a settings document to the schema of this build.
 *
 * The migration is additive and never destructive: a key the document does
 * not carry is filled from the defaults, a key it does carry is kept - and a
 * value that is not a value of its kind (the file is a file the user may
 * edit) falls back to the default instead of reaching the panel as a broken
 * control.
 *
 * @param {any} value the merged settings document
 * @returns {any} the same document, migrated in place
 */
export function migrateSettings(value) {
  if (!isPlainObject(value)) return value
  migrateLegacyShortcuts(value)
  dropDeadSettings(value)
  if (!isPlainObject(value.ui)) {
    value.ui = { ...DEFAULT_SETTINGS.ui }
  } else if (!SETTINGS_DENSITIES.includes(value.ui.density)) {
    value.ui.density = DEFAULT_SETTINGS.ui.density
  }
  if (isPlainObject(value.editor)) {
    if (value.editor.keymap !== undefined && !SETTINGS_KEYMAPS.includes(value.editor.keymap)) {
      value.editor.keymap = DEFAULT_SETTINGS.editor.keymap
    }
    if (value.editor.autoSave !== undefined && !SETTINGS_AUTOSAVE_MODES.includes(value.editor.autoSave)) {
      value.editor.autoSave = DEFAULT_SETTINGS.editor.autoSave
    }
  }
  return value
}

/**
 * Take the keys of the other plugin out of a settings document.
 *
 * The core works with a document that holds its own settings only, and the
 * keys of the code intelligence plugin are not its own. They are dropped
 * EXPLICITLY here - not by accident, and not by the merge over the defaults:
 * a document that still carried them would make the core read settings it
 * does not own, and the settings page of the core would show them.
 *
 * The keys are not removed from the FILE: the store keeps them aside and
 * writes them back, so a user who downgrades the IDE finds the settings of
 * the other plugin where they left them (PRD-v6 §7).
 *
 * @param {any} value the merged settings document
 * @returns {any} the same document, migrated in place
 */
export function dropForeignSettings(value) {
  if (!isPlainObject(value)) return value
  delete value[FOREIGN_SECTION]
  if (isPlainObject(value.shortcuts)) {
    for (const key of FOREIGN_SHORTCUTS) delete value.shortcuts[key]
  }
  return value
}

/**
 * The keys of the other plugin, as the document on the disk carried them.
 *
 * They are kept aside when the document is read, and put back into the file
 * on the next write: the core does not use them, but it must not destroy
 * them either.
 *
 * @param {any} parsed the document read from the file
 * @returns {{section?: any, shortcuts?: Record<string, any>}|null} the kept keys
 */
function foreignSettingsOf(parsed) {
  if (!isPlainObject(parsed)) return null
  const kept = {}
  if (Object.hasOwn(parsed, FOREIGN_SECTION)) kept.section = parsed[FOREIGN_SECTION]
  if (isPlainObject(parsed.shortcuts)) {
    const shortcuts = {}
    for (const key of FOREIGN_SHORTCUTS) {
      if (Object.hasOwn(parsed.shortcuts, key)) shortcuts[key] = parsed.shortcuts[key]
    }
    if (Object.keys(shortcuts).length > 0) kept.shortcuts = shortcuts
  }
  return Object.keys(kept).length > 0 ? kept : null
}

/**
 * The cap of the output of one terminal session, read from a document.
 *
 * The document is a file the user can edit, so the value can be anything:
 * a number is a cap, everything else is not. A missing value, a string that
 * is not a number and a cap of zero bytes all fall back to the default -
 * a cap of zero would silence the terminal, which is not what a broken
 * setting may do.
 *
 * @param {any} document the settings document
 * @returns {number} the cap in bytes
 */
export function terminalOutputLimit(document) {
  const value = document?.terminal?.outputLimitBytes
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_TERMINAL_OUTPUT_LIMIT
  return Math.trunc(number)
}

const ALLOWED_OPEN_MODES = new Set(['auto', 'editable', 'readonly'])

/**
 * Extract ONLY safe, non-executable project conventions from an untrusted
 * `<workspaceRoot>/.dsh/ide-workbench.json` document.
 *
 * Security boundary: executable paths and shell commands (`git.path`,
 * `idea/webstorm/vscode.path`, `commit.*Command`, `terminal.shell`,
 * `delete.useRecycleBin`, `lastRoot`, `projectRoots`, `workspaceState`) are
 * strictly stripped so cloning a repository can NEVER trigger RCE or redirect
 * host binaries.
 *
 * @param {unknown} raw parsed JSON from `.dsh/ide-workbench.json`
 * @returns {Record<string, any>} sanitized overlay safe to merge over user settings
 */
export function sanitizeProjectOverlay(raw) {
  if (!isPlainObject(raw)) return {}
  const overlay = {}

  if (isPlainObject(raw.project)) {
    const project = {}
    if (typeof raw.project.showHidden === 'boolean') project.showHidden = raw.project.showHidden
    if (typeof raw.project.showIgnored === 'boolean') project.showIgnored = raw.project.showIgnored
    if (typeof raw.project.alwaysSelectOpened === 'boolean') project.alwaysSelectOpened = raw.project.alwaysSelectOpened
    if (typeof raw.project.singleClickOpen === 'boolean') project.singleClickOpen = raw.project.singleClickOpen
    if (Array.isArray(raw.project.excluded)) {
      project.excluded = raw.project.excluded
        .filter(item => typeof item === 'string' && item !== '' && !item.includes('\0'))
        .slice(0, 200)
    }
    if (isPlainObject(raw.project.fileTypes)) {
      const fileTypes = {}
      for (const [k, v] of Object.entries(raw.project.fileTypes)) {
        if (FORBIDDEN_MERGE_KEYS.has(k)) continue
        if (typeof v === 'string' && v !== '' && !v.includes('\0')) fileTypes[k] = v
      }
      project.fileTypes = fileTypes
    }
    if (Object.keys(project).length > 0) overlay.project = project
  }

  if (isPlainObject(raw.git)) {
    const git = {}
    if (typeof raw.git.colors === 'boolean') git.colors = raw.git.colors
    if (typeof raw.git.wordLevel === 'boolean') git.wordLevel = raw.git.wordLevel
    if (typeof raw.git.commitTemplate === 'string' && raw.git.commitTemplate.length <= 16_384 && !raw.git.commitTemplate.includes('\0')) {
      git.commitTemplate = raw.git.commitTemplate
    }
    if (Object.keys(git).length > 0) overlay.git = git
  }

  if (isPlainObject(raw.editor)) {
    const editor = {}
    if (typeof raw.editor.fontSize === 'number' && Number.isFinite(raw.editor.fontSize) && raw.editor.fontSize >= 8 && raw.editor.fontSize <= 48) {
      editor.fontSize = raw.editor.fontSize
    }
    if (typeof raw.editor.sideBySide === 'boolean') editor.sideBySide = raw.editor.sideBySide
    if (typeof raw.editor.highlight === 'boolean') editor.highlight = raw.editor.highlight
    if (typeof raw.editor.markdownPreview === 'boolean') editor.markdownPreview = raw.editor.markdownPreview
    if (typeof raw.editor.openMode === 'string' && ALLOWED_OPEN_MODES.has(raw.editor.openMode)) {
      editor.openMode = raw.editor.openMode
    }
    if (Object.keys(editor).length > 0) overlay.editor = editor
  }

  if (isPlainObject(raw.commit)) {
    const commit = {}
    if (typeof raw.commit.groupByDirectory === 'boolean') commit.groupByDirectory = raw.commit.groupByDirectory
    if (Object.keys(commit).length > 0) overlay.commit = commit
  }

  return overlay
}

/**
 * Read and sanitize `<workspaceRoot>/.dsh/ide-workbench.json` if present.
 * Missing or malformed files resolve to `{}` without throwing.
 * @param {string} workspaceRoot
 * @returns {Promise<Record<string, any>>}
 */
export async function readProjectSettingsOverlay(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') return {}
  try {
    const text = await readFile(projectSettingsFile(workspaceRoot), 'utf8')
    return sanitizeProjectOverlay(JSON.parse(text))
  } catch {
    return {}
  }
}

/**
 * One settings document for the lifetime of the plugin fiber.
 */
export class SettingsStore {
  /**
   * @param {any} [ctx] the context of the host; it carries the logger of
   *   the plugin, which takes the warning of a write that failed
   */
  constructor(ctx = null) {
    this.value = DEFAULT_SETTINGS
    this.ready = null
    this.pending = Promise.resolve()
    this.ctx = ctx ?? null
    /**
     * The keys of the other plugin, as the file carried them.
     *
     * The core does not use them, but it must not destroy them: they are put
     * back into the file on every write.
     * @type {{section?: any, shortcuts?: Record<string, any>}|null}
     */
    this.foreign = null
  }

  /**
   * Load (once) and return the current document.
   *
   * The document is read from the disk only once, but the answer is always
   * the CURRENT one: a write replaces the document, and a reader that got
   * the document of the first load would act on a decision the file does
   * not know any more.
   */
  async get() {
    if (this.ready === null) this.ready = this.#load()
    await this.ready
    return this.value
  }

  /**
   * Read the document of the profile, migrate it and keep it in the memory.
   *
   * A document that cannot be read is not a reason to refuse the work: the
   * defaults are a working state, and the next write replaces the file.
   * @returns {Promise<object>} the document of the profile
   */
  async #load() {
    let externalState = {}
    try {
      const stateText = await readFile(workspaceStateFile(), 'utf8')
      const parsedState = JSON.parse(stateText)
      if (isPlainObject(parsedState?.workspaceState)) {
        externalState = parsedState.workspaceState
      } else if (isPlainObject(parsedState)) {
        externalState = parsedState
      }
    } catch {
      externalState = {}
    }

    try {
      const text = await readFile(settingsFile(), 'utf8')
      const parsed = JSON.parse(text)
      if (isPlainObject(parsed) && parsed.version !== SETTINGS_VERSION) {
        // Keep the pre-migration document so a bad migration never loses data.
        await copyFile(settingsFile(), `${settingsFile()}.v${parsed.version ?? 1}.bak.json`).catch(() => {})
      }
      const inlineState = isPlainObject(parsed?.workspaceState) ? parsed.workspaceState : {}
      this.value = deepMerge(DEFAULT_SETTINGS, isPlainObject(parsed) ? { ...parsed, version: SETTINGS_VERSION } : {})
      this.value.workspaceState = deepMerge(inlineState, externalState)
      migrateSettings(this.value)
      // The keys of the other plugin are taken out of the document the core
      // works with, and kept aside for the next write.
      this.foreign = foreignSettingsOf(parsed)
      dropForeignSettings(this.value)
      for (const ide of ['idea', 'webstorm', 'vscode']) {
        if (!isPlainObject(this.value[ide]) || typeof this.value[ide].path !== 'string' || this.value[ide].path.includes('\0')) {
          this.value[ide] = { ...DEFAULT_SETTINGS[ide] }
        }
      }
    } catch {
      this.value = structuredClone(DEFAULT_SETTINGS)
      if (Object.keys(externalState).length > 0) {
        this.value.workspaceState = deepMerge({}, externalState)
      }
    }
    return this.value
  }

  /**
   * Merge one patch and persist it (serialized).
   *
   * The patch is merged onto the value of the LAST SUCCESSFUL write, and the
   * new value is committed to the memory only after the file is on the disk.
   * The other order - merge into the memory, then write - lets the memory be
   * newer than the disk when the write fails: the host would act on a
   * decision the file does not know, the client would believe that its
   * decision was saved, and the next start of DSH would silently undo it.
   *
   * A failed write rejects. The caller - the client - has to learn that its
   * decision was lost, so that it can roll its own state back; a write that
   * fails quietly is the one failure the user never hears about.
   *
   * The queue of the writes survives a failure: the next write is chained
   * onto a promise that resolves, not onto the rejection of this one.
   * @param {object} patch the settings to merge into the document
   * @returns {Promise<object>} the committed document
   */
  async update(patch) {
    for (const ide of ['idea', 'webstorm', 'vscode']) {
      if (Object.hasOwn(patch, ide)) {
        const config = patch[ide]
        if (!isPlainObject(config) || (Object.hasOwn(config, 'path') && (typeof config.path !== 'string' || config.path.includes('\0')))) {
          throw new ApiError('bad-request', `${ide}.path must be a string without NUL characters`)
        }
      }
    }
    // The density of the settings page is a choice, not a free text: a value
    // that is not one of the two densities is not a choice, and the store
    // refuses it instead of writing a document the panel cannot read.
    if (isPlainObject(patch.ui) && Object.hasOwn(patch.ui, 'density') && !SETTINGS_DENSITIES.includes(patch.ui.density)) {
      throw new ApiError('bad-request', `ui.density must be one of ${SETTINGS_DENSITIES.join(', ')}`)
    }
    await this.get()
    // The patch is merged when its turn comes, and not before: the merge has
    // to see the result of the writes that came before it, and a write that
    // failed must not leave a value behind that the next one would build on.
    const patchKeys = Object.keys(patch)
    const stateOnly = patchKeys.length > 0 && patchKeys.every(key => key === 'workspaceState')
    const touchesState = Object.hasOwn(patch, 'workspaceState')
    const written = this.pending.then(async () => {
      const next = deepMerge(this.value, patch)
      dropDeadSettings(next)
      if (stateOnly) {
        await this.#writeWorkspaceState(structuredClone(next.workspaceState ?? {}))
      } else {
        await this.#write(structuredClone(next))
        if (touchesState || Object.keys(next.workspaceState ?? {}).length > 0) {
          await this.#writeWorkspaceState(structuredClone(next.workspaceState ?? {})).catch(() => {})
        }
      }
      // The disk has the value now: the memory may follow.
      this.value = next
    })
    // The queue must survive the failure: the next write is chained onto a
    // promise that resolves. The rejection itself goes to the caller below.
    this.pending = written.catch(() => {})
    try {
      await written
    } catch (error) {
      this.#reportWriteFailure(error)
      throw error
    }
    return this.value
  }

  /**
   * Write the document to the file of the profile, atomically.
   *
   * The document goes into a temporary file first and is renamed afterwards:
   * a crash in the middle of the write may not leave a half-written settings
   * document behind - the plugin would read it as a broken one and lose
   * everything the user had configured.
   * @param {object} snapshot the document to write
   */
  async #write(snapshot) {
    const file = settingsFile()
    await mkdir(dirname(file), { recursive: true })
    const clean = { ...snapshot }
    delete clean.workspaceState
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(this.#withForeignSettings(clean), null, 2)}\n`, 'utf8')
    await rename(temp, file)
  }

  /**
   * Write high-frequency UI workspace layout state atomically to `workspace-state.json`.
   * @param {object} stateSnapshot
   */
  async #writeWorkspaceState(stateSnapshot) {
    const file = workspaceStateFile()
    await mkdir(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify({ workspaceState: stateSnapshot }, null, 2)}\n`, 'utf8')
    await rename(temp, file)
  }

  /**
   * The document with the keys of the other plugin put back.
   *
   * The core does not read them, but it must not delete them either: the
   * settings of the other plugin have to survive a write of the core, or a
   * user who downgrades the IDE would find them gone (PRD-v6 §7).
   *
   * @param {object} snapshot the document of the core
   * @returns {object} the document to write
   */
  #withForeignSettings(snapshot) {
    const foreign = this.foreign
    if (foreign === null) return snapshot
    const document = { ...snapshot }
    if (foreign.section !== undefined) document[FOREIGN_SECTION] = foreign.section
    if (foreign.shortcuts !== undefined) {
      document.shortcuts = { ...(document.shortcuts ?? {}), ...foreign.shortcuts }
    }
    return document
  }

  /**
   * Write a line into the log of the host.
   *
   * The settings document is the only durable place of the decisions of the
   * user, so a write that fails has to leave a trace: without it the failure
   * is silent in three places at once - the store, the route and the client.
   *
   * The store is built before the fiber is mounted, so the logger of the
   * plugin is not always at hand: the warning goes to the console of the
   * host process when there is no context, and to the log of the plugin when
   * there is one.
   * @param {unknown} error the error of the write
   */
  #reportWriteFailure(error) {
    const reason = error instanceof Error ? error.message : String(error)
    try {
      if (typeof this.ctx?.logger?.warn === 'function') {
        this.ctx.logger.warn('dsh-ide-workbench: the settings document could not be written: %s', reason)
        return
      }
      console.warn(`dsh-ide-workbench: the settings document could not be written: ${reason}`)
    } catch { /* a broken logger may not take the host down */ }
  }
}
