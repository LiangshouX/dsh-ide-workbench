/**
 * JetBrains Navigation & Productivity Popups (Phases 5 & 6):
 *   - `RecentFilesModal` (`Ctrl+E`): 2-column Tool Windows + MRU Files switcher
 *     with `Show Edited Only` toggle (pressing `Ctrl+E` again while open toggles it).
 *   - `FileStructureModal` (`Ctrl+F12`): Zero-latency AST / lexical symbol tree
 *     for the active file with CamelHumps filtering & instant line/col jump.
 *   - `LocalHistoryModal`: Chronological timeline + live unified diff & 1-click
 *     revision restore for uncommitted / untracked / rolled-back work.
 *   - `RunAnythingModal` (`Ctrl, Ctrl`): Multi-project adaptive script & ad-hoc
 *     command runner bridged directly to named PTY sessions in `TerminalPanel`.
 *   - `ScratchPickerModal` (`Ctrl+Alt+Shift+Insert`): Profile-stored temporary
 *     scratch buffers outside the Git worktree.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  FileTypeIcon, IconClose, IconCode, IconGear, IconGit, IconOutline, IconPlus,
  IconRestore, IconSearch, IconTerminal, StripeIcon,
} from './icons.jsx'
import { Kbd } from './ui.jsx'
import { quickScore } from './QuickOpen.jsx'
import { buildClipboardUnifiedDiff, extractFileSymbols, symbolBadgeOf } from './file-symbols.js'

export function IconPlay({ width = 12, height = 12 }) {
  return React.createElement('svg', {
    viewBox: '0 0 16 16', width, height, fill: 'currentColor', 'aria-hidden': true,
  },
    React.createElement('path', { d: 'M4.5 2.8a.8.8 0 0 1 1.22-.68l7.2 4.52a.8.8 0 0 1 0 1.36l-7.2 4.52A.8.8 0 0 1 4.5 11.84V2.8z' }),
  )
}

export function IconHistory({ width = 14, height = 14 }) {
  return React.createElement('svg', {
    viewBox: '0 0 16 16', width, height, fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
    React.createElement('path', { d: 'M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.7' }),
    React.createElement('path', { d: 'M2.5 2.8v2.9h2.9' }),
    React.createElement('path', { d: 'M8 5.2V8l2.1 1.3' }),
  )
}

const SCRATCH_OPTIONS = [
  { id: 'ts', label: 'TypeScript', ext: '.ts' },
  { id: 'js', label: 'JavaScript', ext: '.js' },
  { id: 'json', label: 'JSON', ext: '.json' },
  { id: 'md', label: 'Markdown', ext: '.md' },
  { id: 'py', label: 'Python', ext: '.py' },
  { id: 'sql', label: 'SQL', ext: '.sql' },
  { id: 'http', label: 'HTTP Request', ext: '.http' },
  { id: 'sh', label: 'Shell Script', ext: '.sh' },
  { id: 'yaml', label: 'YAML', ext: '.yaml' },
  { id: 'html', label: 'HTML', ext: '.html' },
  { id: 'css', label: 'CSS', ext: '.css' },
  { id: 'txt', label: 'Plain Text', ext: '.txt' },
]

function formatHistoryLabel(t, rawLabel) {
  switch (rawLabel) {
    case 'save': return t('history.labelSave')
    case 'before-save': return t('history.labelBeforeSave')
    case 'before-rollback': return t('history.labelBeforeRollback')
    case 'before-shelve': return t('history.labelBeforeShelve')
    case 'before-delete': return t('history.labelBeforeDelete')
    case 'before-restore': return t('history.labelBeforeRestore')
    case 'external-change': return t('history.labelExternal')
    case 'restore': return t('history.restore')
    default: return rawLabel || t('history.labelSave')
  }
}

function formatTimestamp(ts) {
  if (!Number.isFinite(ts)) return ''
  try {
    const d = new Date(ts)
    const pad = n => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  } catch {
    return ''
  }
}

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
    { id: 'history', label: t('history.title'), shortcut: '', icon: React.createElement(IconHistory, { width: 14, height: 14 }), run: () => { void store.openLocalHistory() } },
    { id: 'scratch', label: t('scratch.title'), shortcut: 'Ctrl+Alt+Shift+Ins', icon: React.createElement(IconPlus, { width: 14, height: 14 }), run: () => { void store.openScratchPicker() } },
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
            tool.shortcut ? React.createElement(Kbd, null, tool.shortcut) : null,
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

export function LocalHistoryModal({ store, state }) {
  const t = store.t
  const popup = state.historyPopup
  const open = popup?.open === true
  const [labelText, setLabelText] = useState('')

  useEffect(() => {
    if (open) setLabelText('')
  }, [open, popup?.path])

  const diffLines = useMemo(() => {
    if (!open || !popup?.detail) return []
    const revText = typeof popup.detail.content === 'string' ? popup.detail.content : ''
    const curText = typeof popup.detail.currentContent === 'string' ? popup.detail.currentContent : ''
    const rawDiff = buildClipboardUnifiedDiff(popup.rel || 'file', revText, curText)
    if (rawDiff === '') return []
    return rawDiff.split('\n').filter(
      line => !line.startsWith('diff --git') && !line.startsWith('--- ') && !line.startsWith('+++ '),
    )
  }, [open, popup?.detail, popup?.rel])

  if (!open) return null

  const entries = popup.entries ?? []
  const selectedId = popup.selectedId

  const submitLabel = () => {
    const clean = labelText.trim()
    if (clean === '') return
    setLabelText('')
    void store.putLocalHistoryLabel(clean)
  }

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeLocalHistory() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-history-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('history.title'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon', 'aria-hidden': true },
          React.createElement(IconHistory, { width: 14, height: 14 }),
        ),
        React.createElement('span', { className: 'iwb-quick-title' }, `${t('history.title')} · ${popup.rel}`),
        React.createElement('span', { className: 'iwb-spacer' }),
        React.createElement('input', {
          className: 'iwb-input iwb-history-label-input',
          value: labelText,
          placeholder: t('history.labelPlaceholder'),
          onChange: event => setLabelText(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter') { event.preventDefault(); submitLabel() }
            if (event.key === 'Escape') { event.preventDefault(); store.closeLocalHistory() }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small',
          disabled: labelText.trim() === '',
          onClick: submitLabel,
        }, t('history.putLabel')),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small iwb-primary',
          disabled: selectedId === null || popup.restoring === true,
          onClick: () => { void store.restoreLocalHistory(selectedId) },
        }, React.createElement(IconRestore, { width: 12, height: 12 }), t('history.restore')),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-iconbtn',
          title: t('common.close'),
          onClick: () => store.closeLocalHistory(),
        }, React.createElement(IconClose, { width: 13, height: 13 })),
      ),
      React.createElement('div', { className: 'iwb-history-columns' },
        React.createElement('div', { className: 'iwb-history-revs' },
          popup.loading
            ? React.createElement('div', { className: 'iwb-quick-empty' }, t('common.loading'))
            : (entries.length === 0
                ? React.createElement('div', { className: 'iwb-quick-empty' }, t('history.empty'))
                : entries.map(entry => React.createElement('button', {
                    key: entry.id,
                    type: 'button',
                    className: `iwb-history-rev-row ${entry.id === selectedId ? 'iwb-selected' : ''}`,
                    onClick: () => { void store.selectHistoryRevision(entry.id) },
                  },
                    React.createElement('div', { className: 'iwb-history-rev-top' },
                      React.createElement('span', { className: 'iwb-history-badge' }, formatHistoryLabel(t, entry.label)),
                      React.createElement('span', { className: 'iwb-history-size' }, `${entry.size ?? 0} B`),
                    ),
                    React.createElement('div', { className: 'iwb-history-time' }, formatTimestamp(entry.ts)),
                  ))),
        ),
        React.createElement('div', { className: 'iwb-history-diff' },
          React.createElement('div', { className: 'iwb-recent-col-head' }, t('history.currentVsSelected')),
          popup.detail === null
            ? React.createElement('div', { className: 'iwb-quick-empty' }, entries.length === 0 ? t('history.empty') : t('common.loading'))
            : (diffLines.length === 0
                ? React.createElement('div', { className: 'iwb-quick-empty' }, t('history.identical'))
                : React.createElement('pre', { className: 'iwb-history-diff-code' },
                    diffLines.map((line, idx) => {
                      const cls = line.startsWith('@@')
                        ? 'iwb-hdiff-hunk'
                        : line.startsWith('+')
                          ? 'iwb-hdiff-add'
                          : line.startsWith('-')
                            ? 'iwb-hdiff-del'
                            : 'iwb-hdiff-ctx'
                      return React.createElement('div', { key: idx, className: cls }, line || ' ')
                    }),
                  )),
        ),
      ),
    ),
  )
}

export function RunAnythingModal({ store, state }) {
  const t = store.t
  const open = state.runPopup?.open === true
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [cwdChoice, setCwdChoice] = useState('')
  const inputRef = useRef(null)

  const configs = state.runDiscovery?.configs ?? []
  const projects = state.runDiscovery?.projects ?? []
  const defaultCwd = useMemo(() => {
    const contextual = configs.find(c => c.contextual === true)
    return contextual?.cwd ?? state.root ?? state.workspaceRoot ?? ''
  }, [configs, state.root, state.workspaceRoot])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIndex(0)
    setCwdChoice(defaultCwd)
    setTimeout(() => inputRef.current?.focus(), 0)
  }, [open, defaultCwd])

  const cwdOptions = useMemo(() => {
    const map = new Map()
    const baseRoot = state.workspaceRoot || state.root
    if (baseRoot) map.set(baseRoot, { cwd: baseRoot, label: '.' })
    for (const p of projects) {
      if (p?.cwd && !map.has(p.cwd)) {
        map.set(p.cwd, { cwd: p.cwd, label: p.rel === '.' ? p.name : `${p.name} (${p.rel})` })
      }
    }
    return [...map.values()]
  }, [projects, state.workspaceRoot, state.root])

  const rows = useMemo(() => {
    if (!open) return []
    const trimmed = query.trim()
    const matched = []
    for (const cfg of configs) {
      if (trimmed === '') {
        matched.push({ kind: 'config', cfg, score: cfg.contextual ? 10 : 0 })
      } else {
        const s1 = quickScore(cfg.label, trimmed)
        const s2 = quickScore(cfg.command, trimmed)
        const best = s1 !== null && s2 !== null ? Math.max(s1, s2) : (s1 ?? s2)
        if (best !== null) matched.push({ kind: 'config', cfg, score: best + (cfg.contextual ? 15 : 0) })
      }
    }
    if (trimmed !== '') {
      matched.sort((a, b) => b.score - a.score)
      matched.push({
        kind: 'adhoc',
        cfg: {
          id: `adhoc:${cwdChoice || defaultCwd}:${trimmed}`,
          label: trimmed,
          command: trimmed,
          cwd: cwdChoice || defaultCwd,
          projectRel: '',
        },
      })
    }
    return matched
  }, [open, configs, query, cwdChoice, defaultCwd])

  useEffect(() => {
    if (selectedIndex >= rows.length) {
      setSelectedIndex(Math.max(0, rows.length - 1))
    }
  }, [rows.length, selectedIndex])

  if (!open) return null
  const activeIdx = Math.min(selectedIndex, Math.max(0, rows.length - 1))

  const executeRow = (row) => {
    if (!row?.cfg) return
    store.closeRunAnything()
    store.runConfiguration(row.cfg)
  }

  const pinCurrent = () => {
    const trimmed = query.trim()
    const activeRow = rows[activeIdx]
    const cmd = trimmed !== '' && activeRow?.kind === 'adhoc'
      ? trimmed
      : (activeRow?.cfg?.command ?? trimmed)
    const targetCwd = activeRow?.kind === 'config' ? activeRow.cfg.cwd : (cwdChoice || defaultCwd)
    if (!cmd) return
    void store.saveCustomRunConfig({ label: cmd, command: cmd, cwd: targetCwd })
  }

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeRunAnything() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-run-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('run.anythingTitle'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon iwb-run-icon-accent', 'aria-hidden': true },
          React.createElement(IconPlay, { width: 13, height: 13 }),
        ),
        React.createElement('span', { className: 'iwb-quick-title' }, t('run.anythingTitle')),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: query,
          placeholder: t('run.anythingPlaceholder'),
          spellCheck: false,
          onChange: event => { setQuery(event.target.value); setSelectedIndex(0) },
          onKeyDown: event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (rows.length > 0) setSelectedIndex((activeIdx + 1) % rows.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (rows.length > 0) setSelectedIndex((activeIdx - 1 + rows.length) % rows.length)
            } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              pinCurrent()
            } else if (event.key === 'Enter') {
              event.preventDefault()
              executeRow(rows[activeIdx])
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeRunAnything()
            }
          },
        }),
        cwdOptions.length > 1
          ? React.createElement('select', {
              className: 'iwb-input iwb-run-cwd-select',
              value: cwdChoice || defaultCwd,
              title: t('run.cwdLabel'),
              onChange: event => setCwdChoice(event.target.value),
            },
              cwdOptions.map(opt => React.createElement('option', { key: opt.cwd, value: opt.cwd }, opt.label)),
            )
          : null,
        React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small',
          onClick: pinCurrent,
          disabled: rows.length === 0 && query.trim() === '',
        }, t('run.pinConfig')),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-iconbtn',
          title: t('common.close'),
          onClick: () => store.closeRunAnything(),
        }, React.createElement(IconClose, { width: 13, height: 13 })),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        rows.length === 0
          ? React.createElement('div', { className: 'iwb-quick-empty' }, t('run.anythingPlaceholder'))
          : rows.map((row, idx) => React.createElement('button', {
              key: row.cfg.id,
              type: 'button',
              className: `iwb-quick-row iwb-run-row ${idx === activeIdx ? 'iwb-selected' : ''}`,
              onMouseEnter: () => setSelectedIndex(idx),
              onClick: () => executeRow(row),
            },
              React.createElement('span', { className: 'iwb-run-play-glyph' }, React.createElement(IconPlay, { width: 11, height: 11 })),
              React.createElement('span', { className: 'iwb-quick-name' },
                row.kind === 'adhoc' ? `${t('run.adHoc')}: ${row.cfg.command}` : row.cfg.label,
              ),
              row.cfg.contextual && row.kind === 'config'
                ? React.createElement('span', { className: 'iwb-run-ctx-pill' }, t('run.contextualBadge'))
                : null,
              React.createElement('span', { className: 'iwb-spacer' }),
              React.createElement('span', { className: 'iwb-sym-line' }, row.cfg.command),
            )),
      ),
      React.createElement('div', { className: 'iwb-quick-foot' }, t('run.anythingHint')),
    ),
  )
}

export function ScratchPickerModal({ store, state }) {
  const t = store.t
  const popup = state.scratchPopup
  const open = popup?.open === true
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIndex(0)
    setTimeout(() => inputRef.current?.focus(), 0)
  }, [open])

  const combined = useMemo(() => {
    if (!open) return []
    const q = query.trim()
    const out = []
    for (const lang of SCRATCH_OPTIONS) {
      if (q === '' || quickScore(`${lang.label} ${lang.ext}`, q) !== null) {
        out.push({ kind: 'create', lang })
      }
    }
    for (const item of popup?.items ?? []) {
      if (q === '' || quickScore(item.name, q) !== null) {
        out.push({ kind: 'existing', item })
      }
    }
    return out
  }, [open, query, popup?.items])

  useEffect(() => {
    if (selectedIndex >= combined.length) {
      setSelectedIndex(Math.max(0, combined.length - 1))
    }
  }, [combined.length, selectedIndex])

  if (!open) return null
  const activeIdx = Math.min(selectedIndex, Math.max(0, combined.length - 1))

  const activateRow = (row) => {
    if (!row) return
    if (row.kind === 'create') {
      void store.createScratchFile(row.lang.id)
    } else {
      store.closeScratchPicker()
      store.openFile(row.item.path, { rel: `[Scratch] ${row.item.name}`, preview: false })
    }
  }

  return React.createElement('div', {
    className: 'iwb-quick-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeScratchPicker() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-scratch-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('scratch.title'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('span', { className: 'iwb-quick-lead-icon', 'aria-hidden': true },
          React.createElement(IconPlus, { width: 14, height: 14 }),
        ),
        React.createElement('span', { className: 'iwb-quick-title' }, t('scratch.title')),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: query,
          placeholder: t('scratch.filterPlaceholder'),
          spellCheck: false,
          onChange: event => { setQuery(event.target.value); setSelectedIndex(0) },
          onKeyDown: event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (combined.length > 0) setSelectedIndex((activeIdx + 1) % combined.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (combined.length > 0) setSelectedIndex((activeIdx - 1 + combined.length) % combined.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              activateRow(combined[activeIdx])
            } else if (event.key === 'Escape') {
              event.preventDefault()
              store.closeScratchPicker()
            }
          },
        }),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-iconbtn',
          title: t('common.close'),
          onClick: () => store.closeScratchPicker(),
        }, React.createElement(IconClose, { width: 13, height: 13 })),
      ),
      React.createElement('div', { className: 'iwb-quick-list' },
        combined.map((row, idx) => (row.kind === 'create'
          ? React.createElement('button', {
              key: `create:${row.lang.id}`,
              type: 'button',
              className: `iwb-quick-row ${idx === activeIdx ? 'iwb-selected' : ''}`,
              onMouseEnter: () => setSelectedIndex(idx),
              onClick: () => activateRow(row),
            },
              React.createElement(FileTypeIcon, { path: `scratch${row.lang.ext}`, size: 14 }),
              React.createElement('span', { className: 'iwb-quick-name' }, row.lang.label),
              React.createElement('span', { className: 'iwb-spacer' }),
              React.createElement('span', { className: 'iwb-sym-line' }, row.lang.ext),
            )
          : React.createElement('div', {
              key: `existing:${row.item.path}`,
              className: `iwb-quick-row ${idx === activeIdx ? 'iwb-selected' : ''}`,
              onMouseEnter: () => setSelectedIndex(idx),
              onClick: () => activateRow(row),
            },
              React.createElement(FileTypeIcon, { path: row.item.name, size: 14 }),
              React.createElement('span', { className: 'iwb-quick-name' }, row.item.name),
              React.createElement('span', { className: 'iwb-spacer' }),
              React.createElement('span', { className: 'iwb-sym-line' }, `${row.item.size ?? 0} B`),
              React.createElement('button', {
                type: 'button',
                className: 'iwb-iconbtn',
                title: t('project.delete'),
                onClick: event => {
                  event.stopPropagation()
                  void store.deleteScratchFile(row.item)
                },
              }, React.createElement(IconClose, { width: 11, height: 11 })),
            ))),
      ),
    ),
  )
}

export { IconSearch }
