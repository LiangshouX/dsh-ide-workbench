/**
 * JetBrains Navigation Popups:
 *   - `RecentFilesModal` (`Ctrl+E`): 2-column Tool Windows + MRU Files switcher
 *     with `Show Edited Only` toggle (pressing `Ctrl+E` again while open toggles it).
 *   - `FileStructureModal` (`Ctrl+F12`): Zero-latency AST / lexical symbol tree
 *     for the active file with CamelHumps filtering & instant line/col jump.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  FileTypeIcon, IconClose, IconCode, IconGear, IconGit, IconOutline, IconSearch, IconTerminal, StripeIcon,
} from './icons.jsx'
import { Kbd } from './ui.jsx'
import { quickScore } from './QuickOpen.jsx'
import { extractFileSymbols, symbolBadgeOf } from './file-symbols.js'

export function RecentFilesModal({ store, state }) {
  const t = store.t
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef(null)
  const open = state.recentPopup?.open === true
  const editedOnly = state.recentPopup?.editedOnly === true

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIndex(0)
    setTimeout(() => inputRef.current?.focus(), 0)
  }, [open])

  const changedRelSet = useMemo(() => {
    const set = new Set()
    for (const entry of state.status?.entries ?? []) {
      if (entry.ignored !== true && typeof entry.path === 'string') {
        set.add(entry.path.replace(/\\/g, '/'))
      }
    }
    for (const tab of state.tabs ?? []) {
      if (tab.kind === 'file' && tab.dirty === true && typeof tab.rel === 'string') {
        set.add(tab.rel.replace(/\\/g, '/'))
      }
    }
    return set
  }, [state.status?.entries, state.tabs])

  const mruFiles = useMemo(() => {
    if (!open) return []
    const byPath = new Map()
    // MRU list tracked by store comes first, followed by any open file tabs not yet recorded
    for (const item of state.recentFiles ?? []) {
      if (item && typeof item.path === 'string' && !byPath.has(item.path)) {
        const rel = String(item.rel ?? '').replace(/\\/g, '/')
        const openTab = (state.tabs ?? []).find(tab => tab.kind === 'file' && tab.path === item.path)
        const edited = openTab?.dirty === true || changedRelSet.has(rel)
        byPath.set(item.path, {
          path: item.path,
          rel,
          name: item.name ?? rel.slice(rel.lastIndexOf('/') + 1),
          edited,
          dirty: openTab?.dirty === true,
          isOpen: openTab !== undefined,
        })
      }
    }
    for (const tab of state.tabs ?? []) {
      if (tab.kind === 'file' && !byPath.has(tab.path)) {
        const rel = String(tab.rel ?? '').replace(/\\/g, '/')
        byPath.set(tab.path, {
          path: tab.path,
          rel,
          name: tab.name,
          edited: tab.dirty === true || changedRelSet.has(rel),
          dirty: tab.dirty === true,
          isOpen: true,
        })
      }
    }
    // Put non-active most recent files above the currently active file so immediate Enter switches to previous file (IDEA Ctrl+E behavior)
    const activeTab = (state.tabs ?? []).find(tab => tab.id === state.activeId)
    const list = [...byPath.values()].filter(item => (!editedOnly || item.edited))
    if (query.trim() === '') {
      if (list.length > 1 && activeTab?.kind === 'file' && list[0]?.path === activeTab.path) {
        const [current, ...rest] = list
        return [...rest, current]
      }
      return list
    }
    const scored = []
    for (const item of list) {
      const s = quickScore(item.rel || item.name, query)
      if (s !== null) scored.push({ item, s })
    }
    scored.sort((a, b) => b.s - a.s)
    return scored.map(x => x.item)
  }, [open, state.recentFiles, state.tabs, state.activeId, changedRelSet, editedOnly, query])

  useEffect(() => {
    if (selectedIndex >= mruFiles.length) {
      setSelectedIndex(Math.max(0, mruFiles.length - 1))
    }
  }, [mruFiles.length, selectedIndex])

  if (!open) return null

  const shortcuts = state.settings?.shortcuts ?? {}
  const toolWindows = [
    { id: 'project', label: t('project.title'), shortcut: shortcuts.project ?? 'Alt+1', icon: React.createElement(StripeIcon, { tool: 'project', size: 14 }), run: () => store.showTool('project') },
    { id: 'commit', label: t('commit.title'), shortcut: shortcuts.commit ?? 'Alt+0', icon: React.createElement(StripeIcon, { tool: 'commit', size: 14 }), run: () => store.showTool('commit') },
    { id: 'git', label: t('git.title'), shortcut: shortcuts.git ?? 'Alt+9', icon: React.createElement(IconGit, { width: 14, height: 14 }), run: () => store.showTool('git') },
    { id: 'terminal', label: t('terminal.title'), shortcut: shortcuts.terminal ?? 'Alt+F12', icon: React.createElement(IconTerminal, { width: 14, height: 14 }), run: () => store.showTool('terminal') },
    { id: 'structure', label: t('jb.structureTitle'), shortcut: 'Ctrl+F12', icon: React.createElement(IconOutline, { width: 14, height: 14 }), run: () => store.openFileStructure() },
    { id: 'settings', label: t('common.settings'), shortcut: 'Ctrl+,', icon: React.createElement(IconGear, { width: 14, height: 14 }), run: () => store.openSettingsModal() },
  ]

  const pickFile = (entry) => {
    if (!entry) return
    store.closeRecentFiles()
    store.openFile(entry.path, { preview: false })
  }

  const activeIdx = Math.min(selectedIndex, Math.max(0, mruFiles.length - 1))

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeRecentFiles() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-recent-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('jb.recentFilesTitle'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon', 'aria-hidden': true },
          React.createElement(IconCode, { width: 14, height: 14 }),
        ),
        React.createElement('span', { className: 'iwb-quick-title' }, t('jb.recentFilesTitle')),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: query,
          placeholder: t('jb.recentFilesFilter'),
          spellCheck: false,
          onChange: event => { setQuery(event.target.value); setSelectedIndex(0) },
          onKeyDown: event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (mruFiles.length > 0) setSelectedIndex((activeIdx + 1) % mruFiles.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (mruFiles.length > 0) setSelectedIndex((activeIdx - 1 + mruFiles.length) % mruFiles.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              pickFile(mruFiles[activeIdx])
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeRecentFiles()
            } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'e') {
              event.preventDefault()
              store.toggleRecentEditedOnly()
            }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: `iwb-jb-pill-toggle ${editedOnly ? 'iwb-on' : ''}`,
          onClick: () => store.toggleRecentEditedOnly(),
          title: 'Ctrl+E',
        }, t('jb.showEditedOnly')),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-iconbtn',
          title: t('common.close'),
          onClick: () => store.closeRecentFiles(),
        }, React.createElement(IconClose, { width: 13, height: 13 })),
      ),
      React.createElement('div', { className: 'iwb-recent-columns' },
        React.createElement('div', { className: 'iwb-recent-tools' },
          React.createElement('div', { className: 'iwb-recent-col-head' }, t('jb.toolWindows')),
          toolWindows.map(tool => React.createElement('button', {
            key: tool.id,
            type: 'button',
            className: 'iwb-quick-row iwb-recent-tool-row',
            onClick: () => {
              store.closeRecentFiles()
              tool.run()
            },
          },
            React.createElement('span', { className: 'iwb-quick-cmd-icon' }, tool.icon),
            React.createElement('span', { className: 'iwb-quick-name' }, tool.label),
            React.createElement('span', { className: 'iwb-spacer' }),
            React.createElement(Kbd, null, tool.shortcut),
          )),
        ),
        React.createElement('div', { className: 'iwb-recent-files' },
          React.createElement('div', { className: 'iwb-recent-col-head' },
            `${t('jb.recentFilesList')} (${mruFiles.length})`,
          ),
          mruFiles.length === 0
            ? React.createElement('div', { className: 'iwb-quick-empty' }, t('jb.recentFilesEmpty'))
            : mruFiles.map((item, idx) => React.createElement('button', {
                key: item.path,
                type: 'button',
                className: `iwb-quick-row ${idx === activeIdx ? 'iwb-selected' : ''} ${item.edited ? 'iwb-recent-edited' : ''}`,
                onMouseEnter: () => setSelectedIndex(idx),
                onClick: () => pickFile(item),
              },
                React.createElement(FileTypeIcon, { path: item.name, size: 14 }),
                React.createElement('span', { className: 'iwb-quick-name' }, item.name),
                item.dirty
                  ? React.createElement('span', { className: 'iwb-recent-dirty-dot', title: t('editor.dirty') })
                  : null,
                React.createElement('span', { className: 'iwb-quick-dir' },
                  item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : '',
                ),
              )),
        ),
      ),
      React.createElement('div', { className: 'iwb-quick-foot' }, t('jb.recentFilesHint')),
    ),
  )
}

export function FileStructureModal({ store, state }) {
  const t = store.t
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef(null)
  const open = state.structurePopup?.open === true
  const activeTab = (state.tabs ?? []).find(tab => tab.id === state.activeId) ?? null

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIndex(0)
    setTimeout(() => inputRef.current?.focus(), 0)
  }, [open, activeTab?.id])

  const allSymbols = useMemo(() => {
    if (!open || activeTab === null || activeTab.kind !== 'file') return []
    const liveSymbols = store.getActiveEditorSymbols?.()
    if (Array.isArray(liveSymbols) && liveSymbols.length > 0) return liveSymbols
    const text = typeof activeTab.draft === 'string'
      ? activeTab.draft
      : (typeof activeTab.payload?.content === 'string' ? activeTab.payload.content : '')
    return extractFileSymbols(text, activeTab.path, null)
  }, [open, activeTab, store])

  const filtered = useMemo(() => {
    if (query.trim() === '') return allSymbols
    const scored = []
    for (const sym of allSymbols) {
      const score = quickScore(sym.name, query)
      if (score !== null) scored.push({ sym, score })
    }
    scored.sort((a, b) => b.score - a.score || a.sym.line - b.sym.line)
    return scored.map(item => item.sym)
  }, [allSymbols, query])

  useEffect(() => {
    if (selectedIndex >= filtered.length) {
      setSelectedIndex(Math.max(0, filtered.length - 1))
    }
  }, [filtered.length, selectedIndex])

  if (!open) return null
  const activeIdx = Math.min(selectedIndex, Math.max(0, filtered.length - 1))

  const jumpToSymbol = (sym) => {
    if (!sym || !activeTab) return
    store.closeFileStructure()
    store.openFile(activeTab.path, { preview: false, line: sym.line, column: sym.col ?? 1 })
  }

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeFileStructure() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-structure-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('jb.structureTitle'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon', 'aria-hidden': true },
          activeTab ? React.createElement(FileTypeIcon, { path: activeTab.name, size: 14 }) : React.createElement(IconOutline, { width: 14, height: 14 }),
        ),
        React.createElement('span', { className: 'iwb-quick-title' },
          activeTab ? `${t('jb.structureTitle')} · ${activeTab.name}` : t('jb.structureTitle'),
        ),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: query,
          placeholder: t('jb.structurePlaceholder'),
          spellCheck: false,
          onChange: event => { setQuery(event.target.value); setSelectedIndex(0) },
          onKeyDown: event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (filtered.length > 0) setSelectedIndex((activeIdx + 1) % filtered.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (filtered.length > 0) setSelectedIndex((activeIdx - 1 + filtered.length) % filtered.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              jumpToSymbol(filtered[activeIdx])
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeFileStructure()
            }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-iconbtn',
          title: t('common.close'),
          onClick: () => store.closeFileStructure(),
        }, React.createElement(IconClose, { width: 13, height: 13 })),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        filtered.length === 0
          ? React.createElement('div', { className: 'iwb-quick-empty' }, t('jb.structureEmpty'))
          : filtered.map((sym, idx) => React.createElement('button', {
              key: sym.id,
              type: 'button',
              className: `iwb-quick-row iwb-structure-row ${idx === activeIdx ? 'iwb-selected' : ''}`,
              style: { paddingLeft: `${10 + Math.min(sym.depth ?? 0, 3) * 16}px` },
              onMouseEnter: () => setSelectedIndex(idx),
              onClick: () => jumpToSymbol(sym),
            },
              React.createElement('span', { className: `iwb-sym-badge iwb-sym-${sym.kind}` }, symbolBadgeOf(sym.kind)),
              React.createElement('span', { className: 'iwb-quick-name' }, sym.name),
              sym.detail ? React.createElement('span', { className: 'iwb-sym-detail' }, sym.detail) : null,
              React.createElement('span', { className: 'iwb-spacer' }),
              React.createElement('span', { className: 'iwb-sym-line' }, `:${sym.line}`),
            )),
      ),
      React.createElement('div', { className: 'iwb-quick-foot' },
        `${filtered.length} · ${t('quickOpen.hint')}`,
      ),
    ),
  )
}

export { IconSearch }
