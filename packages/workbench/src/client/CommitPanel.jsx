/**
 * Commit tool window — JetBrains model.
 *
 *   Changes / Unversioned Files
 *     checkbox = "include in this commit"; the row never changes group
 *     (checking stages the file, unchecking restages it);
 *     optional Group by Directory and client-side Changelists;
 *     double click opens the Change View, right click the file actions.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ContextMenu, SelectPopover } from './ui.jsx'
import {
  FileTypeIcon, IconBranch, IconCheck, IconClose, IconFolderTree,
  IconPlus, IconRefresh, IconRestore, IconSparkles, IconStash,
} from './icons.jsx'
import { headerState, groupByDirectory, changelistOf, DEFAULT_CHANGELIST } from './commit-model.js'
import { dirName } from './util.js'
import { shallowEqual, useStoreSlice } from './hooks.js'
import { formatTemplate as interpolate } from './i18n.js'

/**
 * Fields of the workbench state the Commit panel renders.
 *
 * `entries` is part of the slice even though the groups are read through the
 * store getters: the panel has to re-render when the changed-file list moves.
 * `workspaceRoot` is there for the same reason — the changelists live under
 * the workspace key in the settings.
 * `ahead` / `upstream` drive the Push button: they say whether the branch has
 * commits that are not on its upstream yet.
 * `statusTruncated` / `statusLimit` say that the host had to cut the file
 * list short, so the panel can tell the user that the list is incomplete.
 *
 * @param {object} state workbench state
 * @returns {object} the panel's slice
 */
export function commitSlice(state) {
  return {
    commit: state.commit,
    entries: state.status.entries,
    isRepo: state.status.isRepo,
    branch: state.status.branch,
    detached: state.status.detached,
    oid: state.status.oid,
    ahead: state.status.ahead,
    upstream: state.status.upstream,
    statusTruncated: state.status.truncated === true,
    statusLimit: state.status.entryLimit,
    settings: state.settings,
    workspaceRoot: state.workspaceRoot,
  }
}

function LineStats({ stats }) {
  if (stats === undefined || stats === null) return null
  if (stats.binary === true) return React.createElement('span', { className: 'iwb-file-stat' }, 'bin')
  return React.createElement('span', { className: 'iwb-file-stat' },
    React.createElement('span', { className: 'iwb-additions' }, `+${stats.additions}`),
    React.createElement('span', { className: 'iwb-deletions' }, `-${stats.deletions}`),
  )
}

/** One changed file row: checkbox, icon, name, folder, stats, status letter. */
function FileRow({ store, selected, entry, checked, onOpen, onMenu }) {
  const name = entry.path.split(/[\\/]/).pop()
  const parent = dirName(entry.path)
  const stats = entry.staged ? entry.stagedLines : entry.unstagedLines
  const letter = entry.conflict === true ? '!' : entry.untracked === true ? 'U' : (entry.xy ?? '').replace(/\./g, '')
  return React.createElement('div', {
    className: `iwb-file-row ${selected ? 'iwb-selected' : ''} ${entry.untracked === true ? 'iwb-file-untracked' : ''} ${entry.conflict === true ? 'iwb-file-conflict' : ''}`,
    title: entry.path,
    onClick: () => store.patch('commit', { selectedPath: entry.path }),
    onDoubleClick: () => onOpen(entry),
    onContextMenu: event => onMenu(event, entry),
  },
    React.createElement('input', {
      type: 'checkbox',
      className: 'iwb-commit-checkbox',
      checked,
      disabled: entry.conflict === true,
      title: store.t('commit.check'),
      onClick: event => event.stopPropagation(),
      onChange: () => { void store.toggleCommitEntry(entry) },
    }),
    React.createElement(FileTypeIcon, { path: name, size: 14 }),
    React.createElement('span', { className: 'iwb-file-name', style: entry.conflict === true ? { color: 'var(--iwb-error)' } : undefined }, name),
    parent !== '' ? React.createElement('span', { className: 'iwb-file-dir' }, parent) : null,
    entry.conflict === true
      ? React.createElement('button', {
          type: 'button',
          className: 'iwb-textbtn iwb-small iwb-primary',
          style: { height: 18, padding: '0 6px', fontSize: 10 },
          onClick: (event) => {
            event.stopPropagation()
            void store.openConflictResolver?.(entry.path)
          },
        }, store.t('git.resolveConflict'))
      : null,
    React.createElement('span', { className: 'iwb-file-status' }, letter),
    React.createElement(LineStats, { stats }),
  )
}

/** Group header with a tri-state "include all" checkbox. */
function GroupHeader({ store, title, entries, checkedPaths }) {
  const ref = useRef(null)
  const tri = headerState(entries, checkedPaths)
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = tri === 'some'
  }, [tri])
  return React.createElement('div', { className: 'iwb-group-header' },
    React.createElement('input', {
      ref,
      type: 'checkbox',
      className: 'iwb-commit-checkbox',
      checked: tri === 'all',
      disabled: entries.length === 0,
      title: tri === 'all' ? store.t('commit.uncheckAll') : store.t('commit.checkAll'),
      onChange: () => { void store.setCommitChecked(entries, tri !== 'all') },
    }),
    React.createElement('span', { className: 'iwb-group-title-text' }, title),
    React.createElement('span', { className: 'iwb-count' }, entries.length),
  )
}

/** One directory heading inside a group (Group by Directory). */
function DirectorySection({ store, dir, entries, checkedPaths, selectedPath, onOpen, onMenu }) {
  return React.createElement('div', { className: 'iwb-dir-section' },
    React.createElement('div', { className: 'iwb-dir-heading' }, dir === '' ? store.t('common.root') : dir),
    entries.map(entry => React.createElement(FileRow, {
      key: entry.path, store, selected: selectedPath === entry.path, entry,
      checked: checkedPaths.has(entry.path), onOpen, onMenu,
    })),
  )
}

export function CommitPanel({ store, state }) {
  const t = store.t
  // `state` is still accepted (the Workbench cleanup drops the prop in a
  // parallel step) but the panel reads its own slice from now on.
  const slice = useStoreSlice(store, commitSlice, shallowEqual)
  const groups = store.commitGroups
  const commit = slice.commit
  const checkedPaths = store.checkedCommitPaths
  const changelists = store.changelists
  const groupByDir = slice.settings?.commit?.groupByDirectory === true
  const textareaRef = useRef(null)
  const initial = slice.oid === undefined
  const [menu, setMenu] = useState(null)
  const [commitMenu, setCommitMenu] = useState(null)
  const [dialog, setDialog] = useState(null)
  const history = useMemo(() => commit.messages.map(message => ({
    value: message,
    label: message.split('\n')[0].slice(0, 70),
  })), [commit.messages])

  useEffect(() => {
    if ((commit.focusTick ?? 0) > 0) {
      window.setTimeout(() => {
        const element = textareaRef.current
        if (element !== null) {
          element.focus()
          element.setSelectionRange(element.value.length, element.value.length)
        }
      }, 30)
    }
  }, [commit.focusTick])

  const canCommit = commit.committing !== true && (checkedPaths.size > 0 || commit.amend === true)
  // The Push button is independent of the Commit button: the user pushes the
  // commits that are already made, so it must stay usable when there is
  // nothing left to stage (PUSH-01).
  //
  // It also stays clickable when there is nothing to push. A branch without
  // an upstream has no `# branch.ab` in the porcelain output, so `ahead` is
  // undefined - and a disabled button dispatches no mouse event at all: its
  // tooltip never shows and the "this branch has no upstream, run this
  // command" message of the store is unreachable from the UI (R16). Only a
  // running push disables the button.
  const hasUpstream = typeof slice.upstream === 'string' && slice.upstream !== ''
  const canPush = commit.pushing !== true && slice.isRepo !== false
  const pushHint = hasUpstream ? t('commit.pushHint') : t('commit.pushNoUpstream')
  const commitSettings = slice.settings?.commit ?? {}
  const taskDefs = [
    ['tests', t('commit.taskTests'), commitSettings.testCommand],
    ['optimize', t('commit.taskOptimize'), commitSettings.optimizeImportsCommand],
    ['cleanup', t('commit.taskCleanup'), commitSettings.cleanupCommand],
  ].filter(([, , command]) => typeof command === 'string' && command.trim() !== '')
  const customLists = Object.keys(changelists.lists).filter(name => name !== DEFAULT_CHANGELIST)

  const openChange = (entry) => {
    // A porcelain entry that ends with a slash is a DIRECTORY: the host has no
    // diff for it and would answer with the raw English error
    // 'path is a directory'. Say it in the user's language instead.
    if (entry.path.endsWith('/')) {
      store.toast('error', t('commit.entryIsDirectory'))
      return
    }
    if (entry.untracked === true) store.openDiff({ path: entry.path, untracked: true })
    else store.openDiff({ path: entry.path, against: 'head' })
  }

  const openMenuFor = (event, entry) => {
    event.preventDefault()
    event.stopPropagation()
    store.patch('commit', { selectedPath: entry.path })
    setMenu({ x: event.clientX, y: event.clientY, entry })
  }

  const rollback = () => {
    const selected = store.changedEntries.filter(entry => entry.path === commit.selectedPath)
    const entries = selected.length > 0 ? selected : store.changedEntries.filter(entry => checkedPaths.has(entry.path))
    if (entries.length === 0) return
    store.askConfirm(
      t('commit.rollbackTitle'),
      `${t('commit.discardBody')}\n${entries.length}`,
      t('commit.rollback'),
      () => { void store.discardEntries(entries) },
    )
  }

  const menuItems = useMemo(() => {
    if (menu === null) return []
    const entry = menu.entry
    const patchEntry = { path: entry.path, untracked: entry.untracked === true }
    const items = [
      ...(entry.conflict === true
        ? [{ key: 'resolve', text: t('git.resolveConflict'), action: () => { void store.openConflictResolver?.(entry.path) } }, null]
        : []),
      { key: 'show', text: t('commit.showDiff'), action: () => openChange(entry) },
      { key: 'jump', text: t('commit.jumpToSource'), shortcut: slice.settings?.shortcuts?.jumpToSource ?? 'F4', action: () => store.jumpToSource(entry.path) },
      null,
      {
        key: 'changelist', text: t('commit.moveToChangelist'),
        submenu: [
          ...customLists.map(name => ({ key: `cl-${name}`, text: name, action: () => { void store.moveToChangelist([entry.path], name) } })),
          { key: 'cl-default', text: DEFAULT_CHANGELIST, action: () => { void store.moveToChangelist([entry.path], DEFAULT_CHANGELIST) } },
          { key: 'cl-new', text: t('commit.newChangelist'), action: () => setDialog({ kind: 'changelist', name: '', paths: [entry.path] }) },
        ],
      },
      entry.untracked === true
        ? { key: 'ignore', text: t('commit.addToIgnore'), action: () => { void store.ignoreEntry(entry.path) } }
        : null,
      {
        key: 'shelve',
        text: t('shelf.shelveChanges'),
        action: () => setDialog({ kind: 'shelve', name: '', paths: [entry.path] }),
      },
      null,
      { key: 'revert', text: t('commit.revert'), danger: true, action: () => store.revertChange(patchEntry) },
    ]
    return items
  }, [menu, customLists.join('|'), t, slice.settings?.shortcuts])

  const renderEntries = (entries) => {
    if (entries.length === 0) return null
    if (!groupByDir) {
      return entries.map(entry => React.createElement(FileRow, {
        key: entry.path, store, selected: commit.selectedPath === entry.path, entry,
        checked: checkedPaths.has(entry.path), onOpen: openChange, onMenu: openMenuFor,
      }))
    }
    return groupByDirectory(entries).map(section => React.createElement(DirectorySection, {
      key: section.dir, store, dir: section.dir, entries: section.entries,
      checkedPaths, selectedPath: commit.selectedPath, onOpen: openChange, onMenu: openMenuFor,
    }))
  }

  const activeList = changelists.active ?? DEFAULT_CHANGELIST
  const visibleChanges = groups.changes.filter(entry => changelistOf(entry.path, changelists.lists) === activeList)
  const changesBody = visibleChanges.length === 0
    ? React.createElement('div', { className: 'iwb-group-empty' }, t('commit.noChangesGroup'))
    : (activeList === DEFAULT_CHANGELIST
        ? renderEntries(visibleChanges)
        : React.createElement('div', { className: 'iwb-changelist' },
            React.createElement('div', { className: 'iwb-changelist-head' }, activeList, React.createElement('span', { className: 'iwb-count' }, visibleChanges.length)),
            renderEntries(visibleChanges),
          ))

  const activeSubTab = commit.subTab === 'shelf' ? 'shelf' : 'commit'
  const shelves = commit.shelves ?? []
  const totalVisibleFiles = visibleChanges.length + groups.unversioned.length
  const totalRepoChanges = store.changedEntries.length
  const isCleanDefault = visibleChanges.length === 0 && groups.unversioned.length === 0 && activeList === DEFAULT_CHANGELIST

  return React.createElement('div', { className: 'iwb-commit' },
    React.createElement('div', { className: 'iwb-panel-header' },
      React.createElement('span', { className: 'iwb-panel-title' }, t('commit.title')),
      slice.isRepo === true
        ? React.createElement('span', { className: 'iwb-commit-branch-pill' },
            React.createElement(IconBranch, { width: 11, height: 11 }),
            React.createElement('span', null, slice.detached === true ? t('git.detached') : (slice.branch ?? 'HEAD')),
          )
        : React.createElement('span', { className: 'iwb-panel-sub' }, t('welcome.noRepo')),
      React.createElement('span', { className: 'iwb-spacer' }),
      React.createElement('button', {
        type: 'button',
        className: `iwb-iconbtn ${groupByDir ? 'iwb-on' : ''}`,
        title: t('commit.groupByDirectoryHint'),
        onClick: () => { void store.setGroupByDirectory(!groupByDir) },
      }, React.createElement(IconFolderTree, { width: 14, height: 14 })),
      React.createElement('button', {
        type: 'button', className: 'iwb-iconbtn', title: t('common.refresh'),
        onClick: () => { void store.refreshStatus({ initial: true }); void store.loadCommitMessages(); void store.loadShelves?.() },
      }, React.createElement(IconRefresh, { width: 14, height: 14 })),
    ),
    slice.isRepo === true
      ? React.createElement('div', { className: 'iwb-commit-subtabs' },
          React.createElement('button', {
            type: 'button',
            className: `iwb-commit-subtab ${activeSubTab === 'commit' ? 'iwb-on' : ''}`,
            onClick: () => store.setCommitSubTab?.('commit'),
          },
            React.createElement('span', null, t('commit.title')),
            totalRepoChanges > 0
              ? React.createElement('span', { className: 'iwb-commit-subtab-count' }, String(totalRepoChanges))
              : null,
          ),
          React.createElement('button', {
            type: 'button',
            className: `iwb-commit-subtab ${activeSubTab === 'shelf' ? 'iwb-on' : ''}`,
            onClick: () => store.setCommitSubTab?.('shelf'),
          },
            React.createElement('span', null, t('shelf.tab')),
            shelves.length > 0
              ? React.createElement('span', { className: 'iwb-commit-subtab-count' }, String(shelves.length))
              : null,
          ),
        )
      : null,
    slice.isRepo !== true
      ? React.createElement('div', { className: 'iwb-commit-hint' },
          React.createElement('span', null, t('project.noRepoHint')),
          React.createElement('button', {
            type: 'button', className: 'iwb-textbtn iwb-small',
            onClick: () => store.openProjectPicker(),
          }, t('project.chooseRepo')),
        )
      : null,
    activeSubTab === 'shelf'
      ? React.createElement('div', { className: 'iwb-groups iwb-shelf-list' },
          shelves.length === 0
            ? React.createElement('div', { className: 'iwb-commit-empty-state' },
                React.createElement('span', { className: 'iwb-commit-empty-badge' },
                  React.createElement(IconStash, { width: 18, height: 18 })),
                React.createElement('span', { className: 'iwb-commit-empty-title' }, t('shelf.empty')),
              )
            : shelves.map(shelf => React.createElement('div', { key: shelf.id, className: 'iwb-shelf-card' },
                React.createElement('div', { className: 'iwb-shelf-head' },
                  React.createElement('span', { className: 'iwb-shelf-title', title: shelf.name }, shelf.name),
                  shelf.branch ? React.createElement('span', { className: 'iwb-shelf-branch' }, shelf.branch) : null,
                  React.createElement('span', { className: 'iwb-spacer' }),
                  React.createElement('button', {
                    type: 'button',
                    className: 'iwb-textbtn iwb-small iwb-primary',
                    onClick: () => { void store.unshelveChanges?.(shelf.id, { removeAfterApply: false }) },
                  }, t('shelf.unshelve')),
                  React.createElement('button', {
                    type: 'button',
                    className: 'iwb-iconbtn',
                    title: t('project.delete'),
                    onClick: () => { void store.deleteShelfEntry?.(shelf.id) },
                  }, React.createElement(IconClose, { width: 12, height: 12 })),
                ),
                React.createElement('div', { className: 'iwb-shelf-files' },
                  (shelf.files ?? []).map(file => {
                    const fname = file.path.split(/[\\/]/).pop()
                    const fdir = dirName(file.path)
                    return React.createElement('div', {
                      key: file.path,
                      className: 'iwb-file-row',
                      title: file.path,
                      onClick: () => { void store.previewShelfFile?.(shelf.id, file.path) },
                    },
                      React.createElement(FileTypeIcon, { path: fname, size: 14 }),
                      React.createElement('span', { className: 'iwb-file-name' }, fname),
                      fdir !== '' ? React.createElement('span', { className: 'iwb-file-dir' }, fdir) : null,
                      React.createElement('span', { className: 'iwb-file-status' }, file.status ?? 'M'),
                      React.createElement(LineStats, { stats: { additions: file.additions ?? 0, deletions: file.deletions ?? 0 } }),
                    )
                  }),
                ),
              )),
        )
      : React.createElement(React.Fragment, null,
          React.createElement('div', { className: 'iwb-commit-toolbar' },
            React.createElement(SelectPopover, {
              compact: true,
              value: changelists.active,
              title: t('commit.changelist'),
              className: 'iwb-commit-cl-select',
              options: [
                { value: DEFAULT_CHANGELIST, label: DEFAULT_CHANGELIST },
                ...customLists.map(name => ({ value: name, label: name })),
              ],
              onChange: val => { void store.setActiveChangelist(val) },
            }),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-iconbtn iwb-commit-icon-action',
              title: t('commit.newChangelist'),
              onClick: () => setDialog({ kind: 'changelist', name: '', paths: [] }),
            }, React.createElement(IconPlus, { width: 13, height: 13 })),
            activeList !== DEFAULT_CHANGELIST
              ? React.createElement('button', {
                  type: 'button',
                  className: 'iwb-iconbtn iwb-commit-icon-action',
                  title: t('commit.deleteChangelist'),
                  onClick: () => store.askChoice(
                    t('commit.deleteChangelist'),
                    t('commit.deleteChangelistBody'),
                    [
                      { key: 'cancel', label: t('common.cancel'), action: () => {} },
                      {
                        key: 'delete', label: t('commit.deleteChangelist'), danger: true,
                        action: () => { void store.deleteChangelist(activeList) },
                      },
                    ],
                  ),
                }, React.createElement(IconClose, { width: 12, height: 12 }))
              : null,
            React.createElement('span', { className: 'iwb-spacer' }),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-commit-tool-btn',
              title: t('shelf.shelveChanges'),
              disabled: checkedPaths.size === 0 && commit.selectedPath === '',
              onClick: () => {
                const targetPaths = checkedPaths.size > 0
                  ? [...checkedPaths]
                  : (commit.selectedPath !== '' ? [commit.selectedPath] : [])
                if (targetPaths.length > 0) setDialog({ kind: 'shelve', name: '', paths: targetPaths })
              },
            },
              React.createElement(IconStash, { width: 12, height: 12 }),
              React.createElement('span', null, t('shelf.shelve')),
            ),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-commit-tool-btn iwb-commit-rollback-btn',
              title: t('commit.rollback'),
              disabled: checkedPaths.size === 0 && commit.selectedPath === '',
              onClick: rollback,
            },
              React.createElement(IconRestore, { width: 12, height: 12 }),
              React.createElement('span', null, t('commit.rollback')),
            ),
          ),
          React.createElement('div', { className: 'iwb-groups' },
            isCleanDefault
              ? React.createElement('div', { className: 'iwb-commit-empty-state' },
                  React.createElement('span', { className: 'iwb-commit-empty-badge iwb-clean' },
                    React.createElement(IconCheck, { width: 17, height: 17 })),
                  React.createElement('span', { className: 'iwb-commit-empty-title' }, t('commit.noChanges')),
                  typeof slice.ahead === 'number' && slice.ahead > 0
                    ? React.createElement('span', { className: 'iwb-commit-empty-sub' },
                        interpolate(t('git.aheadTitle'), {
                          upstream: typeof slice.upstream === 'string' && slice.upstream !== '' ? slice.upstream : t('common.branch'),
                          count: slice.ahead,
                        }))
                    : null,
                )
              : React.createElement(React.Fragment, null,
                  (visibleChanges.length > 0 || activeList !== DEFAULT_CHANGELIST)
                    ? React.createElement('div', { className: 'iwb-group' },
                        React.createElement(GroupHeader, { store, title: t('commit.changes'), entries: visibleChanges, checkedPaths }),
                        changesBody,
                      )
                    : null,
                  (groups.unversioned.length > 0 || totalVisibleFiles === 0)
                    ? React.createElement('div', { className: 'iwb-group' },
                        React.createElement(GroupHeader, { store, title: t('commit.unversioned'), entries: groups.unversioned, checkedPaths }),
                        groups.unversioned.length === 0
                          ? React.createElement('div', { className: 'iwb-group-empty' }, t('commit.noUnversioned'))
                          : renderEntries(groups.unversioned),
                      )
                    : null,
                ),
          ),
          // The host cuts the file list short when the repository has more entries
          // than the status accepts. The user has to know that the list above is
          // not the whole truth (R17).
          slice.statusTruncated
            ? React.createElement('div', { className: 'iwb-commit-hint' },
                interpolate(t('commit.statusTruncated'), { count: slice.statusLimit ?? 0 }))
            : null,
          React.createElement('div', { className: 'iwb-commit-message' },
            React.createElement('div', { className: 'iwb-commit-composer' },
              React.createElement('textarea', {
                ref: textareaRef,
                placeholder: slice.settings?.git?.commitTemplate || t('commit.messagePlaceholder'),
                value: commit.message,
                spellCheck: false,
                onChange: event => store.setCommitMessage(event.target.value),
                onKeyDown: event => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && canCommit) {
                    event.preventDefault()
                    void store.commit(commit.message, commit.amend, false)
                  }
                },
              }),
              React.createElement('div', { className: 'iwb-commit-composer-bar' },
                React.createElement('label', {
                  className: `iwb-commit-amend-pill ${commit.amend ? 'iwb-on' : ''} ${initial ? 'iwb-disabled' : ''}`,
                  title: initial ? t('commit.amendDisabled') : t('commit.amend'),
                },
                  React.createElement('input', {
                    type: 'checkbox', checked: commit.amend, disabled: initial,
                    onChange: event => store.setAmend(event.target.checked),
                  }),
                  React.createElement('span', null, t('commit.amend')),
                ),
                history.length > 0
                  ? React.createElement(SelectPopover, {
                      compact: true,
                      value: '',
                      options: history,
                      placeholder: t('commit.history'),
                      title: t('commit.history'),
                      className: 'iwb-commit-history-select',
                      renderTriggerLabel: () => t('commit.history'),
                      onChange: val => { if (val !== '') store.setCommitMessage(val) },
                    })
                  : null,
                React.createElement('span', { className: 'iwb-spacer' }),
                React.createElement('button', {
                  type: 'button',
                  className: 'iwb-composer-ai-btn',
                  title: t('ai.generateCommitMsg'),
                  disabled: store.changedEntries.length === 0 || commit.preparingAi === true,
                  onClick: () => { void store.sendCommitChangesToChat?.('message') },
                }, React.createElement(IconSparkles, { width: 11, height: 11 }), React.createElement('span', null, 'AI')),
                React.createElement('button', {
                  type: 'button',
                  className: 'iwb-composer-ai-btn',
                  title: t('ai.reviewChanges'),
                  disabled: store.changedEntries.length === 0 || commit.preparingAi === true,
                  onClick: () => { void store.sendCommitChangesToChat?.('review') },
                }, t('ai.reviewChanges')),
              ),
            ),
            taskDefs.length > 0
              ? React.createElement('div', { className: 'iwb-commit-tasks' },
                  taskDefs.map(([key, label, command]) => React.createElement('label', {
                    key, className: 'iwb-check', title: command,
                  },
                    React.createElement('input', {
                      type: 'checkbox',
                      className: 'iwb-commit-checkbox',
                      checked: commit.tasks?.[key] === true,
                      onChange: event => store.setCommitTask(key, event.target.checked),
                    }),
                    label,
                  )),
                )
              : null,
            commit.error !== null && commit.error !== undefined
              ? React.createElement('div', { className: 'iwb-error-box', style: { margin: '8px 0 0' } },
                  React.createElement('div', null, commit.error),
                  commit.lastTaskFailure !== null && commit.lastTaskFailure !== undefined
                    ? React.createElement('button', {
                        type: 'button',
                        className: 'iwb-textbtn iwb-small',
                        style: { marginTop: 6 },
                        onClick: () => {
                          store.sendDiagnosticToChat?.({
                            title: `${t('ai.askTaskFailure')}: ${commit.lastTaskFailure.command}`,
                            body: commit.lastTaskFailure.output,
                          })
                        },
                      }, React.createElement(IconSparkles, { width: 12, height: 12 }), t('ai.askTaskFailure'))
                    : null,
                )
              : null,
            React.createElement('div', { className: 'iwb-commit-actions' },
              React.createElement('div', { className: 'iwb-split-btn iwb-commit-split-btn' },
                React.createElement('button', {
                  type: 'button',
                  className: 'iwb-textbtn iwb-primary iwb-commit-submit iwb-split-main',
                  disabled: !canCommit,
                  onClick: () => { void store.commit(commit.message, commit.amend, false) },
                }, commit.committing ? t('common.loading') : t('commit.commit')),
                React.createElement('button', {
                  type: 'button',
                  className: 'iwb-textbtn iwb-primary iwb-commit-submit iwb-split-caret',
                  disabled: !canCommit,
                  title: t('commit.moreActions'),
                  'aria-label': t('commit.moreActions'),
                  onClick: (event) => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
                    const y = rect.bottom + 90 <= vh ? rect.bottom + 4 : Math.max(8, rect.top - 82)
                    setCommitMenu({ x: rect.left, y })
                  },
                }, React.createElement(ChevronDown, { size: 11 })),
              ),
              !hasUpstream && slice.isRepo === true && slice.detached !== true && typeof slice.branch === 'string' && slice.branch !== ''
                ? React.createElement('button', {
                    type: 'button',
                    className: 'iwb-textbtn iwb-commit-secondary-btn',
                    disabled: !canPush,
                    title: t('git.publish'),
                    onClick: () => { void store.publishBranch?.(slice.branch) },
                  }, t('git.publish'))
                : null,
              React.createElement('button', {
                type: 'button',
                className: `iwb-textbtn iwb-commit-secondary-btn ${typeof slice.ahead === 'number' && slice.ahead > 0 ? 'iwb-commit-push-ahead' : ''}`.trim(),
                disabled: !canPush,
                title: pushHint,
                onClick: () => { void store.push() },
              },
                commit.pushing === true ? t('commit.pushing') : t('commit.push'),
                typeof slice.ahead === 'number' && slice.ahead > 0 ? ` (${slice.ahead})` : '',
              ),
              React.createElement('span', { className: 'iwb-spacer' }),
            ),
            commitMenu !== null
              ? React.createElement(ContextMenu, {
                  x: commitMenu.x,
                  y: commitMenu.y,
                  onClose: () => setCommitMenu(null),
                  items: [
                    {
                      key: 'commit-push',
                      text: t('commit.commitAndPush'),
                      disabled: !canCommit,
                      action: () => { void store.commit(commit.message, commit.amend, true) },
                    },
                    {
                      key: 'toggle-amend',
                      text: t('commit.amend'),
                      checked: commit.amend === true,
                      disabled: initial,
                      action: () => store.setAmend(!commit.amend),
                    },
                  ],
                })
              : null,
          ),
        ),
    menu !== null ? React.createElement(ContextMenu, { x: menu.x, y: menu.y, items: menuItems, onClose: () => setMenu(null) }) : null,
    dialog !== null
      ? React.createElement('div', { className: 'iwb-modal-backdrop', onMouseDown: event => { if (event.target === event.currentTarget) setDialog(null) } },
          React.createElement('div', { className: 'iwb-modal', role: 'dialog', 'aria-modal': 'true' },
            React.createElement('h2', null, dialog.kind === 'shelve' ? t('shelf.shelveChanges') : t('commit.newChangelist')),
            React.createElement('label', { className: 'iwb-field' },
              React.createElement('span', null, dialog.kind === 'shelve' ? t('shelf.namePlaceholder') : t('commit.changelistName')),
              React.createElement('input', {
                autoFocus: true,
                value: dialog.name,
                placeholder: dialog.kind === 'shelve' ? t('shelf.namePlaceholder') : '',
                onChange: event => setDialog({ ...dialog, name: event.target.value }),
                onKeyDown: event => {
                  event.stopPropagation()
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    const name = dialog.name.trim()
                    const kind = dialog.kind
                    const paths = dialog.paths
                    setDialog(null)
                    if (kind === 'shelve') void store.shelveChanges?.({ name, paths })
                    else if (name !== '') void store.createChangelist(name, paths)
                  }
                  if (event.key === 'Escape') setDialog(null)
                },
              }),
            ),
            React.createElement('div', { className: 'iwb-modal-actions' },
              React.createElement('button', { type: 'button', className: 'iwb-textbtn', onClick: () => setDialog(null) }, t('common.cancel')),
              React.createElement('button', {
                type: 'button', className: 'iwb-textbtn iwb-primary',
                onClick: () => {
                  const name = dialog.name.trim()
                  const kind = dialog.kind
                  const paths = dialog.paths
                  setDialog(null)
                  if (kind === 'shelve') void store.shelveChanges?.({ name, paths })
                  else if (name !== '') void store.createChangelist(name, paths)
                },
              }, dialog.kind === 'shelve' ? t('shelf.shelve') : t('project.create')),
            ),
          ),
        )
      : null,
  )
}
