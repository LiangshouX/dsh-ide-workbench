/**
 * JetBrains Search Everywhere (`Shift, Shift`), File Quick Open (`Ctrl+Shift+N` / `Ctrl+P`),
 * Workspace Symbol Search (`Ctrl+Alt+Shift+N`), & Command Palette (`Ctrl+Shift+P` / `>`).
 */
import React, { useEffect, useMemo, useRef } from 'react'
import {
  FileTypeIcon, IconCode, IconCommand, IconGear, IconGit, IconOutline,
  IconReplace, IconSearch, IconSparkles, IconSplit, IconTerminal,
} from './icons.jsx'
import { Kbd } from './ui.jsx'
import { extractFileSymbols, symbolBadgeOf } from './file-symbols.js'

/**
 * Extract CamelHumps / word-boundary initials from a file or symbol stem
 * (`MyComponentEditor.jsx` -> `mce`, `phase2-architecture.test.mjs` -> `p2atm`).
 *
 * @param {string} fileName
 * @returns {string}
 */
export function camelHumpsInitials(fileName) {
  const stem = String(fileName ?? '')
  if (stem === '') return ''
  let initials = ''
  for (let i = 0; i < stem.length; i += 1) {
    const ch = stem[i]
    if (!/[A-Za-z0-9]/.test(ch)) continue
    const prev = i > 0 ? stem[i - 1] : ''
    const isStart = i === 0 || !/[A-Za-z0-9]/.test(prev)
    const isCamel = /[A-Z]/.test(ch) && /[a-z0-9]/.test(prev)
    const isDigitBoundary = /[0-9]/.test(ch) && /[A-Za-z]/.test(prev)
    if (isStart || isCamel || isDigitBoundary) initials += ch.toLowerCase()
  }
  return initials
}

/** A small, predictable fuzzy + CamelHumps score (higher is better). */
export function quickScore(path, query) {
  const rawPath = String(path)
  const text = rawPath.toLowerCase()
  const cleanQuery = String(query).trim().replace(/:\d+(?::\d+)?$/, '')
  const value = cleanQuery.toLowerCase()
  if (value === '') return 1
  const slashIdx = rawPath.lastIndexOf('/')
  const rawName = rawPath.slice(slashIdx + 1)
  const name = text.slice(slashIdx + 1)
  if (name === value) return 100
  if (name.startsWith(value)) return 90
  const humps = camelHumpsInitials(rawName)
  if (humps !== '' && humps.startsWith(value)) return 86
  if (name.includes(value)) return 80
  if (humps !== '' && humps.includes(value)) return 75
  if (text.endsWith(`/${value}`)) return 70
  if (text.includes(value)) return 60
  let nameCursor = 0
  let nameMatched = true
  for (const char of value) {
    nameCursor = name.indexOf(char, nameCursor)
    if (nameCursor < 0) { nameMatched = false; break }
    nameCursor += 1
  }
  if (nameMatched) return Math.max(42, 58 - (name.length - value.length))
  let cursor = 0
  for (const char of value) {
    cursor = text.indexOf(char, cursor)
    if (cursor < 0) return null
    cursor += 1
  }
  return Math.max(1, 40 - (text.length - value.length))
}

/**
 * Build the live Command Palette / Actions entries (`>` prefix, `Ctrl+Shift+P`, or `Actions` tab).
 */
export function buildWorkbenchCommands(store, state) {
  const t = store.t
  const shortcuts = state.settings?.shortcuts ?? {}
  const activeTab = (state.tabs ?? []).find(tab => tab.id === state.activeId)
  const density = state.settings?.ui?.density === 'compact' ? 'compact' : 'comfortable'
  const entrySide = state.settings?.layout?.entrySide === 'left' ? 'left' : 'right'
  const keymap = state.settings?.editor?.keymap === 'vscode' ? 'vscode' : 'jetbrains'
  return [
    {
      id: 'settings.open',
      category: t('settings.nav'),
      label: t('settings.title'),
      shortcut: 'Ctrl+,',
      icon: React.createElement(IconGear, { width: 14, height: 14 }),
      run: () => store.openSettingsModal?.(),
    },
    {
      id: 'jb.recentFiles',
      category: t('jb.searchEverywhere'),
      label: t('jb.recentFilesTitle'),
      shortcut: 'Ctrl+E',
      icon: React.createElement(IconCode, { width: 14, height: 14 }),
      run: () => store.openRecentFiles?.(),
    },
    {
      id: 'jb.fileStructure',
      category: t('jb.searchEverywhere'),
      label: t('jb.structureTitle'),
      shortcut: 'Ctrl+F12',
      icon: React.createElement(IconOutline, { width: 14, height: 14 }),
      disabled: activeTab?.kind !== 'file',
      run: () => store.openFileStructure?.(),
    },
    {
      id: 'jb.goToSymbol',
      category: t('jb.searchEverywhere'),
      label: `${t('jb.searchEverywhere')}: ${t('jb.tabSymbols')}`,
      shortcut: 'Ctrl+Alt+Shift+N',
      icon: React.createElement(IconCode, { width: 14, height: 14 }),
      run: () => store.openSearchEverywhere?.('symbols'),
    },
    {
      id: 'jb.compareClipboard',
      category: t('editor.edit'),
      label: t('jb.compareWithClipboard'),
      shortcut: '',
      icon: React.createElement(IconSplit, { width: 14, height: 14 }),
      disabled: activeTab?.kind !== 'file',
      run: () => { void store.compareWithClipboard?.() },
    },
    {
      id: 'jb.localHistory',
      category: t('history.title'),
      label: t('history.show'),
      shortcut: '',
      icon: React.createElement(IconCode, { width: 14, height: 14 }),
      disabled: activeTab?.kind !== 'file',
      run: () => { void store.openLocalHistory?.() },
    },
    {
      id: 'jb.runAnything',
      category: t('run.anythingTitle'),
      label: t('run.anythingTitle'),
      shortcut: 'Ctrl, Ctrl',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      run: () => store.openRunAnything?.(),
    },
    {
      id: 'jb.runSelected',
      category: t('run.anythingTitle'),
      label: t('run.execute'),
      shortcut: 'Shift+F10',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      run: () => store.runConfiguration?.(),
    },
    {
      id: 'jb.newScratch',
      category: t('scratch.title'),
      label: t('scratch.new'),
      shortcut: 'Ctrl+Alt+Shift+Insert',
      icon: React.createElement(IconCode, { width: 14, height: 14 }),
      run: () => { void store.openScratchPicker?.() },
    },
    {
      id: 'jb.shelveChanges',
      category: t('commit.title'),
      label: t('shelf.shelveChanges'),
      shortcut: '',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      disabled: state.status?.isRepo !== true,
      run: () => { void store.shelveChanges?.() },
    },
    {
      id: 'editor.toggleKeymap',
      category: t('settings.editorGroup'),
      label: `${t('settings.keymap')}: ${keymap === 'jetbrains' ? 'VS Code' : 'JetBrains'}`,
      shortcut: '',
      icon: React.createElement(IconGear, { width: 14, height: 14 }),
      run: () => { void store.updateSettings?.({ editor: { keymap: keymap === 'jetbrains' ? 'vscode' : 'jetbrains' } }) },
    },
    {
      id: 'search.findInFiles',
      category: t('search.title'),
      label: t('search.title'),
      shortcut: shortcuts.findInFiles ?? 'Ctrl+Shift+R',
      icon: React.createElement(IconSearch, { width: 14, height: 14 }),
      run: () => store.openSearchPopup?.(''),
    },
    {
      id: 'search.replaceInFiles',
      category: t('search.title'),
      label: t('search.replaceAllTitle'),
      shortcut: 'Ctrl+Shift+H',
      icon: React.createElement(IconReplace, { width: 14, height: 14 }),
      run: () => store.openReplacePopup?.(''),
    },
    {
      id: 'editor.splitRight',
      category: t('editor.edit'),
      label: t('editor.splitRight'),
      shortcut: '',
      icon: React.createElement(IconSplit, { width: 14, height: 14 }),
      disabled: activeTab === undefined,
      run: () => { if (activeTab !== undefined) store.splitEditorRight?.(activeTab.id) },
    },
    {
      id: 'editor.closeSplit',
      category: t('editor.edit'),
      label: t('editor.closeSplit'),
      shortcut: '',
      icon: React.createElement(IconSplit, { width: 14, height: 14 }),
      disabled: (state.nav?.splitTabId ?? null) === null,
      run: () => store.closeSplitEditor?.(),
    },
    {
      id: 'editor.navBack',
      category: t('editor.edit'),
      label: t('editor.navBack'),
      shortcut: 'Alt+Left',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      disabled: state.nav?.canBack !== true,
      run: () => store.navigateBack?.(),
    },
    {
      id: 'editor.navForward',
      category: t('editor.edit'),
      label: t('editor.navForward'),
      shortcut: 'Alt+Right',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      disabled: state.nav?.canForward !== true,
      run: () => store.navigateForward?.(),
    },
    {
      id: 'editor.saveAll',
      category: t('editor.edit'),
      label: t('editor.save'),
      shortcut: 'Ctrl+S',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      run: () => { void store.saveDirtyTabs?.() },
    },
    {
      id: 'editor.closeAll',
      category: t('editor.edit'),
      label: t('common.closeAll'),
      shortcut: '',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      disabled: (state.tabs ?? []).length === 0,
      run: () => store.closeAllTabs?.(),
    },
    {
      id: 'blame.toggle',
      category: 'Git',
      label: state.blame?.open === true ? t('blame.closeAnnotate') : t('blame.annotate'),
      shortcut: '',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      disabled: activeTab?.kind !== 'file',
      run: () => {
        if (state.blame?.open === true) store.closeBlame?.()
        else void store.annotateBlame?.()
      },
    },
    {
      id: 'ai.followToggle',
      category: 'AI',
      label: state.followAgent === true ? `${t('ai.followOn')} -> OFF` : t('ai.followAgent'),
      shortcut: '',
      icon: React.createElement(IconSparkles, { width: 14, height: 14 }),
      run: () => store.toggleFollowAgent?.(),
    },
    {
      id: 'ai.commitMsg',
      category: 'AI',
      label: t('ai.generateCommitMsg'),
      shortcut: '',
      icon: React.createElement(IconSparkles, { width: 14, height: 14 }),
      disabled: state.status?.isRepo !== true,
      run: () => { void store.sendCommitChangesToChat?.('message') },
    },
    {
      id: 'ai.reviewChanges',
      category: 'AI',
      label: t('ai.reviewChanges'),
      shortcut: '',
      icon: React.createElement(IconSparkles, { width: 14, height: 14 }),
      disabled: state.status?.isRepo !== true,
      run: () => { void store.sendCommitChangesToChat?.('review') },
    },
    {
      id: 'view.project',
      category: t('settings.layoutGroup'),
      label: t('project.title'),
      shortcut: shortcuts.project ?? 'Alt+1',
      icon: React.createElement(IconCommand, { width: 14, height: 14 }),
      run: () => store.toggleTool?.('project'),
    },
    {
      id: 'view.commit',
      category: t('settings.layoutGroup'),
      label: t('commit.title'),
      shortcut: shortcuts.commit ?? 'Alt+0',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      run: () => store.toggleTool?.('commit'),
    },
    {
      id: 'view.git',
      category: t('settings.layoutGroup'),
      label: t('git.title'),
      shortcut: shortcuts.git ?? 'Alt+9',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      run: () => store.toggleTool?.('git'),
    },
    {
      id: 'view.terminal',
      category: t('settings.layoutGroup'),
      label: t('terminal.title'),
      shortcut: shortcuts.terminal ?? 'Alt+F12',
      icon: React.createElement(IconTerminal, { width: 14, height: 14 }),
      run: () => store.toggleTool?.('terminal'),
    },
    {
      id: 'layout.flipSide',
      category: t('settings.layoutGroup'),
      label: `${t('settings.toolWindowSide')}: ${entrySide === 'left' ? t('settings.toolWindowSideRight') : t('settings.toolWindowSideLeft')}`,
      shortcut: '',
      icon: React.createElement(IconSplit, { width: 14, height: 14 }),
      run: () => { void store.updateSettings?.({ layout: { entrySide: entrySide === 'left' ? 'right' : 'left' } }) },
    },
    {
      id: 'ui.toggleDensity',
      category: t('settings.categoryGeneral'),
      label: `${t('settings.density')}: ${density === 'compact' ? t('settings.densityComfortable') : t('settings.densityCompact')}`,
      shortcut: '',
      icon: React.createElement(IconGear, { width: 14, height: 14 }),
      run: () => { void store.updateSettings?.({ ui: { density: density === 'compact' ? 'comfortable' : 'compact' } }) },
    },
    {
      id: 'git.fetch',
      category: 'Git',
      label: `Git: ${t('git.fetch')}`,
      shortcut: '',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      disabled: state.status?.isRepo !== true,
      run: () => { void store.fetchRemote?.() },
    },
    {
      id: 'git.pull',
      category: 'Git',
      label: `Git: ${t('git.pull')}`,
      shortcut: '',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      disabled: state.status?.isRepo !== true,
      run: () => { void store.pull?.() },
    },
    {
      id: 'git.push',
      category: 'Git',
      label: `Git: ${t('commit.push')}`,
      shortcut: shortcuts.push ?? 'Ctrl+Shift+K',
      icon: React.createElement(IconGit, { width: 14, height: 14 }),
      disabled: state.status?.isRepo !== true,
      run: () => { void store.push?.() },
    },
    {
      id: 'terminal.new',
      category: t('terminal.title'),
      label: t('terminal.new'),
      shortcut: '',
      icon: React.createElement(IconTerminal, { width: 14, height: 14 }),
      run: () => store.addTerminal?.(),
    },
    {
      id: 'terminal.split',
      category: t('terminal.title'),
      label: t('terminal.split'),
      shortcut: '',
      icon: React.createElement(IconSplit, { width: 14, height: 14 }),
      run: () => store.toggleTerminalSplit?.(),
    },
  ]
}

const SCOPE_ORDER = ['all', 'files', 'symbols', 'actions']

export function QuickOpen({ store, state }) {
  const t = store.t
  const index = state.quickOpenIndex ?? 0
  const inputRef = useRef(null)
  const rawQuery = String(state.quickOpenQuery ?? '')
  const hasPrefixArrow = rawQuery.trimStart().startsWith('>')
  const explicitTab = SCOPE_ORDER.includes(state.quickOpenTab) ? state.quickOpenTab : 'files'
  const effectiveTab = hasPrefixArrow ? 'actions' : explicitTab
  const needle = hasPrefixArrow ? rawQuery.trimStart().slice(1).trim() : rawQuery.trim()

  const commands = useMemo(
    () => ((effectiveTab === 'actions' || effectiveTab === 'all')
      ? buildWorkbenchCommands(store, state).filter(cmd => cmd.disabled !== true)
      : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectiveTab, state.activeId, state.tabs, state.followAgent, state.blame?.open, state.status?.isRepo, state.settings, state.nav],
  )

  const openTabSymbols = useMemo(() => {
    if (effectiveTab !== 'symbols' && effectiveTab !== 'all') return []
    const out = []
    for (const tab of state.tabs ?? []) {
      if (tab.kind !== 'file') continue
      const text = typeof tab.draft === 'string'
        ? tab.draft
        : (typeof tab.payload?.content === 'string' ? tab.payload.content : '')
      if (text === '') continue
      const rel = String(tab.rel ?? tab.name ?? '').replace(/\\/g, '/')
      for (const sym of extractFileSymbols(text, tab.path, null)) {
        out.push({ name: sym.name, kind: sym.kind, path: rel, line: sym.line })
      }
    }
    return out
  }, [effectiveTab, state.tabs])

  const mergedSymbols = useMemo(() => {
    if (effectiveTab !== 'symbols' && effectiveTab !== 'all') return []
    const seen = new Set()
    const combined = []
    for (const item of [...openTabSymbols, ...(state.workspaceSymbols ?? [])]) {
      const key = `${item.path}:${item.line}:${item.name}`
      if (seen.has(key)) continue
      seen.add(key)
      combined.push(item)
    }
    return combined
  }, [effectiveTab, openTabSymbols, state.workspaceSymbols])

  const unifiedItems = useMemo(() => {
    if (effectiveTab === 'actions') {
      if (needle === '') return commands.map(cmd => ({ type: 'action', cmd, score: 1 }))
      const scored = []
      for (const cmd of commands) {
        const score = Math.max(
          quickScore(cmd.label, needle) ?? -1,
          quickScore(`${cmd.category}/${cmd.label}`, needle) ?? -1,
        )
        if (score >= 0) scored.push({ type: 'action', cmd, score })
      }
      scored.sort((a, b) => b.score - a.score || a.cmd.label.localeCompare(b.cmd.label))
      return scored
    }

    if (effectiveTab === 'files') {
      const scored = []
      for (const path of state.fileIndex ?? []) {
        const score = quickScore(path, rawQuery)
        if (score === null) continue
        scored.push({ type: 'file', path, score })
      }
      scored.sort((l, r) => r.score - l.score || l.path.length - r.path.length || l.path.localeCompare(r.path))
      return scored.slice(0, 100)
    }

    if (effectiveTab === 'symbols') {
      const scored = []
      for (const sym of mergedSymbols) {
        const score = needle === '' ? 1 : quickScore(sym.name, needle)
        if (score === null) continue
        scored.push({ type: 'symbol', sym, score })
      }
      scored.sort((a, b) => b.score - a.score || a.sym.name.length - b.sym.name.length || a.sym.name.localeCompare(b.sym.name))
      return scored.slice(0, 120)
    }

    // `all` (Search Everywhere): combine Actions + Files + Symbols
    const items = []
    if (needle === '') {
      // Show recent / open files first, then top actions, then workspace files
      const recentPaths = (state.recentFiles ?? []).map(r => r.rel).filter(Boolean)
      const seenFiles = new Set()
      for (const rel of [...recentPaths, ...(state.fileIndex ?? []).slice(0, 25)]) {
        if (seenFiles.has(rel)) continue
        seenFiles.add(rel)
        items.push({ type: 'file', path: rel, score: 90 })
        if (items.length >= 12) break
      }
      for (const cmd of commands.slice(0, 10)) {
        items.push({ type: 'action', cmd, score: 80 })
      }
      for (const sym of mergedSymbols.slice(0, 15)) {
        items.push({ type: 'symbol', sym, score: 70 })
      }
      return items
    }

    for (const cmd of commands) {
      const score = Math.max(
        quickScore(cmd.label, needle) ?? -1,
        quickScore(`${cmd.category}/${cmd.label}`, needle) ?? -1,
      )
      if (score >= 0) items.push({ type: 'action', cmd, score: score + 2 })
    }
    for (const path of state.fileIndex ?? []) {
      const score = quickScore(path, rawQuery)
      if (score !== null) items.push({ type: 'file', path, score: score + 4 })
    }
    for (const sym of mergedSymbols) {
      const score = quickScore(sym.name, needle)
      if (score !== null) items.push({ type: 'symbol', sym, score })
    }
    items.sort((a, b) => b.score - a.score)
    return items.slice(0, 100)
  }, [effectiveTab, commands, state.fileIndex, state.recentFiles, mergedSymbols, needle, rawQuery])

  const totalItems = unifiedItems.length

  useEffect(() => {
    if (state.quickOpen !== true) return
    inputRef.current?.focus()
  }, [state.quickOpen, effectiveTab])

  useEffect(() => {
    if (index >= totalItems) store.set?.({ quickOpenIndex: Math.max(0, totalItems - 1) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalItems])

  if (state.quickOpen !== true) return null
  const active = Math.min(index, Math.max(0, totalItems - 1))

  const openFile = (rel) => {
    if (rel === undefined) return
    const lineSuffix = /(:\d+(?::\d+)?)$/.exec(rawQuery.trim())
    store.openQuickOpenSelection?.(lineSuffix !== null ? `${rel}${lineSuffix[1]}` : rel)
  }

  const openSymbol = (sym) => {
    if (!sym) return
    store.openQuickOpenSelection?.(`${sym.path}:${sym.line}`)
  }

  const runCommand = (cmd) => {
    if (cmd === undefined) return
    store.closeQuickOpen?.()
    cmd.run?.()
  }

  const activateEntry = (entry) => {
    if (!entry) return
    if (entry.type === 'action') runCommand(entry.cmd)
    else if (entry.type === 'symbol') openSymbol(entry.sym)
    else openFile(entry.path)
  }

  const switchTab = (nextTab) => {
    if (typeof store.setQuickOpenTab === 'function') {
      store.setQuickOpenTab(nextTab)
    } else if (nextTab === 'actions') {
      store.setQuickOpenQuery?.('>')
    } else {
      store.setQuickOpenQuery?.('')
    }
    inputRef.current?.focus()
  }

  const headerTitle = effectiveTab === 'actions'
    ? t('quickOpen.commandsTitle')
    : (effectiveTab === 'all'
        ? t('jb.searchEverywhere')
        : (effectiveTab === 'symbols' ? t('jb.tabSymbols') : t('quickOpen.title')))

  const placeholder = effectiveTab === 'actions'
    ? t('quickOpen.commandsPlaceholder')
    : (effectiveTab === 'all'
        ? t('jb.searchAllPlaceholder')
        : (effectiveTab === 'symbols' ? t('jb.searchSymbolsPlaceholder') : t('quickOpen.placeholder')))

  const emptyMessage = effectiveTab === 'actions'
    ? t('quickOpen.commandsEmpty')
    : (effectiveTab === 'symbols'
        ? (state.workspaceSymbolsLoading === true ? t('common.loading') : t('jb.symbolsEmpty'))
        : (state.fileIndexLoading === true && (state.fileIndex ?? []).length === 0 ? t('common.loading') : t('quickOpen.empty')))

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeQuickOpen?.() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-search-everywhere',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': headerTitle,
    },
      React.createElement('div', { className: 'iwb-se-tabs', role: 'tablist' },
        [
          ['all', t('jb.tabAll')],
          ['files', t('jb.tabFiles')],
          ['symbols', t('jb.tabSymbols')],
          ['actions', t('jb.tabActions')],
        ].map(([tabId, label]) => React.createElement('button', {
          key: tabId,
          type: 'button',
          role: 'tab',
          'aria-selected': effectiveTab === tabId,
          className: `iwb-se-tab ${effectiveTab === tabId ? 'iwb-on' : ''}`,
          onClick: () => switchTab(tabId),
        }, label)),
        React.createElement('span', { className: 'iwb-spacer' }),
        React.createElement('span', { className: 'iwb-se-shortcut-hint' }, 'Shift+Shift'),
      ),
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon', 'aria-hidden': true },
          effectiveTab === 'actions'
            ? React.createElement(IconCommand, { width: 15, height: 15 })
            : React.createElement(IconSearch, { width: 15, height: 15 }),
        ),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: rawQuery,
          placeholder,
          spellCheck: false,
          onChange: event => store.setQuickOpenQuery?.(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Tab') {
              event.preventDefault()
              const curIdx = SCOPE_ORDER.indexOf(effectiveTab)
              const nextIdx = (curIdx + (event.shiftKey ? -1 : 1) + SCOPE_ORDER.length) % SCOPE_ORDER.length
              switchTab(SCOPE_ORDER[nextIdx])
            } else if (event.key === 'ArrowDown') {
              event.preventDefault()
              store.moveQuickOpen?.(1)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              store.moveQuickOpen?.(-1)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              activateEntry(unifiedItems[active])
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeQuickOpen?.()
            }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: `iwb-quick-mode-pill ${effectiveTab === 'actions' ? 'iwb-on' : ''}`,
          title: t('quickOpen.commandsToggle'),
          onClick: () => switchTab(effectiveTab === 'actions' ? 'files' : 'actions'),
        }, '>'),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        unifiedItems.length === 0
          ? React.createElement('div', { className: 'iwb-quick-empty' }, emptyMessage)
          : unifiedItems.map((entry, position) => {
              if (entry.type === 'action') {
                const { cmd } = entry
                const shortCat = String(cmd.category ?? '').replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim()
                const cleanLabel = String(cmd.label ?? '').replace(/^随处搜索\s*\(Search Everywhere\):\s*/, '跳转到')
                return React.createElement('button', {
                  key: `act:${cmd.id}`,
                  type: 'button',
                  className: `iwb-quick-row iwb-quick-cmd-row ${position === active ? 'iwb-selected' : ''}`,
                  onMouseEnter: () => store.set?.({ quickOpenIndex: position }),
                  onClick: () => runCommand(cmd),
                },
                  React.createElement('span', { className: 'iwb-quick-cmd-icon' }, cmd.icon),
                  shortCat !== '' ? React.createElement('span', { className: 'iwb-quick-cmd-cat' }, shortCat) : null,
                  React.createElement('span', { className: 'iwb-quick-name' }, cleanLabel),
                  React.createElement('span', { className: 'iwb-spacer' }),
                  cmd.shortcut !== '' ? React.createElement(Kbd, null, cmd.shortcut) : null,
                )
              }
              if (entry.type === 'symbol') {
                const { sym } = entry
                return React.createElement('button', {
                  key: `sym:${sym.path}:${sym.line}:${sym.name}`,
                  type: 'button',
                  className: `iwb-quick-row ${position === active ? 'iwb-selected' : ''}`,
                  onMouseEnter: () => store.set?.({ quickOpenIndex: position }),
                  onClick: () => openSymbol(sym),
                },
                  React.createElement('span', { className: `iwb-sym-badge iwb-sym-${sym.kind}` }, symbolBadgeOf(sym.kind)),
                  React.createElement('span', { className: 'iwb-quick-name' }, sym.name),
                  React.createElement('span', { className: 'iwb-quick-dir' }, `${sym.path}:${sym.line}`),
                )
              }
              const { path } = entry
              const fileName = path.slice(path.lastIndexOf('/') + 1)
              return React.createElement('button', {
                key: `file:${path}`,
                type: 'button',
                className: `iwb-quick-row ${position === active ? 'iwb-selected' : ''}`,
                onMouseEnter: () => store.set?.({ quickOpenIndex: position }),
                onClick: () => openFile(path),
              },
                React.createElement(FileTypeIcon, { path: fileName, size: 14 }),
                React.createElement('span', { className: 'iwb-quick-name' }, fileName),
                React.createElement('span', { className: 'iwb-quick-dir' }, path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''),
              )
            }),
      ),
      React.createElement('div', { className: 'iwb-quick-foot' },
        `${totalItems} · ${effectiveTab === 'actions' ? t('quickOpen.commandsHint') : t('quickOpen.hint')}`,
        effectiveTab === 'files' && state.fileIndexError !== null && state.fileIndexError !== undefined ? ` · ${state.fileIndexError}` : '',
      ),
    ),
  )
}
