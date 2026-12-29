/**
 * Ctrl+Shift+N / Ctrl+P Quick Open & Ctrl+Shift+P / `>` Command Palette.
 * File index comes from `fs.files`; commands execute live workbench actions.
 */
import React, { useEffect, useMemo, useRef } from 'react'
import { FileTypeIcon, IconCommand, IconGear, IconGit, IconReplace, IconSearch, IconSparkles, IconSplit, IconTerminal } from './icons.jsx'
import { Kbd } from './ui.jsx'

/**
 * Extract CamelHumps / word-boundary initials from a file stem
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
  // Strip optional `:line[:col]` jump suffix before matching file paths.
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
  // Subsequence: prefer matches inside the basename over scattered directory hits.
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
 * Build the live Command Palette entries (`>` prefix or `Ctrl+Shift+P`).
 */
export function buildWorkbenchCommands(store, state) {
  const t = store.t
  const shortcuts = state.settings?.shortcuts ?? {}
  const activeTab = (state.tabs ?? []).find(tab => tab.id === state.activeId)
  const density = state.settings?.ui?.density === 'compact' ? 'compact' : 'comfortable'
  const entrySide = state.settings?.layout?.entrySide === 'left' ? 'left' : 'right'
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

export function QuickOpen({ store, state }) {
  const t = store.t
  const index = state.quickOpenIndex
  const inputRef = useRef(null)
  const rawQuery = String(state.quickOpenQuery ?? '')
  const isCommandMode = rawQuery.trimStart().startsWith('>')
  const commandNeedle = isCommandMode ? rawQuery.trimStart().slice(1).trim() : ''

  const commands = useMemo(
    () => (isCommandMode ? buildWorkbenchCommands(store, state).filter(cmd => cmd.disabled !== true) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isCommandMode, state.activeId, state.tabs, state.followAgent, state.blame?.open, state.status?.isRepo, state.settings, state.nav],
  )

  const commandResults = useMemo(() => {
    if (!isCommandMode) return []
    if (commandNeedle === '') return commands
    const scored = []
    for (const cmd of commands) {
      const score = Math.max(
        quickScore(cmd.label, commandNeedle) ?? -1,
        quickScore(`${cmd.category}/${cmd.label}`, commandNeedle) ?? -1,
      )
      if (score < 0) continue
      scored.push({ cmd, score })
    }
    scored.sort((a, b) => b.score - a.score || a.cmd.label.localeCompare(b.cmd.label))
    return scored.map(item => item.cmd)
  }, [isCommandMode, commands, commandNeedle])

  const results = useMemo(() => {
    if (isCommandMode) return []
    const scored = []
    for (const path of state.fileIndex) {
      const score = quickScore(path, rawQuery)
      if (score === null) continue
      scored.push({ path, score })
    }
    scored.sort((left, right) => right.score - left.score || left.path.length - right.path.length || left.path.localeCompare(right.path))
    return scored.slice(0, 100).map(item => item.path)
  }, [isCommandMode, state.fileIndex, rawQuery])

  const totalItems = isCommandMode ? commandResults.length : results.length

  useEffect(() => {
    if (state.quickOpen !== true) return
    inputRef.current?.focus()
  }, [state.quickOpen])

  useEffect(() => {
    if (index >= totalItems) store.set({ quickOpenIndex: Math.max(0, totalItems - 1) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalItems])

  if (state.quickOpen !== true) return null
  const active = Math.min(index, Math.max(0, totalItems - 1))

  const openFile = (rel) => {
    if (rel === undefined) return
    const lineSuffix = /(:\d+(?::\d+)?)$/.exec(rawQuery.trim())
    store.openQuickOpenSelection(lineSuffix !== null ? `${rel}${lineSuffix[1]}` : rel)
  }

  const runCommand = (cmd) => {
    if (cmd === undefined) return
    store.closeQuickOpen()
    cmd.run?.()
  }

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeQuickOpen() },
  },
    React.createElement('div', {
      className: 'iwb-quick',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': isCommandMode ? t('quickOpen.commandsTitle') : t('quickOpen.title'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon', 'aria-hidden': true },
          isCommandMode
            ? React.createElement(IconCommand, { width: 14, height: 14 })
            : React.createElement(IconSearch, { width: 14, height: 14 }),
        ),
        React.createElement('span', { className: 'iwb-quick-title' },
          isCommandMode ? t('quickOpen.commandsTitle') : t('quickOpen.title'),
        ),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: rawQuery,
          placeholder: isCommandMode ? t('quickOpen.commandsPlaceholder') : t('quickOpen.placeholder'),
          spellCheck: false,
          onChange: event => store.setQuickOpenQuery(event.target.value),
          onKeyDown: event => {
            if (event.key === 'ArrowDown') { event.preventDefault(); store.moveQuickOpen(1) }
            else if (event.key === 'ArrowUp') { event.preventDefault(); store.moveQuickOpen(-1) }
            else if (event.key === 'Enter') {
              event.preventDefault()
              if (isCommandMode) runCommand(commandResults[active])
              else openFile(results[active])
            }
            else if (event.key === 'Escape') { event.preventDefault(); store.closeQuickOpen() }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: `iwb-quick-mode-pill ${isCommandMode ? 'iwb-on' : ''}`,
          title: t('quickOpen.commandsToggle'),
          onClick: () => {
            store.setQuickOpenQuery(isCommandMode ? '' : '>')
            inputRef.current?.focus()
          },
        }, '>'),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        isCommandMode
          ? (commandResults.length === 0
              ? React.createElement('div', { className: 'iwb-quick-empty' }, t('quickOpen.commandsEmpty'))
              : commandResults.map((cmd, position) => React.createElement('button', {
                  key: cmd.id,
                  type: 'button',
                  className: `iwb-quick-row iwb-quick-cmd-row ${position === active ? 'iwb-selected' : ''}`,
                  onMouseEnter: () => store.set({ quickOpenIndex: position }),
                  onClick: () => runCommand(cmd),
                },
                  React.createElement('span', { className: 'iwb-quick-cmd-icon' }, cmd.icon),
                  React.createElement('span', { className: 'iwb-quick-cmd-cat' }, cmd.category),
                  React.createElement('span', { className: 'iwb-quick-name' }, cmd.label),
                  React.createElement('span', { className: 'iwb-spacer' }),
                  cmd.shortcut !== '' ? React.createElement(Kbd, null, cmd.shortcut) : null,
                )))
          : (state.fileIndexLoading === true && state.fileIndex.length === 0
              ? React.createElement('div', { className: 'iwb-quick-empty' }, t('common.loading'))
              : (results.length === 0
                  ? React.createElement('div', { className: 'iwb-quick-empty' }, t('quickOpen.empty'))
                  : results.map((path, position) => {
                      const fileName = path.slice(path.lastIndexOf('/') + 1)
                      return React.createElement('button', {
                        key: path,
                        type: 'button',
                        className: `iwb-quick-row ${position === active ? 'iwb-selected' : ''}`,
                        onMouseEnter: () => store.set({ quickOpenIndex: position }),
                        onClick: () => openFile(path),
                      },
                        React.createElement(FileTypeIcon, { path: fileName, size: 14 }),
                        React.createElement('span', { className: 'iwb-quick-name' }, fileName),
                        React.createElement('span', { className: 'iwb-quick-dir' }, path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''),
                      )
                    }))),
      ),
      React.createElement('div', { className: 'iwb-quick-foot' },
        `${totalItems} · ${isCommandMode ? t('quickOpen.commandsHint') : t('quickOpen.hint')}`,
        !isCommandMode && state.fileIndexError !== null ? ` · ${state.fileIndexError}` : '',
      ),
    ),
  )
}
