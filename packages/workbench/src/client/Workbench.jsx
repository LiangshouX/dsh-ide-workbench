/**
 * The workbench root: one main-panel page that hosts the four tool windows
 * (Project / Commit left dock, Git / Terminal bottom dock) around an editor
 * area the plugin owns, so Preview / Pinned tab semantics are exact.
 *
 * The workbench owns the four slots of the client contract (PRD-v6 §3.3):
 * the contract bridge of the editor, the entries of the status bar, the
 * groups of the settings page and the commands of the editor. It renders
 * them and hands every occupant the contract as a prop - it does not know
 * who occupies them.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWorkbench } from './hooks.js'
import {
  FileTypeIcon, IconClose, IconGit, IconGear, IconPin, IconRefresh, IconSparkles, IconTerminal, StripeIcon,
} from './icons.jsx'
import { ProjectPanel } from './ProjectPanel.jsx'
import { CommitPanel } from './CommitPanel.jsx'
import { GitPanel, RepoPopover } from './GitPanel.jsx'
import { TerminalPanel } from './TerminalPanel.jsx'
import { EditorArea } from './EditorArea.jsx'
import { SettingsForm } from './SettingsPanel.jsx'
import { QuickOpen } from './QuickOpen.jsx'
import {
  RecentFilesModal, FileStructureModal, LocalHistoryModal, RunAnythingModal, ScratchPickerModal, IconPlay,
} from './JetBrainsPopups.jsx'
import { SearchPopup } from './SearchPopup.jsx'
import { ChevronDown, ContextMenu, ConfirmModal, ErrorBoundary, Kbd, Toast } from './ui.jsx'
import { baseName } from './util.js'
import { DEFAULT_ENTRY_SIDE, STACK_WIDTH } from './layout.js'
import { createContract } from './contract.js'
import { SLOT_KEYS } from '../contract/index.js'

/**
 * Translate with an English fallback for keys the locale table does not
 * carry yet.
 */
function label(t, key, fallback) {
  const value = t(key)
  return value === key || value === undefined || value === null || value === '' ? fallback : value
}

import { formatTemplate as interpolate } from './i18n.js'

/*
 * PERF-02: a panel that subscribes to its own slice does not need the whole
 * state. The memo keeps a Workbench re-render (a toast, a terminal chunk)
 * from re-rendering the panel: its only prop is the store, which is stable.
 */
const MemoEditorArea = React.memo(EditorArea)
const MemoProjectPanel = React.memo(ProjectPanel)
const MemoCommitPanel = React.memo(CommitPanel)
const MemoGitPanel = React.memo(GitPanel)
const MemoTerminalPanel = React.memo(TerminalPanel)

function TopBar({ store, state, onOpenSettings }) {
  const t = store.t
  const branch = state.status.branch
  const detached = state.status.detached === true
  const workspaceTitle = baseName(state.workspaceRoot) || t('project.empty')
  const projectTitle = baseName(state.root)
  const showProject = state.root !== state.workspaceRoot && projectTitle !== ''
  const [menu, setMenu] = useState(null)
  const [pushMenu, setPushMenu] = useState(null)
  const [runMenu, setRunMenu] = useState(null)
  const activeRun = store.activeRunConfig?.() ?? null
  const runConfigs = state.runDiscovery?.configs ?? []
  const ahead = typeof state.status.ahead === 'number' ? state.status.ahead : 0
  const behind = typeof state.status.behind === 'number' ? state.status.behind : 0
  const upstream = typeof state.status.upstream === 'string' ? state.status.upstream : ''

  const splitRunDisplay = (cfg) => {
    if (!cfg) return { scope: '', name: '' }
    if (typeof cfg.script === 'string' && cfg.script !== '') {
      const scope = typeof cfg.projectName === 'string' && cfg.projectName !== ''
        ? cfg.projectName
        : (typeof cfg.projectRel === 'string' && cfg.projectRel !== '.' ? cfg.projectRel : '')
      return { scope, name: cfg.script }
    }
    const raw = String(cfg.label ?? '')
    const slash = raw.indexOf(' / ')
    if (slash > 0) return { scope: raw.slice(0, slash), name: raw.slice(slash + 3) }
    return { scope: '', name: raw }
  }

  const activeRunDisplay = splitRunDisplay(activeRun)

  const groupedRunMenuItems = useMemo(() => {
    const out = [
      {
        key: 'run-anything',
        text: t('run.anythingTitle'),
        icon: React.createElement(IconTerminal, { width: 13, height: 13 }),
        shortcut: 'Ctrl, Ctrl',
        action: () => store.openRunAnything?.(),
      },
    ]
    if (runConfigs.length === 0) return out
    const groups = new Map()
    for (const cfg of runConfigs.slice(0, 24)) {
      const { scope, name } = splitRunDisplay(cfg)
      const groupKey = scope || t('common.root')
      if (!groups.has(groupKey)) {
        groups.set(groupKey, { contextual: cfg.contextual === true, list: [] })
      }
      groups.get(groupKey).list.push({ cfg, name: name || cfg.label })
    }
    for (const [groupName, group] of groups.entries()) {
      out.push(null)
      out.push({
        label: group.contextual ? `${groupName} · ${t('run.contextualBadge')}` : groupName,
      })
      for (const { cfg, name } of group.list) {
        const cmdHint = typeof cfg.command === 'string' && cfg.command.length <= 26
          ? cfg.command
          : (typeof cfg.command === 'string' ? `${cfg.command.slice(0, 24)}…` : '')
        out.push({
          key: cfg.id,
          text: name,
          shortcut: cmdHint,
          checked: activeRun?.id === cfg.id,
          title: cfg.command ?? cfg.label,
          // Selecting a configuration only makes it active; clicking the Play
          // button executes it (standard IDE Run Configuration combo behavior).
          action: () => { store.selectRunConfig?.(cfg.id, true) },
        })
      }
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runConfigs, activeRun?.id, t])

  return React.createElement('div', { className: 'iwb-topbar' },
    React.createElement('button', {
      type: 'button',
      className: 'iwb-project-select',
      title: state.root || state.workspaceRoot,
      onClick: event => {
        const rect = event.currentTarget.getBoundingClientRect()
        setMenu({ x: Math.max(8, rect.left), y: rect.bottom + 4 })
      },
    },
      React.createElement('span', { className: 'iwb-project-badge' },
        React.createElement(StripeIcon, { tool: 'project', size: 13 })),
      React.createElement('span', { className: 'iwb-project-name' },
        workspaceTitle,
        showProject ? React.createElement('span', { className: 'iwb-project-current' }, ` / ${projectTitle}`) : null,
      ),
      React.createElement('span', { className: 'iwb-project-caret' },
        React.createElement(ChevronDown, { size: 11 })),
    ),
    state.status.isRepo === true
      ? React.createElement('span', { className: 'iwb-branch-chip', title: state.status.upstream ?? '' },
          React.createElement(IconGit, { width: 12, height: 12 }),
          React.createElement('span', { className: 'iwb-branch-name' }, detached ? (state.status.oid ?? 'HEAD').slice(0, 7) : (branch ?? 'HEAD')),
          detached ? React.createElement('span', { className: 'iwb-behind' }, t('git.detached')) : null,
          ahead > 0
            ? React.createElement('button', {
                type: 'button',
                className: 'iwb-ahead iwb-ahead-btn',
                title: interpolate(t('git.aheadTitle'), { upstream: upstream === '' ? t('common.branch') : upstream, count: ahead }),
                onClick: event => {
                  event.stopPropagation()
                  setPushMenu({ x: event.clientX, y: event.clientY + 8 })
                },
              }, `↑${ahead}`)
            : null,
          behind > 0
            ? React.createElement('button', {
                type: 'button',
                className: 'iwb-behind iwb-ahead-btn',
                title: interpolate(t('git.behindTitle'), { count: behind }),
                onClick: event => {
                  event.stopPropagation()
                  setPushMenu({ x: event.clientX, y: event.clientY + 8 })
                },
              }, `↓${behind}`)
            : null,
        )
      : null,
    React.createElement('div', { className: 'iwb-top-spacer' }),
    React.createElement('div', { className: 'iwb-run-bar' },
      React.createElement('button', {
        type: 'button',
        className: 'iwb-run-select',
        title: activeRun !== null ? `${activeRun.label} (${activeRun.command ?? ''})` : t('run.selectConfig'),
        onClick: (event) => {
          if (runConfigs.length === 0) {
            store.openRunAnything?.()
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          setRunMenu({ x: Math.max(8, rect.left), y: rect.bottom + 4 })
        },
      },
        React.createElement('span', { className: 'iwb-run-select-icon' },
          React.createElement(IconTerminal, { width: 12, height: 12 })),
        activeRun !== null
          ? React.createElement(React.Fragment, null,
              activeRunDisplay.scope !== ''
                ? React.createElement(React.Fragment, null,
                    React.createElement('span', { className: 'iwb-run-select-scope' }, activeRunDisplay.scope),
                    React.createElement('span', { className: 'iwb-run-select-sep' }, '/'),
                  )
                : null,
              React.createElement('span', { className: 'iwb-run-select-label' }, activeRunDisplay.name),
            )
          : React.createElement('span', { className: 'iwb-run-select-label iwb-run-select-empty' }, t('run.empty')),
        React.createElement(ChevronDown, { size: 11 }),
      ),
      React.createElement('button', {
        type: 'button',
        className: 'iwb-run-play',
        title: t('run.execute'),
        onClick: () => {
          if (activeRun === null && runConfigs.length === 0) {
            store.openRunAnything?.()
            return
          }
          store.runConfiguration?.()
        },
      },
        React.createElement(IconPlay, { width: 10, height: 10 }),
        React.createElement('span', null, label(t, 'run.playBtn', 'Run')),
      ),
    ),
    // PRD-v8 §4.2: the top bar carries ONE button now.
    //
    // The three that are gone had a better home each:
    //   - "hide all" (Ctrl+Shift+F12) had a keyboard path and one button of
    //     its own is not worth a slot in the bar;
    //   - "fullscreen" duplicated the button of the HOST's right sidebar, and
    //     F11 still does the same thing;
    //   - "refresh" duplicated the refresh of the Project panel, which is
    //     where the file tree lives.
    // Removing a button is a CONFLATION of the entry, never of the function.
    React.createElement('button', {
      type: 'button', className: 'iwb-iconbtn', title: t('common.settings'), 'aria-label': t('common.settings'), onClick: onOpenSettings,
    }, React.createElement(IconGear, { width: 15, height: 15 })),
    menu !== null
      ? React.createElement(ContextMenu, {
          x: menu.x, y: menu.y, onClose: () => setMenu(null),
          items: [
            { label: t('common.root') },
            ...(state.workspaces.length > 0
              ? state.workspaces.map(workspace => ({
                  key: workspace.path,
                  text: workspace.title,
                  icon: workspace.path === state.workspaceRoot ? React.createElement(IconPin, { width: 9, height: 9, style: { color: 'var(--iwb-accent)' } }) : null,
                  action: () => { void store.setRoot(workspace.path) },
                }))
              : [{ text: t('project.empty'), disabled: true }]),
            null,
            { key: 'project', text: t('project.selectProject'), action: () => store.openProjectPicker() },
            { key: 'open', text: t('project.openWorkspace'), action: () => store.openRootPicker() },
          ],
        })
      : null,
    pushMenu !== null
      ? React.createElement(ContextMenu, {
          x: pushMenu.x, y: pushMenu.y, onClose: () => setPushMenu(null),
          items: [
            { label: interpolate(t('git.aheadTitle'), { upstream: upstream === '' ? t('common.branch') : upstream, count: ahead }) },
            { key: 'push', text: t('git.aheadPush'), disabled: ahead === 0, action: () => { void store.push() } },
            ...(behind > 0
              ? [{ key: 'pull', text: t('git.pull'), action: () => { void store.pull?.() } }]
              : []),
            { key: 'fetch', text: t('git.fetch'), action: () => { void store.fetchRemote?.() } },
            { key: 'history', text: t('git.aheadHistory'), action: () => store.showTool('git') },
            ...(behind > 0
              ? [{ key: 'behind', text: interpolate(t('git.behindTitle'), { count: behind }), disabled: true }]
              : []),
          ],
        })
      : null,
    runMenu !== null
      ? React.createElement(ContextMenu, {
          x: runMenu.x,
          y: runMenu.y,
          onClose: () => setRunMenu(null),
          items: groupedRunMenuItems,
        })
      : null,
  )
}

function Stripe({ store, state }) {
  const t = store.t
  const sessions = state.terminal.sessions.length
  const button = (tool, active, children) => React.createElement('button', {
    type: 'button',
    className: `iwb-stripe-btn ${active ? 'iwb-on' : ''}`,
    title: `${t(`${tool}.title`)} (${state.settings?.shortcuts?.[tool] ?? ''})`,
    onClick: () => store.toggleTool(tool),
  }, children)
  return React.createElement('div', { className: 'iwb-stripe' },
    button('project', state.layout.left === 'project',
      React.createElement(StripeIcon, { tool: 'project', size: 20 })),
    button('commit', state.layout.left === 'commit',
      React.createElement('span', null,
        React.createElement(StripeIcon, { tool: 'commit', size: 20 }),
        state.changeCount > 0 ? React.createElement('span', { className: 'iwb-badge' }, state.changeCount > 99 ? '99+' : state.changeCount) : null,
      )),
    React.createElement('div', { className: 'iwb-stripe-spacer' }),
    button('git', state.layout.bottom === 'git',
      React.createElement(StripeIcon, { tool: 'git', size: 20 })),
    button('terminal', state.layout.bottom === 'terminal',
      React.createElement('span', null,
        React.createElement(StripeIcon, { tool: 'terminal', size: 20 }),
        sessions > 0 ? React.createElement('span', { className: 'iwb-badge iwb-badge-dirty' }, sessions) : null,
      )),
  )
}

/**
 * Repository picker for the Git tool window (GIT-01).
 *
 * The Git panel works against its own repository: picking one here never
 * touches the Project file tree or the open tabs. The control lives in the
 * Terminal/Git dock header and is only active while the Git window is the
 * visible one.
 */
function RepoSwitch({ store, state }) {
  const t = store.t
  const [anchor, setAnchor] = useState(null)
  const [placement, setPlacement] = useState(null)
  const holderRef = useRef(null)
  const current = typeof state.gitRepoRoot === 'string' ? state.gitRepoRoot : ''
  const enabled = state.layout.bottom === 'git'
  const name = current === '' ? '' : (baseName(current) || current)

  useEffect(() => {
    if (anchor === null) return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && event.target.closest('.iwb-branch-popover, .iwb-branch-switch, .iwb-repo-switch') !== null) return
      setAnchor(null)
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [anchor])

  // The dock header sits at the bottom of the workbench: measure the popover
  // once and place it below the button when there is room, above it otherwise.
  useEffect(() => {
    if (anchor === null) return undefined
    const holder = holderRef.current
    if (holder === null) return undefined
    const popover = holder.querySelector('.iwb-branch-popover')
    if (popover === null) return undefined
    const height = popover.getBoundingClientRect().height
    if (!(height > 0)) return undefined
    const below = anchor.bottom + 4
    const top = below + height + 8 <= window.innerHeight
      ? below
      : Math.max(8, anchor.top - height - 4)
    setPlacement({ top })
    return undefined
  }, [anchor])

  return React.createElement(React.Fragment, null,
    React.createElement('button', {
      type: 'button',
      // The base class keeps the Git panel's switcher look; the dock modifier
      // gives this one its own room, so the tab label and the repository name
      // do not run together.
      className: 'iwb-branch-switch iwb-dock-repo',
      disabled: !enabled,
      title: !enabled
        ? label(t, 'git.switchRepoDisabled', 'Only the Git window can switch repositories')
        : (current === '' ? label(t, 'git.pickRepoHint', 'Pick a repository in the Terminal/Git header') : current),
      onClick: event => {
        if (!enabled) return
        const rect = event.currentTarget.getBoundingClientRect()
        const left = Math.max(6, Math.min(rect.left, window.innerWidth - 268))
        setPlacement(null)
        setAnchor({ left, top: rect.top, bottom: rect.bottom })
      },
    },
      React.createElement('span', { className: 'iwb-dock-repo-dot' }),
      React.createElement('span', { className: 'iwb-repo-name' }, name === '' ? label(t, 'git.pickRepo', 'Choose repository') : name),
      React.createElement('span', { className: 'iwb-branch-caret' }, React.createElement(ChevronDown, { size: 11 })),
    ),
    anchor !== null
      ? React.createElement('div', {
          ref: holderRef,
          style: { width: 0, height: 0, opacity: placement === null ? 0 : 1 },
        },
          React.createElement(RepoPopover, {
            store, x: anchor.left, y: placement?.top ?? anchor.bottom + 4,
            onClose: () => setAnchor(null),
          }),
        )
      : null,
  )
}

function BottomTabs({ store, state }) {
  const t = store.t
  const tool = state.layout.bottom
  if (tool === null || tool === undefined) return null
  return React.createElement('div', { className: 'iwb-bottom-tabs' },
    React.createElement('button', {
      type: 'button', className: `iwb-bottom-tab ${tool === 'terminal' ? 'iwb-on' : ''}`,
      onClick: () => store.showTool('terminal'),
    },
      React.createElement(IconTerminal, { width: 13, height: 13 }), t('terminal.title'),
      state.terminal.sessions.length > 0 ? React.createElement('span', { className: 'iwb-badge' }, state.terminal.sessions.length) : null,
    ),
    React.createElement('button', {
      type: 'button', className: `iwb-bottom-tab ${tool === 'git' ? 'iwb-on' : ''}`,
      onClick: () => store.showTool('git'),
    }, React.createElement(IconGit, { width: 13, height: 13 }), t('git.title')),
    React.createElement(RepoSwitch, { store, state }),
    React.createElement('button', {
      type: 'button', className: 'iwb-iconbtn iwb-bottom-close', title: t('common.close'),
      onClick: () => store.setLayout({ bottom: null }),
    }, React.createElement(IconClose, { width: 13, height: 13 })),
  )
}


/**
 * The status bar of the workbench.
 *
 * The status items of the plugins are rendered on the RIGHT of the bar: the
 * core fills the left half with its own items, the plugins bring theirs.
 *
 * @param {{store: object, state: object, contract?: object, renderSlot?: Function}} props
 */
function StatusBar({ store, state, contract = null, renderSlot = null }) {
  const t = store.t
  const summary = store.summary()
  const active = state.tabs.find(tab => tab.id === state.activeId)
  const text = active?.payload?.kind === 'text' ? active.payload : undefined
  // The line count and the word count are counted by the store, once, when the
  // buffer is read or written (A1). The status bar re-renders on every
  // keystroke and on every git poll, so a scan of the text here would be paid
  // over and over again.
  const stats = active?.stats
  const lines = stats?.lines
  const words = stats?.words
  const encoding = text === undefined
    ? undefined
    : text.encoding === 'utf-8-bom'
      ? 'UTF-8 BOM'
      : text.encoding === 'utf-16le'
        ? 'UTF-16 LE'
        : text.encoding === 'utf-16be'
          ? 'UTF-16 BE'
          : (typeof text.encoding === 'string' && text.encoding !== 'utf-8'
              ? text.encoding.toUpperCase()
              : 'UTF-8')
  const eol = text === undefined ? undefined : (text.eol === '\r\n' ? 'CRLF' : 'LF')
  const cursor = state.cursor !== null && state.cursor !== undefined && active?.editing === true ? state.cursor : null
  return React.createElement('div', { className: 'iwb-statusbar' },
    React.createElement('span', { className: 'iwb-status-item' },
      React.createElement('span', { className: `iwb-status-dot ${state.statusError !== null ? 'iwb-busy' : ''}` }),
      state.status.isRepo === true ? t('status.ready') : t('welcome.noRepo'),
    ),
    summary.branch !== undefined
      ? React.createElement('span', { className: 'iwb-status-item', style: { cursor: 'pointer' }, onClick: () => store.showTool('git') }, summary.branch)
      : null,
    summary.changes > 0
      ? React.createElement('span', { className: 'iwb-status-item', style: { cursor: 'pointer' }, onClick: () => store.showTool('commit') }, `${summary.changes} ${t('status.changes')}`)
      : null,
    React.createElement('button', {
      type: 'button',
      className: `iwb-status-follow ${state.followAgent === true ? 'iwb-on' : ''}`,
      title: t('ai.followAgent'),
      'aria-pressed': state.followAgent === true,
      onClick: () => store.toggleFollowAgent?.(),
    },
      React.createElement(IconSparkles, { width: 11, height: 11 }),
      React.createElement('span', null, state.followAgent === true ? t('ai.followOn') : t('ai.followOff')),
    ),
    React.createElement('div', { className: 'iwb-spacer' }),
    // The status items of the plugins sit on the right of the bar. They are
    // ordinary slot occupants: the core hands them the contract and does not
    // know what they show.
    renderSlot !== null && contract !== null
      ? React.createElement(ErrorBoundary, { fallback: null, resetKey: SLOT_KEYS.statusItem }, renderSlot(SLOT_KEYS.statusItem, { contract }))
      : null,
    cursor !== null
      ? React.createElement('span', { className: 'iwb-status-item' }, `${t('editor.line')} ${cursor.line}:${cursor.col}`)
      : null,
    lines !== undefined
      ? React.createElement('span', { className: 'iwb-status-item iwb-status-lines-item' }, `${lines} ${t('editor.lines')}`)
      : null,
    // The word count belongs to the Markdown and the plain text files only
    // (A1); the store leaves it out for every other file type.
    words !== undefined
      ? React.createElement('span', {
          className: 'iwb-status-item iwb-status-words-item',
          // The number has to be explainable: the tooltip says how a mixed
          // document is counted.
          title: label(t, 'status.wordsHint', 'CJK characters count one by one; Latin text counts one word per space'),
        }, `${words} ${t('status.words')}`)
      : null,
    encoding !== undefined
      ? React.createElement('span', { className: 'iwb-status-item iwb-status-encoding-item' }, `${encoding} ${eol}`)
      : null,
    React.createElement('span', { className: 'iwb-status-item iwb-status-hint-item' },
      React.createElement(Kbd, null, state.settings?.shortcuts?.project ?? 'Alt+1'),
      React.createElement('span', { style: { marginLeft: 4 } }, t('project.title')),
    ),
    React.createElement('span', { className: 'iwb-status-item iwb-status-hint-item' },
      React.createElement(Kbd, null, state.settings?.shortcuts?.terminal ?? 'Alt+F12'),
      React.createElement('span', { style: { marginLeft: 4 } }, t('terminal.title')),
    ),
  )
}

function RootPicker({ store, state }) {
  const t = store.t
  const [path, setPath] = useState('')
  if (state.rootPicker !== true) return null
  return React.createElement('div', { className: 'iwb-modal-backdrop', onMouseDown: event => { if (event.target === event.currentTarget) store.closeRootPicker() } },
    React.createElement('div', { className: 'iwb-modal', role: 'dialog', 'aria-modal': 'true' },
      React.createElement('h2', null, t('project.openWorkspace')),
      React.createElement('div', { className: 'iwb-root-picker' },
        React.createElement('div', { className: 'iwb-root-list' },
          state.workspaces.map(workspace => React.createElement('button', {
            key: workspace.path,
            type: 'button',
            className: 'iwb-root-item',
            onClick: () => { store.closeRootPicker(); void store.setRoot(workspace.path) },
          },
            React.createElement(StripeIcon, { tool: 'project', size: 16 }),
            React.createElement('span', { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
              React.createElement('b', null, workspace.title),
              React.createElement('span', { className: 'iwb-root-path' }, workspace.path),
            ),
          )),
        ),
        React.createElement('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
          React.createElement('input', {
            className: 'iwb-input',
            style: { flex: 1, width: 'auto' },
            placeholder: t('project.workspacePath'),
            value: path,
            onChange: event => setPath(event.target.value),
            onKeyDown: event => { if (event.key === 'Enter' && path.trim() !== '') { void store.addWorkspace(path.trim()) } },
          }),
          React.createElement('button', {
            type: 'button', className: 'iwb-textbtn iwb-primary', disabled: path.trim() === '',
            onClick: () => { void store.addWorkspace(path.trim()) },
          }, t('common.open')),
        ),
      ),
      React.createElement('div', { className: 'iwb-modal-actions', style: { marginTop: 16 } },
        React.createElement('button', { type: 'button', className: 'iwb-textbtn', onClick: () => store.closeRootPicker() }, t('common.cancel')),
      ),
    ),
  )
}

function ProjectPicker({ store, state }) {
  const t = store.t
  if (state.projectPicker !== true) return null
  const projects = Array.isArray(state.projects) ? state.projects : []
  const root = projects.filter(project => project.isRoot === true)
  const children = projects.filter(project => project.isRoot !== true)
  const choice = project => React.createElement('button', {
    key: project.path,
    type: 'button',
    className: `iwb-project-choice ${project.path === state.root ? 'iwb-current' : ''}`,
    title: project.path,
    onClick: () => { void store.selectProject(project.path) },
  },
    React.createElement('span', { className: 'iwb-project-choice-icon' },
      project.isRepo === true
        ? React.createElement(IconGit, { width: 15, height: 15 })
        : React.createElement(FileTypeIcon, { kind: 'folder', size: 15 }),
    ),
    React.createElement('span', { className: 'iwb-project-choice-text' },
      React.createElement('b', null, project.name),
      React.createElement('span', { className: 'iwb-project-choice-path' }, project.path),
    ),
    project.isRepo === true
      ? React.createElement('span', { className: 'iwb-project-repo-badge' }, t('project.gitRepo'))
      : null,
    project.path === state.root
      ? React.createElement('span', { className: 'iwb-project-current-badge' }, t('project.current'))
      : null,
  )
  return React.createElement('div', {
    className: 'iwb-modal-backdrop',
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeProjectPicker() },
  },
    React.createElement('div', {
      className: 'iwb-modal iwb-project-picker', role: 'dialog', 'aria-modal': 'true',
    },
      React.createElement('h2', null, t('project.selectProject')),
      React.createElement('p', { className: 'iwb-modal-hint' }, t('project.selectProjectHint')),
      React.createElement('div', { className: 'iwb-project-picker-list' },
        React.createElement('div', { className: 'iwb-project-group' }, t('project.workspaceRoot')),
        ...root.map(choice),
        React.createElement('div', { className: 'iwb-project-group' }, t('project.subdirectories')),
        children.length === 0
          ? React.createElement('div', { className: 'iwb-project-empty' }, t('project.noSubdirectories'))
          : children.map(choice),
      ),
      React.createElement('div', { className: 'iwb-modal-actions' },
        React.createElement('button', {
          type: 'button', className: 'iwb-textbtn',
          onClick: () => { void store.loadProjects() },
        }, React.createElement(IconRefresh, { width: 12, height: 12 }), t('project.refreshProjects')),
        React.createElement('button', {
          type: 'button', className: 'iwb-textbtn', onClick: () => store.closeProjectPicker(),
        }, t('common.cancel')),
      ),
    ),
  )
}

function SettingsModal({ store, state, contract = null, renderSlot = null, onClose }) {
  const t = store.t
  const [status, setStatus] = useState({ saving: false, saved: false })
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return React.createElement('div', { className: 'iwb-modal-backdrop', onMouseDown: event => { if (event.target === event.currentTarget) onClose() } },
    React.createElement('div', { className: 'iwb-modal iwb-settings-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('settings.title') },
      React.createElement('div', { className: 'iwb-modal-head' },
        React.createElement('div', { className: 'iwb-settings-modal-heading' },
          React.createElement('h2', null, t('settings.title')),
        ),
        status.saving === true
          ? React.createElement('span', { className: 'iwb-settings-saved-pill', role: 'status', 'aria-live': 'polite' }, t('settings.saving'))
          : (status.saved === true
              ? React.createElement('span', { className: 'iwb-settings-saved-pill iwb-ok', role: 'status', 'aria-live': 'polite' }, t('settings.saved'))
              : null),
        React.createElement('button', {
          type: 'button', className: 'iwb-iconbtn', title: t('common.close'), 'aria-label': t('common.close'),
          onClick: onClose,
        }, React.createElement(IconClose, { width: 14, height: 14 })),
      ),
      React.createElement('div', { className: 'iwb-modal-body' },
        React.createElement(SettingsForm, { store, state, compact: true, contract, renderSlot, onStatusChange: setStatus }),
      ),
    ),
  )
}

/**
 * The workbench of one Session.
 *
 * The `renderSlot` face comes from the slot registration: it is how the four
 * child slots of the contract are rendered (PRD-v6 §3.3). The workbench
 * renders them and hands every occupant the contract as a prop.
 *
 * @param {{store: object, visible?: boolean, renderSlot?: Function}} props
 */
export function Workbench({ store, visible = true, renderSlot = null }) {
  const state = useWorkbench(store)
  // The side the four entries dock on. The settings document may not have
  // loaded yet (or may predate this option), so only an explicit 'left'
  // moves the stripe: everything else falls back to the default side.
  const entrySide = state.settings?.layout?.entrySide === 'left' ? 'left' : DEFAULT_ENTRY_SIDE
  const density = state.settings?.ui?.density === 'compact' ? 'compact' : 'comfortable'
  const [settingsOpen, setSettingsOpen] = useState(false)
  const isSettingsModalOpen = settingsOpen || state.settingsOpen === true
  const openSettings = useCallback(() => { setSettingsOpen(true); store.openSettingsModal?.() }, [store])
  const closeSettings = useCallback(() => { setSettingsOpen(false); store.closeSettingsModal?.() }, [store])
  const leftRef = useRef(null)
  const rootRef = useRef(null)
  // The contract of this session. It is built once per store: the editor
  // seam belongs to the store, so the extensions of one session never leak
  // into another one.
  const contract = useMemo(() => createContract(store), [store])

  useEffect(() => {
    if (!visible) return
    store.activate()
    return () => { store.deactivate() }
  }, [store, visible])

  // The stylesheet's container query and this observer share `STACK_WIDTH`, so
  // the body CSS and the tool-group behavior flip at exactly the same width.
  // `transition` is false for the first measurement: opening the IDE in a
  // narrow pane keeps its default tool visible instead of hiding it.
  useEffect(() => {
    const element = rootRef.current
    if (element === null || typeof ResizeObserver !== 'function') return undefined
    let measured = false
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect?.width ?? 0
      if (!(width > 0)) return
      store.setStacked(width <= STACK_WIDTH, { transition: measured })
      measured = true
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [store])

  const startLeftResize = (event) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = state.layout.leftWidth
    const move = (moveEvent) => {
      // The dock grows away from the editor column. With the entries on the
      // right the dock sits on the right of the editor, so a pointer moving
      // right has to shrink it - the same gesture must widen the dock on
      // whichever side it is docked.
      const delta = entrySide === 'right' ? -(moveEvent.clientX - startX) : moveEvent.clientX - startX
      store.setLayout({ leftWidth: Math.max(220, Math.min(680, startWidth + delta)) })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const startBottomResize = (event) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = state.layout.bottomHeight
    const move = (moveEvent) => {
      store.setLayout({ bottomHeight: Math.max(100, Math.min(680, startHeight - (moveEvent.clientY - startY))) })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onBlur = () => {
      if (store.autoSaveMode?.() === 'focusChange') {
        void store.saveDirtyTabs?.()
      }
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [store])

  let left = null
  if (state.layout.left !== null && state.layout.left !== undefined) {
    left = React.createElement('div', {
      className: 'iwb-left',
      ref: leftRef,
      style: { '--iwb-left-width': `${state.layout.leftWidth}px` },
    },
      state.layout.left === 'project'
        ? React.createElement(MemoProjectPanel, { store })
        : React.createElement(MemoCommitPanel, { store }),
      React.createElement('div', { className: 'iwb-left-resizer', onPointerDown: startLeftResize }),
    )
  }

  const bottom = state.layout.bottom !== null && state.layout.bottom !== undefined ? state.layout.bottom : null
  const terminalKeep = state.terminal.sessions.length > 0
  const bottomNode = bottom !== null || terminalKeep
    ? React.createElement('div', {
        className: `iwb-bottom ${bottom === null ? 'iwb-bottom-hidden' : ''}`,
        style: { height: bottom === null ? 0 : state.layout.bottomHeight },
      },
        bottom !== null
          ? React.createElement(React.Fragment, null,
              React.createElement('div', { className: 'iwb-bottom-resizer', onPointerDown: startBottomResize }),
              React.createElement(BottomTabs, { store, state }),
            )
          : null,
        React.createElement('div', { className: 'iwb-bottom-body' },
          bottom === 'git' ? React.createElement(MemoGitPanel, { store }) : null,
          terminalKeep
            ? React.createElement('div', {
                className: bottom === 'terminal' ? 'iwb-bottom-content' : 'iwb-term-hidden',
              }, React.createElement(MemoTerminalPanel, { store, visible: bottom === 'terminal' }))
            : (bottom === 'terminal' ? React.createElement(MemoTerminalPanel, { store, visible: true }) : null),
        ),
      )
    : null

  // The side rides on the root so one class switches the whole layout: the
  // stylesheet reorders the body and mirrors its borders, and the left
  // (default) side keeps every existing rule untouched.
  return React.createElement('div', { className: `iwb-root iwb-side-${entrySide}`, 'data-density': density, ref: rootRef },
    React.createElement(TopBar, { store, state, onOpenSettings: openSettings }),
    React.createElement('div', { className: 'iwb-body' },
      React.createElement(Stripe, { store, state }),
      left,
      React.createElement('div', { className: 'iwb-center' },
        React.createElement(MemoEditorArea, { store, contract, renderSlot }),
      ),
    ),
    // The Terminal/Git dock spans the whole workbench width: it is a sibling
    // of the body, so the left dock shrinks above it instead of squeezing it.
    bottomNode,
    React.createElement(StatusBar, { store, state, contract, renderSlot }),
    state.phase === 'booting'
      ? React.createElement('div', { className: 'iwb-empty', style: { position: 'absolute', inset: 0, background: 'var(--iwb-bg)' } }, store.t('common.loading'))
      : null,
    state.fatal !== null && state.fatal !== undefined
      ? React.createElement('div', { className: 'iwb-modal-backdrop' },
          React.createElement('div', { className: 'iwb-modal' },
            React.createElement('h2', null, store.t('common.error')),
            React.createElement('p', null, state.fatal),
            React.createElement('div', { className: 'iwb-modal-actions' },
              React.createElement('button', { type: 'button', className: 'iwb-textbtn iwb-primary', onClick: () => { store.set({ fatal: null }); void store.init() } }, store.t('common.retry')),
            ),
          ),
        )
      : null,
    React.createElement(ConfirmModal, { dialog: state.confirm, onClose: () => store.dismissConfirm() }),
    React.createElement(QuickOpen, { store, state }),
    React.createElement(RecentFilesModal, { store, state }),
    React.createElement(FileStructureModal, { store, state }),
    React.createElement(LocalHistoryModal, { store, state }),
    React.createElement(RunAnythingModal, { store, state }),
    React.createElement(ScratchPickerModal, { store, state }),
    // Find in Files is a popup over the whole workbench (PRD-v5 FIND-01):
    // it is a tool, not a document, so it takes no tab and hides no code.
    React.createElement(SearchPopup, { store }),
    React.createElement(Toast, { toast: state.toast }),
    React.createElement(RootPicker, { store, state }),
    React.createElement(ProjectPicker, { store, state }),
    isSettingsModalOpen
      ? React.createElement(SettingsModal, { store, state, contract, renderSlot, onClose: closeSettings })
      : null,
  )
}
