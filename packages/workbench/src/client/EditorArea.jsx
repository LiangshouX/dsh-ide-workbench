/**
 * Editor area: IDEA-style preview / pinned tabs over the plugin's own viewer.
 * A single click in the Project tree reuses the one preview tab; a double
 * click pins it; opening a file that already has a pinned tab focuses it.
 *
 * Newly opened files are read-only. Text files expose a per-tab edit toggle
 * (CodeMirror) with save/restore, and Markdown opens in the rendered preview
 * with an optional document outline.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CodeEditor } from './CodeEditor.jsx'
import { ImageViewer } from './ImageViewer.jsx'
import { MarkdownView } from './MarkdownView.jsx'
import { extractHeadingLines, interpolateScrollAnchors } from './markdown-outline.js'
import { PdfViewer } from './PdfViewer.jsx'
import { isPdfPath } from './pdf-view.js'
import { DiffView } from './DiffView.jsx'
import { ConflictResolver } from './ConflictResolver.jsx'
import { FindBar } from './FindBar.jsx'
import { ChevronDown, ConfirmModal, ContextMenu, ErrorBoundary, Kbd, safeRenderSlot } from './ui.jsx'
import {
  FileTypeIcon, IconArrowLeft, IconArrowRight, IconBranch, IconChrome, IconClose, IconCode, IconEdit, IconEye, IconFolder, IconGlobe, IconLock,
  IconMore, IconOutline, IconPin, IconRestore, IconSave, IconSearch, IconSplit, StripeIcon, WorkbenchMark,
} from './icons.jsx'
import { baseName, findSeed, selectedText, shortEncoding } from './util.js'
import { openInIdeMenu } from './ide-menu.js'
import { isMarkdownPath } from './store.js'
import { isSvgPath, svgPreviewSrc } from './nav-history.js'
import { shallowEqual, useStoreSlice } from './hooks.js'
import { defaultSidebarKind, openInDefaultSidebar } from './file-link.js'
import { fileAddressFor } from './file-address.js'
import { sessionCwdOf } from './workspace-scope.js'
import { SLOT_KEYS } from '../contract/index.js'

/**
 * The slice of the workbench snapshot the editor area reads.
 *
 * Everything else (the file tree, the commit list, the terminal buffer) may
 * change without re-rendering the editor. The welcome screen is the only
 * reader of the git status, so it is taken only while it is on screen.
 *
 * @param {object} state the whole workbench snapshot
 * @returns {object} the editor slice
 */
export function selectEditorSlice(state) {
  const tabs = state.tabs ?? []
  const active = tabs.find(tab => tab.id === state.activeId)
  return {
    tabs,
    activeId: state.activeId,
    status: active === undefined ? state.status : null,
    fontSize: state.settings?.editor?.fontSize ?? 13,
    shortcuts: state.settings?.shortcuts,
    root: state.root,
    projects: state.projects,
    confirm: state.confirm,
    // The blame panel is a sibling of the document, so the editor has to know
    // whether it is open. The slice is only as fresh as the store's object
    // identity: a blame update re-renders the editor area, which is what makes
    // the panel follow a new annotation without a second subscription.
    blame: state.blame,
  }
}

function Welcome({ store, slice }) {
  const t = store.t
  const branch = slice.status?.branch
  const repoProjects = (slice.projects ?? []).filter(project => project.isRepo === true && project.path !== slice.root)
  const quickCommands = [
    {
      key: 'everywhere',
      label: t('welcome.quickSearch'),
      keys: ['Shift', 'Shift'],
      onClick: () => store.openSearchEverywhere?.('all'),
    },
    {
      key: 'recent',
      label: t('welcome.quickRecent'),
      keys: ['Ctrl', 'E'],
      onClick: () => store.openRecentFiles?.(),
    },
    {
      key: 'find',
      label: t('welcome.quickFind'),
      keys: (slice.shortcuts?.findInFiles ?? 'Ctrl+Shift+R').split('+'),
      onClick: () => store.openSearchPopup?.(''),
    },
    {
      key: 'scratch',
      label: t('welcome.quickScratch'),
      keys: ['Ctrl', 'Alt', 'Shift', 'Ins'],
      onClick: () => store.openScratchPicker?.(),
    },
  ]
  const actions = [
    { key: 'project', icon: 'project', title: t('welcome.project'), shortcut: slice.shortcuts?.project ?? 'Alt+1', onClick: () => store.showTool('project') },
    { key: 'commit', icon: 'commit', title: t('welcome.commit'), shortcut: slice.shortcuts?.commit ?? 'Alt+0', onClick: () => store.showTool('commit') },
    { key: 'git', icon: 'git', title: t('welcome.git'), shortcut: slice.shortcuts?.git ?? 'Alt+9', onClick: () => store.showTool('git') },
    { key: 'terminal', icon: 'terminal', title: t('welcome.terminal'), shortcut: slice.shortcuts?.terminal ?? 'Alt+F12', onClick: () => store.showTool('terminal') },
  ]

  return React.createElement('div', { className: 'iwb-welcome' },
    React.createElement('div', { className: 'iwb-welcome-card' },
      React.createElement('div', { className: 'iwb-welcome-hero' },
        React.createElement('div', { className: 'iwb-welcome-mark' },
          React.createElement(WorkbenchMark, { size: 24 })),
        React.createElement('h1', { className: 'iwb-welcome-title' }, t('welcome.title')),
        React.createElement('p', { className: 'iwb-welcome-sub' }, t('welcome.subtitle')),
        slice.root && slice.status?.isRepo !== true && repoProjects.length > 0
          ? React.createElement('div', { className: 'iwb-welcome-repo-action' },
              React.createElement('button', {
                type: 'button',
                className: 'iwb-welcome-chip',
                onClick: () => store.openProjectPicker(),
              },
                React.createElement(IconBranch, { width: 12, height: 12 }),
                React.createElement('span', null, t('project.chooseRepo')),
              ))
          : null,
      ),

      React.createElement('div', { className: 'iwb-welcome-shortcuts' },
        quickCommands.map(cmd => React.createElement('button', {
          key: cmd.key,
          type: 'button',
          className: 'iwb-welcome-shortcut-row',
          onClick: cmd.onClick,
        },
          React.createElement('span', { className: 'iwb-welcome-shortcut-label' }, cmd.label),
          React.createElement('span', { className: 'iwb-welcome-shortcut-keys' },
            cmd.keys.map((k, idx) => React.createElement(Kbd, { key: `${cmd.key}:${idx}` }, k))),
        )),
      ),

      React.createElement('div', { className: 'iwb-welcome-dock-bar' },
        actions.map(action => React.createElement('button', {
          key: action.key, type: 'button', className: 'iwb-welcome-dock-btn', onClick: action.onClick,
        },
          React.createElement(StripeIcon, { tool: action.icon, size: 13 }),
          React.createElement('span', null, action.title),
          React.createElement('span', { className: 'iwb-welcome-dock-key' }, action.shortcut),
        )),
      ),
    ),
  )
}

function FilePreview({ store, slice, tab, onEditorReady, onFindRequest, onFindInFiles, previewFind, previewSeed, onPreviewFindRequest, onClosePreviewFind, contract, renderSlot }) {
  const t = store.t
  const scrollTimer = useRef(null)
  const [splitCodeHandle, setSplitCodeHandle] = useState(null)
  const [splitPreviewEl, setSplitPreviewEl] = useState(null)
  const syncLockRef = useRef({ source: null, until: 0 })
  useEffect(() => () => { if (scrollTimer.current !== null) clearTimeout(scrollTimer.current) }, [])

  const rawPayload = tab?.payload
  const liveDocText = rawPayload?.kind === 'text'
    ? (tab.dirty === true ? (tab.draft ?? rawPayload.content ?? '') : (rawPayload.content ?? ''))
    : ''
  const isMdSplit = tab !== undefined
    && tab !== null
    && isMarkdownPath(tab.path)
    && (tab.view ?? 'preview') === 'split'
    && rawPayload?.kind === 'text'
    && rawPayload?.truncated !== true
  const splitHeadingLines = useMemo(
    () => (isMdSplit ? extractHeadingLines(liveDocText) : []),
    [isMdSplit, liveDocText],
  )

  useEffect(() => {
    if (!isMdSplit || !splitCodeHandle?.dom || !splitPreviewEl) return undefined
    const codeDom = splitCodeHandle.dom
    const cmView = splitCodeHandle.view
    const previewDom = splitPreviewEl
    let rafCode = 0
    let rafPreview = 0

    const collectAnchorPairs = (codeMax, previewMax) => {
      if (!cmView || splitHeadingLines.length === 0) return []
      const headingEls = previewDom.querySelectorAll('h1, h2, h3, h4, h5, h6')
      if (!headingEls || headingEls.length === 0) return []
      const previewTopBase = previewDom.getBoundingClientRect().top - previewDom.scrollTop
      const docLines = cmView.state.doc.lines
      const pairs = []
      const count = Math.min(splitHeadingLines.length, headingEls.length)
      for (let i = 0; i < count; i += 1) {
        const ln = Math.max(1, Math.min(docLines, splitHeadingLines[i].line))
        let srcY = 0
        try {
          const linePos = cmView.state.doc.line(ln).from
          srcY = cmView.lineBlockAt(linePos).top
        } catch {
          srcY = ((ln - 1) / Math.max(1, docLines - 1)) * codeMax
        }
        const dstY = Math.max(0, headingEls[i].getBoundingClientRect().top - previewTopBase - 12)
        pairs.push([srcY, dstY])
      }
      return pairs
    }

    const syncFromCode = () => {
      rafCode = 0
      const codeMax = Math.max(0, codeDom.scrollHeight - codeDom.clientHeight)
      const previewMax = Math.max(0, previewDom.scrollHeight - previewDom.clientHeight)
      if (codeMax <= 0 || previewMax <= 0) return
      const pairs = collectAnchorPairs(codeMax, previewMax)
      const nextTop = interpolateScrollAnchors(codeDom.scrollTop, codeMax, previewMax, pairs)
      if (Math.abs(previewDom.scrollTop - nextTop) > 1) {
        syncLockRef.current = { source: 'code', until: Date.now() + 110 }
        previewDom.scrollTop = nextTop
      }
    }

    const syncFromPreview = () => {
      rafPreview = 0
      const codeMax = Math.max(0, codeDom.scrollHeight - codeDom.clientHeight)
      const previewMax = Math.max(0, previewDom.scrollHeight - previewDom.clientHeight)
      if (codeMax <= 0 || previewMax <= 0) return
      const pairs = collectAnchorPairs(codeMax, previewMax).map(([s, d]) => [d, s])
      const nextTop = interpolateScrollAnchors(previewDom.scrollTop, previewMax, codeMax, pairs)
      if (Math.abs(codeDom.scrollTop - nextTop) > 1) {
        syncLockRef.current = { source: 'preview', until: Date.now() + 110 }
        codeDom.scrollTop = nextTop
      }
    }

    const onCodeScroll = () => {
      const lock = syncLockRef.current
      if (lock.source === 'preview' && Date.now() < lock.until) return
      if (rafCode === 0) rafCode = requestAnimationFrame(syncFromCode)
    }

    const onPreviewScroll = () => {
      const lock = syncLockRef.current
      if (lock.source === 'code' && Date.now() < lock.until) return
      if (rafPreview === 0) rafPreview = requestAnimationFrame(syncFromPreview)
    }

    codeDom.addEventListener('scroll', onCodeScroll, { passive: true })
    previewDom.addEventListener('scroll', onPreviewScroll, { passive: true })
    return () => {
      codeDom.removeEventListener('scroll', onCodeScroll)
      previewDom.removeEventListener('scroll', onPreviewScroll)
      if (rafCode !== 0) cancelAnimationFrame(rafCode)
      if (rafPreview !== 0) cancelAnimationFrame(rafPreview)
    }
  }, [isMdSplit, splitCodeHandle, splitPreviewEl, splitHeadingLines])

  const handleSplitCodeDom = useCallback((dom, view) => {
    setSplitCodeHandle(dom ? { dom, view } : null)
  }, [])
  // The line a gutter right-click asked about: the file of THIS tab is
  // annotated, never whatever the store happens to consider active by the
  // time the answer arrives (the user may have switched tabs meanwhile).
  const annotateBlame = (line) => { void store.annotateBlame({ path: tab.path, rel: tab.rel, line }) }
  // The annotation of THIS document. The editor only paints the column when
  // the slice belongs to its own path, so an answer that arrives after a tab
  // switch cannot annotate the wrong file.
  const blame = slice.blame?.open === true && slice.blame.path === tab.path ? slice.blame : null
  const blameProps = {
    blame,
    onBlameCommit: hash => store.openBlameCommit(hash),
    onBlameClose: () => store.closeBlame(),
    closeAnnotateLabel: t('blame.closeAnnotate'),
  }
  const onScrollTop = (top) => {
    if (scrollTimer.current !== null) clearTimeout(scrollTimer.current)
    scrollTimer.current = setTimeout(() => {
      scrollTimer.current = null
      store.updateActiveTab({ scrollTop: top })
    }, 400)
  }
  if (tab.loading === true && tab.payload === undefined) {
    return React.createElement('div', { className: 'iwb-editor-empty' }, t('common.loading'))
  }
  if (tab.error !== null && tab.error !== undefined) {
    return React.createElement('div', { className: 'iwb-editor-empty' }, React.createElement('div', { className: 'iwb-error-box' }, tab.error))
  }
  const payload = tab.payload
  if (payload === undefined || payload === null) return null
  if (payload.kind === 'image') {
    // The picture has its own surface: the wheel zooms it around the centre
    // of the view, the left button drags it, a double click resets it. The
    // caption keeps the file and its size and adds the current zoom.
    return React.createElement(ImageViewer, {
      key: `${tab.id}:${payload.mtimeMs ?? 0}`,
      src: payload.dataUrl,
      alt: tab.name,
      caption: `${tab.rel} · ${payload.size} B`,
      t,
    })
  }
  if (payload.kind === 'pdf') {
    return React.createElement(PdfViewer, {
      key: `${tab.id}:${payload.mtimeMs ?? 0}`,
      t,
      // The bytes come from the binary route of the host: the read answers
      // the metadata of the document only (PRD-v8 PDF-01).
      url: store.rawUrl(tab.path),
      size: payload.size,
      name: tab.name,
      initialPage: store.getPdfPage?.(tab.id) ?? 1,
      onPageChange: page => store.savePdfPage?.(tab.id, page),
      onOpenExternal: () => { void store.openInDefaultBrowser(tab.path) },
    })
  }
  if (payload.kind === 'binary') {
    return React.createElement('div', { className: 'iwb-editor-empty' }, t('common.binary'))
  }
  if (payload.kind === 'too-large') {
    return React.createElement('div', { className: 'iwb-editor-empty', style: { flexDirection: 'column', gap: 12 } },
      React.createElement('span', null, t('common.tooLarge')),
      isPdfPath(tab.path)
        ? React.createElement('button', {
            type: 'button', className: 'iwb-textbtn iwb-small',
            onClick: () => { void store.openInDefaultBrowser(tab.path) },
          }, t('pdf.openExternal'))
        : null,
    )
  }
  if (payload.kind !== 'text') {
    return React.createElement('div', { className: 'iwb-editor-empty' }, t('common.binary'))
  }
  const saved = payload.content ?? ''
  const text = tab.dirty === true ? (tab.draft ?? saved) : saved
  const highlightEnabled = store.state?.settings?.editor?.highlight !== false
  const editSessionKey = `${tab.id}:edit`
  const readonlySessionKey = `${tab.id}:readonly`
  const svgFile = payload.svg === true || isSvgPath(tab.path)
  const markdownFile = isMarkdownPath(tab.path)
  const effectiveView = tab.view ?? ((markdownFile || svgFile) ? 'preview' : 'code')

  const renderPreviewSurface = () => {
    if (svgFile) {
      return React.createElement(ImageViewer, {
        key: `${tab.id}:svg:${payload.mtimeMs ?? 0}`,
        src: svgPreviewSrc(payload, text, tab.dirty === true),
        alt: tab.name,
        caption: `${tab.rel} · ${payload.size} B`,
        t,
      })
    }
    return React.createElement(MarkdownView, {
      key: tab.id,
      text,
      t,
      findOpen: previewFind,
      seed: previewSeed,
      onFindRequest: onPreviewFindRequest,
      onCloseFind: onClosePreviewFind,
      onScrollContainer: setSplitPreviewEl,
      outlineOpen: tab.outlineOpen === true,
      onToggleOutline: () => store.updateActiveTab({ outlineOpen: tab.outlineOpen !== true }),
      labels: {
        outline: t('editor.outline'),
        empty: t('editor.outlineEmpty'),
        close: t('common.close'),
        copy: t('common.copy'),
        copied: t('common.copied'),
        code: t('editor.codeBlock'),
        wrap: t('editor.wrap'),
        unwrap: t('editor.unwrap'),
      },
    })
  }

  const renderCodeSurface = (editable) => React.createElement(CodeEditor, {
    key: editable ? `${tab.id}:${tab.resetToken ?? 0}` : `${tab.id}:readonly:${tab.resetToken ?? 0}`,
    sessionKey: editable ? editSessionKey : readonlySessionKey,
    getSession: key => store.getEditorSession?.(key, { resetToken: tab.resetToken ?? 0, readOnly: !editable, path: tab.path }) ?? null,
    saveSession: (key, snapshot) => {
      store.saveEditorSession?.(key, { ...snapshot, resetToken: tab.resetToken ?? 0, readOnly: !editable, path: tab.path })
      if (Number.isFinite(snapshot?.scrollTop)) onScrollTop(snapshot.scrollTop)
    },
    highlightEnabled,
    value: editable ? (tab.draft ?? saved) : text,
    baseText: tab.headContent ?? null,
    path: tab.path,
    fontSize: slice.fontSize,
    keymapPreset: store.keymapPreset?.() ?? 'jetbrains',
    resetToken: tab.resetToken ?? 0,
    revealLine: tab.revealLine,
    revealColumn: tab.revealColumn ?? null,
    revealTick: tab.revealTick ?? 0,
    readOnly: !editable,
    onFindRequest,
    onReplaceRequest: () => onFindRequest?.({ replace: true }),
    onFindInFiles,
    onReady: onEditorReady,
    onScrollDom: handleSplitCodeDom,
    onChange: editable ? ((value, cursor) => store.updateDraft(tab.id, value, cursor)) : undefined,
    onSave: editable ? (() => { void store.saveTab(tab.id) }) : undefined,
    onCursor: position => store.setCursor(position),
    onSendToChat: selection => store.sendSelectionToChat({ path: tab.path, rel: tab.rel, ...selection }),
    onCompareClipboard: opts => { void store.compareWithClipboard?.(opts) },
    onOpenStructure: () => store.openFileStructure?.(),
    onOpenLocalHistory: () => { void store.openLocalHistory?.(tab.path) },
    onAnnotateBlame: annotateBlame,
    annotateLabel: t('blame.annotate'),
    ...blameProps,
    chatLabels: { send: t('chat.sendToChat'), copy: t('common.copy') },
    jbLabels: {
      compareClipboard: t('jb.compareWithClipboard'),
      structure: t('jb.structureTitle'),
      localHistory: t('history.show'),
      goToLine: t('jb.goToLine'),
      goToLinePlaceholder: t('jb.goToLinePlaceholder'),
      vcsRollback: t('jb.vcsRollback'),
      vcsCopyOld: t('jb.vcsCopyOld'),
      vcsAdded: t('jb.vcsAdded'),
      vcsModified: t('jb.vcsModified'),
      vcsDeleted: t('jb.vcsDeleted'),
    },
    contract,
    renderSlot,
  })

  if ((markdownFile || svgFile) && effectiveView === 'split' && payload.truncated !== true) {
    return React.createElement('div', { className: 'iwb-doc-split' },
      React.createElement('div', { className: 'iwb-doc-split-pane' }, renderCodeSurface(tab.editing === true)),
      React.createElement('div', { className: 'iwb-doc-split-pane' }, renderPreviewSurface()),
    )
  }
  if (tab.editing === true && payload.truncated !== true) {
    return renderCodeSurface(true)
  }
  if ((markdownFile || svgFile) && effectiveView === 'preview') {
    return renderPreviewSurface()
  }
  return renderCodeSurface(false)
}

function selectNavSlice(state) {
  const nav = state.nav ?? { canBack: false, canForward: false, splitTabId: null }
  return {
    canBack: nav.canBack === true,
    canForward: nav.canForward === true,
    splitTabId: nav.splitTabId ?? null,
  }
}

function EditorNavButtons({ store, activeTabId }) {
  const t = store.t
  const nav = useStoreSlice(store, selectNavSlice, shallowEqual)
  return React.createElement('div', { className: 'iwb-nav-cluster' },
    React.createElement('button', {
      type: 'button',
      className: 'iwb-iconbtn',
      disabled: !nav.canBack,
      title: `${t('editor.navBack')} · Alt+Left`,
      onClick: () => store.navigateBack?.(),
    }, React.createElement(IconArrowLeft, { width: 13, height: 13 })),
    React.createElement('button', {
      type: 'button',
      className: 'iwb-iconbtn',
      disabled: !nav.canForward,
      title: `${t('editor.navForward')} · Alt+Right`,
      onClick: () => store.navigateForward?.(),
    }, React.createElement(IconArrowRight, { width: 13, height: 13 })),
    activeTabId !== null && activeTabId !== undefined
      ? React.createElement('button', {
          type: 'button',
          className: `iwb-iconbtn ${nav.splitTabId !== null ? 'iwb-on' : ''}`,
          title: t('editor.splitRight'),
          onClick: () => store.splitEditorRight?.(activeTabId),
        }, React.createElement(IconSplit, { width: 13, height: 13 }))
      : null,
  )
}

function SplitEditorContainer({ store, slice, primaryContent, activeTab, contract, renderSlot }) {
  const t = store.t
  const nav = useStoreSlice(store, selectNavSlice, shallowEqual)
  const secondary = nav.splitTabId !== null
    ? slice.tabs.find(tab => tab.id === nav.splitTabId)
    : undefined
  if (secondary === undefined) {
    return primaryContent
  }
  const secondaryBody = secondary.kind === 'file'
    ? React.createElement(FilePreview, {
        store,
        slice,
        tab: secondary,
        previewFind: false,
        previewSeed: null,
        onPreviewFindRequest: () => {},
        onClosePreviewFind: () => {},
        onEditorReady: () => {},
        onFindRequest: () => {},
        onFindInFiles: () => store.openSearchPopup(selectedText()),
        contract,
        renderSlot,
      })
    : (secondary.kind === 'conflict'
        ? React.createElement(ConflictResolver, { store, tab: secondary })
        : React.createElement(DiffView, { store, tab: secondary }))
  return React.createElement('div', { className: 'iwb-editor-split' },
    React.createElement('div', { className: 'iwb-editor-split-col' }, primaryContent),
    React.createElement('div', { className: 'iwb-editor-split-col iwb-editor-split-right' },
      React.createElement('div', { className: 'iwb-split-head' },
        React.createElement(FileTypeIcon, { path: secondary.name, size: 13 }),
        React.createElement('span', { className: 'iwb-split-title', title: secondary.path }, secondary.rel ?? secondary.name),
        activeTab?.id === secondary.id
          ? React.createElement('span', { className: 'iwb-split-mirror' }, t('editor.splitMirror'))
          : null,
        React.createElement('div', { className: 'iwb-spacer' }),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-iconbtn',
          title: t('editor.closeSplit'),
          onClick: () => store.closeSplitEditor?.(),
        }, React.createElement(IconClose, { width: 12, height: 12 })),
      ),
      React.createElement(ErrorBoundary, { resetKey: `split:${secondary.id}` }, secondaryBody),
    ),
  )
}

function TabBar({ store, slice }) {
  const t = store.t
  const [menu, setMenu] = useState(null)
  const [overflowMenu, setOverflowMenu] = useState(null)
  const [dragId, setDragId] = useState(null)
  const [dropId, setDropId] = useState(null)
  const [overflowing, setOverflowing] = useState(false)
  const trackRef = useRef(null)
  const activeIndex = slice.tabs.findIndex(tab => tab.id === slice.activeId)

  useEffect(() => {
    const el = trackRef.current
    if (el === null) return undefined
    const check = () => {
      setOverflowing(el.scrollWidth > el.clientWidth + 4)
    }
    check()
    if (typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [slice.tabs.length])

  useEffect(() => {
    if (slice.activeId === null || trackRef.current === null) return
    const activeNode = trackRef.current.querySelector('.iwb-tab.iwb-active')
    activeNode?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [slice.activeId])

  const menuTabIndex = menu !== null ? slice.tabs.findIndex(tab => tab.id === menu.tab.id) : -1

  return React.createElement('div', { className: 'iwb-tabbar' },
    React.createElement(EditorNavButtons, { store, activeTabId: slice.activeId }),
    React.createElement('div', {
      ref: trackRef,
      className: 'iwb-tabbar-track',
      onWheel: (event) => {
        if (trackRef.current !== null && event.deltaY !== 0 && event.deltaX === 0) {
          trackRef.current.scrollLeft += event.deltaY
        }
      },
    },
      slice.tabs.map(tab => React.createElement('div', {
        key: tab.id,
        draggable: true,
        className: `iwb-tab ${tab.id === slice.activeId ? 'iwb-active' : ''} ${tab.preview ? 'iwb-preview' : ''} ${tab.dirty ? 'iwb-dirty' : ''} ${dropId === tab.id && dragId !== tab.id ? 'iwb-tab-drop-target' : ''}`,
        title: tab.path,
        onClick: () => store.activateTab(tab.id),
        onDoubleClick: () => { if (tab.kind === 'file' && tab.preview) void store.pinTab(tab.id, { silent: true }) },
        onAuxClick: event => { if (event.button === 1) { event.preventDefault(); store.closeTab(tab.id) } },
        onContextMenu: event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, tab }) },
        onDragStart: (event) => {
          setDragId(tab.id)
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', tab.id)
          }
        },
        onDragOver: (event) => {
          if (dragId === null || dragId === tab.id) return
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          if (dropId !== tab.id) setDropId(tab.id)
        },
        onDrop: (event) => {
          if (dragId === null || dragId === tab.id) return
          event.preventDefault()
          store.reorderTabs?.(dragId, tab.id)
          setDragId(null)
          setDropId(null)
        },
        onDragEnd: () => { setDragId(null); setDropId(null) },
      },
        tab.kind === 'commit'
          ? React.createElement(IconMore, { width: 12, height: 12 })
          : React.createElement(FileTypeIcon, { path: tab.name, size: 14 }),
        React.createElement('span', { className: 'iwb-tab-name' }, tab.kind === 'commit' ? tab.hash.slice(0, 8) : tab.name),
        tab.dirty === true
          ? React.createElement('span', { className: 'iwb-tab-dirty', title: t('editor.dirty') })
          : (tab.preview ? React.createElement('span', { className: 'iwb-tab-dot', title: t('common.preview') }) : null),
        React.createElement('button', {
          type: 'button',
          className: 'iwb-tab-close',
          title: t('common.closeTab'),
          onClick: event => { event.stopPropagation(); store.closeTab(tab.id) },
        }, React.createElement(IconClose, { width: 11, height: 11 })),
      )),
    ),
    React.createElement('div', { className: 'iwb-tabbar-actions' },
      activeIndex >= 0 && slice.tabs[activeIndex]?.kind === 'file' && slice.tabs[activeIndex]?.preview
        ? React.createElement('button', {
            type: 'button', className: 'iwb-iconbtn', title: t('common.pinTab'),
            onClick: () => store.pinTab(slice.tabs[activeIndex].id),
          }, React.createElement(IconPin, { width: 14, height: 14 }))
        : null,
      slice.tabs.length > 1
        ? React.createElement('button', {
            type: 'button',
            className: `iwb-tab-overflow-btn ${overflowing ? 'iwb-has-overflow' : ''}`,
            title: t('editor.openTabsMenu'),
            onClick: (event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              setOverflowMenu({ x: rect.right - 220, y: rect.bottom + 4 })
            },
          },
            React.createElement('span', { className: 'iwb-tab-overflow-count' }, String(slice.tabs.length)),
            React.createElement(ChevronDown, { size: 10 }),
          )
        : null,
    ),
    overflowMenu !== null
      ? React.createElement(ContextMenu, {
          x: overflowMenu.x,
          y: overflowMenu.y,
          onClose: () => setOverflowMenu(null),
          items: [
            { label: `${t('editor.openTabsMenu')} (${slice.tabs.length})` },
            ...slice.tabs.map(tab => ({
              key: tab.id,
              text: tab.kind === 'commit' ? tab.hash.slice(0, 8) : (tab.rel || tab.name),
              checked: tab.id === slice.activeId,
              icon: tab.kind === 'commit'
                ? React.createElement(IconMore, { width: 12, height: 12 })
                : React.createElement(FileTypeIcon, { path: tab.name, size: 13 }),
              shortcut: tab.dirty === true ? t('editor.dirty') : '',
              action: () => store.activateTab(tab.id),
            })),
            null,
            { key: 'close-saved', text: t('common.closeSaved'), action: () => store.closeSavedTabs?.() },
            { key: 'close-all', text: t('common.closeAll'), danger: true, action: () => store.closeAllTabs?.() },
          ],
        })
      : null,
    menu !== null
      ? React.createElement(ContextMenu, {
          x: menu.x, y: menu.y, onClose: () => setMenu(null),
          items: [
            {
              key: 'save', text: t('editor.save'), disabled: menu.tab.dirty !== true,
              action: () => { void store.saveTab(menu.tab.id) },
            },
            {
              key: 'revert', text: t('editor.restore'), disabled: menu.tab.dirty !== true,
              action: () => store.discardDraft(menu.tab.id),
            },
            {
              key: 'copy-rel', text: t('project.copyRelative'),
              disabled: typeof menu.tab.rel !== 'string' || menu.tab.rel === '',
              action: () => {
                if (typeof menu.tab.rel === 'string' && menu.tab.rel !== '') {
                  void navigator.clipboard?.writeText(menu.tab.rel).then(
                    () => store.toast('success', t('common.copied'), menu.tab.rel),
                    () => {},
                  )
                }
              },
            },
            {
              key: 'sidebar', text: t('project.openInSidebar'), disabled: menu.tab.kind !== 'file',
              action: () => { void store.openInSidebar(menu.tab.path) },
            },
            openInIdeMenu(store, menu.tab.path, menu.tab.kind !== 'file'),
            null,
            {
              key: 'pin', text: t('common.pinTab'), disabled: menu.tab.kind !== 'file' || menu.tab.preview !== true,
              action: () => store.pinTab(menu.tab.id),
            },
            {
              key: 'split', text: t('editor.splitRight'),
              action: () => store.splitEditorRight?.(menu.tab.id),
            },
            null,
            { key: 'close', text: t('common.close'), shortcut: (store.keymapPreset?.() ?? 'jetbrains') === 'vscode' ? 'Ctrl+W' : 'Ctrl+F4', action: () => store.closeTab(menu.tab.id) },
            { key: 'others', text: t('common.closeOthers'), disabled: slice.tabs.length <= 1, action: () => store.closeOtherTabs(menu.tab.id) },
            {
              key: 'close-right', text: t('common.closeRight'),
              disabled: menuTabIndex < 0 || menuTabIndex >= slice.tabs.length - 1,
              action: () => store.closeTabsToRight?.(menu.tab.id),
            },
            { key: 'close-saved', text: t('common.closeSaved'), action: () => store.closeSavedTabs?.() },
            { key: 'close-all', text: t('common.closeAll'), danger: true, action: () => store.closeAllTabs?.() },
          ],
        })
      : null,
  )
}

/**
 * Whether the breadcrumb really overflows the width it may use.
 *
 * The full path is measured out of flow, so the answer does not depend on the
 * collapse state: the middle segments may go, the file name stays.
 * @param {{clientWidth: number}} breadcrumb the breadcrumb element
 * @param {{getBoundingClientRect: () => {width: number}}} measure the hidden full-path element
 * @returns {boolean} whether the path does not fit
 */
export function breadcrumbOverflows(breadcrumb, measure) {
  return measure.getBoundingClientRect().width > breadcrumb.clientWidth
}

/**
 * The parts of one breadcrumb.
 *
 * The first segment and the file name are always there; the middle segments
 * are marked so the stylesheet can collapse them when the path does not fit.
 * The `full` mode renders the uncollapsed path - it is only used to measure.
 * @param {Array<string>} directories the directory segments
 * @param {Array<string>} middle the collapsible middle segments
 * @param {string} fileSegment the file name
 * @param {'visible'|'full'} mode 'visible' for the breadcrumb, 'full' for the measure
 * @returns {Array<React.ReactElement>} the parts
 */
function breadcrumbParts(directories, middle, fileSegment, mode, onCrumbClick = null) {
  const full = mode === 'full'
  const interactive = !full && typeof onCrumbClick === 'function'
  const parts = []
  if (directories.length > 0) {
    const headRel = directories[0]
    parts.push(interactive
      ? React.createElement('button', {
          key: 'head',
          type: 'button',
          className: 'iwb-crumb-btn',
          onClick: event => onCrumbClick(headRel, '', event),
        }, directories[0])
      : React.createElement('span', { key: 'head' }, directories[0]))
    if (middle.length > 0) {
      parts.push(React.createElement('span', { key: 'head-sep', className: 'iwb-sep' }, '›'))
    }
  }
  middle.forEach((segment, index) => {
    const dirRel = directories.slice(0, index + 2).join('/')
    parts.push(interactive
      ? React.createElement('button', {
          key: `mid-${index}`,
          type: 'button',
          className: full ? undefined : 'iwb-crumb-mid',
          onClick: event => onCrumbClick(dirRel, '', event),
        }, segment)
      : React.createElement('span', {
          key: `mid-${index}`,
          className: full ? undefined : 'iwb-crumb-mid',
        }, segment))
    if (index < middle.length - 1) {
      parts.push(React.createElement('span', {
        key: `mid-sep-${index}`,
        className: full ? 'iwb-sep' : 'iwb-sep iwb-crumb-mid',
      }, '›'))
    }
  })
  if (!full && middle.length > 0) {
    parts.push(React.createElement('span', { key: 'more', className: 'iwb-crumb-more' }, '…'))
  }
  if (directories.length > 0) {
    parts.push(React.createElement('span', { key: 'file-sep', className: 'iwb-sep' }, '›'))
  }
  const parentDirRel = directories.join('/')
  parts.push(interactive
    ? React.createElement('button', {
        key: 'file',
        type: 'button',
        className: 'iwb-crumb-btn iwb-crumb-file',
        onClick: event => onCrumbClick(parentDirRel, fileSegment, event),
      }, React.createElement('b', null, fileSegment))
    : React.createElement('b', { key: 'file' }, fileSegment))
  return parts
}

function EditorToolbar({ store, tab }) {
  const t = store.t
  const [diffMenu, setDiffMenu] = useState(null)
  const [crumbMenu, setCrumbMenu] = useState(null)
  const [overflow, setOverflow] = useState(false)
  const [compact, setCompact] = useState(false)
  const breadcrumbRef = useRef(null)
  const toolbarRef = useRef(null)
  const actionsRef = useRef(null)

  // The path collapses only when it really does not fit: the toolbar is
  // marked and the stylesheet folds the middle segments away.
  useEffect(() => {
    const element = breadcrumbRef.current
    if (element === null) return undefined
    const measure = element.querySelector('.iwb-breadcrumb-measure')
    if (measure === null) return undefined
    const update = () => setOverflow(breadcrumbOverflows(element, measure))
    update()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [tab.id, tab.rel])

  // How much room a squeezed toolbar still owes to the path before it drops
  // the labels of its controls. It is the only fixed number here: the width of
  // the controls themselves is measured (see below), so a longer translation
  // or a bigger font moves the switch on its own. 140px is about one long file
  // name plus the collapsed marker - below that the path is a single truncated
  // word, and the labels are spending room the path needs more.
  const TOOLBAR_BREADCRUMB_MIN = 140

  // The compact spelling (icons only, one-letter encoding) is decided by a
  // MEASURED marker, not by a fixed width of the pane: the controls are laid
  // out at their natural width for a synchronous read, and the labels go only
  // when they no longer leave room for a readable path. The forcing happens in
  // a layout effect, so the browser never paints the intermediate state.
  useLayoutEffect(() => {
    const element = toolbarRef.current
    const actions = actionsRef.current
    if (element === null || actions === null) return undefined
    const measure = () => {
      const previous = element.getAttribute('data-compact')
      element.setAttribute('data-compact', 'false')
      const needed = actions.getBoundingClientRect().width + TOOLBAR_BREADCRUMB_MIN
      if (previous === null) element.removeAttribute('data-compact')
      else element.setAttribute('data-compact', previous)
      setCompact(element.clientWidth < needed)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.rel, tab.view, tab.editing, tab.dirty, t])

  if (tab.kind === 'diff') {
    const variant = tab.compare !== undefined
      ? `${tab.compare.a.slice(0, 7)} \u2194 ${tab.compare.b.slice(0, 7)}`
      : tab.against === 'head'
        ? t('commit.lastRevision')
        : tab.against === 'latest'
          ? t('commit.latest')
          : tab.staged === true
            ? t('commit.staged')
            : tab.untracked === true
              ? t('commit.untracked')
              : t('commit.workingTree')
    const readOnly = tab.readOnly === true
    const anchor = (event) => {
      const rect = event.currentTarget.getBoundingClientRect()
      setDiffMenu({ x: rect.left - 120, y: rect.bottom + 4 })
    }
    return React.createElement(React.Fragment, null,
      React.createElement('div', { className: 'iwb-editor-toolbar' },
        React.createElement('div', { className: 'iwb-breadcrumb' },
          React.createElement('span', null, t('commit.title')),
          React.createElement('span', { className: 'iwb-sep' }, '›'),
          React.createElement('b', null, variant),
          React.createElement('span', { className: 'iwb-sep' }, '›'),
          React.createElement('b', null, baseName(tab.rel)),
        ),
        React.createElement('div', { className: 'iwb-spacer' }),
        readOnly
          ? null
          : React.createElement(React.Fragment, null,
              React.createElement('button', {
                type: 'button', className: 'iwb-textbtn iwb-small',
                onClick: anchor,
              }, t('commit.showDiffWith'), ' ', React.createElement(ChevronDown, { size: 10 })),
              React.createElement('button', {
                type: 'button', className: 'iwb-textbtn iwb-small', title: t('commit.jumpToSource'),
                onClick: () => store.jumpToSource(tab.rel),
              }, t('commit.jumpToSource')),
              React.createElement('button', {
                type: 'button', className: 'iwb-textbtn iwb-small iwb-danger',
                onClick: () => store.revertChange({ path: tab.rel, untracked: tab.untracked === true }),
              }, t('commit.revert')),
            ),
      ),
      diffMenu !== null && !readOnly
        ? React.createElement(ContextMenu, {
            x: diffMenu.x, y: diffMenu.y,
            items: [
              { key: 'worktree', text: t('commit.workingTree'), checked: tab.against === null && tab.staged !== true && tab.untracked !== true, action: () => store.openDiff({ path: tab.rel }) },
              { key: 'head', text: t('commit.lastRevision'), checked: tab.against === 'head', action: () => store.openDiff({ path: tab.rel, against: 'head' }) },
              { key: 'latest', text: t('commit.latest'), checked: tab.against === 'latest', action: () => store.openDiff({ path: tab.rel, against: 'latest' }) },
            ],
            onClose: () => setDiffMenu(null),
          })
        : null,
    )
  }
  if (tab.kind === 'commit' || tab.kind === 'conflict') {
    if (tab.kind === 'conflict') return null
    return React.createElement('div', { className: 'iwb-editor-toolbar' },
      React.createElement('div', { className: 'iwb-breadcrumb' },
        React.createElement('b', null, t('git.details')),
        React.createElement('span', { className: 'iwb-sep' }, '›'),
        React.createElement('b', { style: { fontFamily: 'var(--iwb-mono)' } }, tab.hash.slice(0, 10)),
      ),
      React.createElement('div', { className: 'iwb-spacer' }),
    )
  }
  const segments = tab.rel.split(/[\\/]/)
  const fileSegment = segments[segments.length - 1]
  const directories = segments.slice(0, -1)
  // The middle segments collapse into one ellipsis when the path does not
  // fit; the file name always stays visible and the full path stays in the
  // breadcrumb title.
  const middle = directories.slice(1)
  const payload = tab.payload
  const isText = payload?.kind === 'text' && payload?.truncated !== true
  const markdown = isMarkdownPath(tab.path)
  const svg = payload?.svg === true || isSvgPath(tab.path)
  const dualView = markdown || svg
  const editing = tab.editing === true
  const view = tab.view ?? (dualView ? 'preview' : 'code')
  const dirty = tab.dirty === true
  const saving = tab.saving === true
  const dirtyBadge = dirty
    ? React.createElement('span', { className: 'iwb-toolbar-dirty', title: t('editor.dirty') }, t('editor.dirty'))
    : null
  const openBreadcrumbMenu = (dirRel, activeFileName, event) => {
    if (typeof store.listBreadcrumbSiblings !== 'function') return
    const rect = event.currentTarget.getBoundingClientRect()
    void store.listBreadcrumbSiblings(dirRel).then((entries) => {
      setCrumbMenu({
        x: rect.left,
        y: rect.bottom + 4,
        dirRel,
        activeFileName,
        entries,
      })
    })
  }
  return React.createElement('div', {
    className: 'iwb-editor-toolbar',
    'data-overflow': overflow === true ? 'true' : undefined,
    // `false` is written on purpose: the stylesheet asks for the natural
    // width, the measurement below reads it, and only then flips the marker.
    'data-compact': compact === true ? 'true' : 'false',
    ref: toolbarRef,
  },
    React.createElement('div', { className: 'iwb-breadcrumb', title: tab.path, ref: breadcrumbRef },
      ...breadcrumbParts(directories, middle, fileSegment, 'visible', openBreadcrumbMenu),
      dirtyBadge,
      // The uncollapsed path, measured but never shown.
      React.createElement('span', { className: 'iwb-breadcrumb-measure', 'aria-hidden': 'true' },
        ...breadcrumbParts(directories, middle, fileSegment, 'full'),
        dirtyBadge,
      ),
    ),
    crumbMenu !== null
      ? React.createElement(ContextMenu, {
          x: crumbMenu.x,
          y: crumbMenu.y,
          onClose: () => setCrumbMenu(null),
          items: crumbMenu.entries.length === 0
            ? [{ key: 'empty', text: t('jb.breadcrumbEmpty'), disabled: true }]
            : crumbMenu.entries.slice(0, 60).map(entry => ({
                key: entry.path,
                text: entry.name,
                checked: !entry.isDir && entry.name === crumbMenu.activeFileName,
                icon: React.createElement(FileTypeIcon, { kind: entry.isDir ? 'folder' : undefined, path: entry.isDir ? undefined : entry.name, size: 13 }),
                action: () => {
                  if (entry.isDir) {
                    const nextRel = crumbMenu.dirRel === '' ? entry.name : `${crumbMenu.dirRel}/${entry.name}`
                    void store.listBreadcrumbSiblings(nextRel).then((sub) => {
                      setCrumbMenu({ x: crumbMenu.x, y: crumbMenu.y, dirRel: nextRel, activeFileName: '', entries: sub })
                    })
                  } else {
                    store.openFile?.(entry.path, { preview: false })
                  }
                },
              })),
        })
      : null,
    React.createElement('div', { className: 'iwb-spacer' }),
    // Everything to the right of the path is one measured cluster: the
    // compact switch compares its natural width with the width of the bar.
    React.createElement('div', { className: 'iwb-toolbar-actions', ref: actionsRef },
      payload?.truncated === true ? React.createElement('span', { style: { color: 'var(--iwb-warn)' } }, t('editor.truncated')) : null,
      isText && dualView && (!editing || view === 'split')
        ? React.createElement('div', { className: 'iwb-seg' },
            React.createElement('button', {
              type: 'button', className: view === 'preview' ? 'iwb-on' : '', title: t('editor.preview'),
              onClick: () => {
                if (editing) store.setTabEditing(tab.id, false)
                store.setTabView(tab.id, 'preview')
              },
            },
              React.createElement(IconEye, { width: 12, height: 12 }),
              React.createElement('span', { className: 'iwb-toolbar-label' }, t('editor.preview')),
            ),
            React.createElement('button', {
              type: 'button', className: view === 'split' ? 'iwb-on' : '', title: t('editor.splitView'),
              onClick: () => store.setTabView(tab.id, 'split'),
            },
              React.createElement(IconSplit, { width: 12, height: 12 }),
              React.createElement('span', { className: 'iwb-toolbar-label' }, t('editor.splitView')),
            ),
            React.createElement('button', {
              type: 'button', className: view === 'code' ? 'iwb-on' : '', title: t('editor.source'),
              onClick: () => store.setTabView(tab.id, 'code'),
            },
              React.createElement(IconCode, { width: 12, height: 12 }),
              React.createElement('span', { className: 'iwb-toolbar-label' }, t('editor.source')),
            ),
          )
        : null,
      isText && markdown && !editing && view === 'preview'
        ? React.createElement('button', {
            type: 'button', className: `iwb-iconbtn iwb-outline-toggle ${tab.outlineOpen === true ? 'iwb-on' : ''}`, title: t('editor.outline'),
            onClick: () => store.updateActiveTab({ outlineOpen: tab.outlineOpen !== true }),
          }, React.createElement(IconOutline, { width: 14, height: 14 }))
        : (isText
            ? React.createElement('button', {
                type: 'button',
                className: 'iwb-iconbtn',
                title: `${t('jb.structureTitle')} · Ctrl+F12`,
                onClick: () => store.openFileStructure?.(),
              }, React.createElement(IconOutline, { width: 14, height: 14 }))
            : null),
      isText
        ? React.createElement('button', {
            type: 'button',
            className: 'iwb-textbtn iwb-small',
            title: editing ? t('editor.toReadOnly') : t('editor.toEdit'),
            onClick: () => store.setTabEditing(tab.id, !editing),
          },
            React.createElement(editing ? IconLock : IconEdit, { width: 12, height: 12 }),
            React.createElement('span', { className: 'iwb-toolbar-label' }, editing ? t('editor.readonly') : t('editor.edit')),
          )
        : null,
      editing && isText
        ? React.createElement(React.Fragment, null,
            React.createElement('button', {
              type: 'button',
              className: `iwb-textbtn iwb-small ${dirty ? 'iwb-primary' : ''}`,
              disabled: !dirty || saving,
              title: `${t('editor.save')} · Ctrl+S`,
              onClick: () => { void store.saveTab(tab.id) },
            },
              React.createElement(IconSave, { width: 12, height: 12 }),
              React.createElement('span', { className: 'iwb-toolbar-label' }, saving ? t('editor.saving') : t('editor.save')),
            ),
            React.createElement('button', {
              type: 'button', className: 'iwb-iconbtn', disabled: !dirty, title: t('editor.restore'),
              onClick: () => store.discardDraft(tab.id),
            }, React.createElement(IconRestore, { width: 14, height: 14 })),
          )
        : (isText && dirty
            ? React.createElement(React.Fragment, null,
                React.createElement('button', {
                  type: 'button', className: 'iwb-textbtn iwb-primary iwb-small', disabled: saving,
                  title: `${t('editor.save')} · Ctrl+S`,
                  onClick: () => { void store.saveTab(tab.id) },
                },
                  React.createElement(IconSave, { width: 12, height: 12 }),
                  React.createElement('span', { className: 'iwb-toolbar-label' }, saving ? t('editor.saving') : t('editor.save')),
                ),
                React.createElement('button', {
                  type: 'button', className: 'iwb-iconbtn', title: t('editor.restore'),
                  onClick: () => store.discardDraft(tab.id),
                }, React.createElement(IconRestore, { width: 14, height: 14 })),
              )
            : null),
      // The encoding is a word in a 30px bar: the compact toolbar shows its
      // first letter only (utf-8 -> u, GBK -> G) and keeps the whole value in
      // the tooltip. The two spans are switched by the stylesheet.
      // Binary payloads have no encoding: a PDF says what it is, and an image
      // or a binary file says nothing at all.
      payload?.kind === 'text'
        ? React.createElement('span', {
            className: 'iwb-encoding',
            title: payload?.encoding === undefined ? '' : `${payload.encoding} · ${payload.eol === '\r\n' ? 'CRLF' : 'LF'}`,
          },
            React.createElement('span', { className: 'iwb-encoding-full' }, payload.encoding ?? 'utf-8'),
            React.createElement('span', { className: 'iwb-encoding-short' }, shortEncoding(payload?.encoding ?? 'utf-8')),
          )
        : (payload?.kind === 'pdf'
            ? React.createElement('span', { className: 'iwb-encoding', title: t('editor.pdf') }, 'PDF')
            : null),
    ),
  )
}

/** Whether a path is an HTML document this workbench cannot render inline. */
function isHtmlPath(path) {
  return typeof path === 'string' && /\.(?:html?|xhtml)$/i.test(path)
}

/**
 * The tab kind this workbench registers with the host's tab registry.
 *
 * The registry ranks every viewer that can take an address; the workbench's
 * own kind is the one that has to be skipped when the default sidebar
 * viewer is looked up.
 */
const IDE_TAB_KIND = 'ide-workbench'

/**
 * The sidebar address of one file, in the spelling the host's registry uses.
 *
 * The store builds the same address for its own "open in sidebar" action;
 * the probe below needs it to ask the registry which viewers can take it.
 * @param {object} store the workbench store
 * @param {string} path the absolute file path
 * @returns {string | undefined} the address, or `undefined` when the host
 *   has no session to address
 */
function sidebarAddressOf(store, path) {
  const ctx = store.ctx
  if (ctx === undefined || ctx === null) return undefined
  let sessionId
  try {
    sessionId = ctx.sidebarRight?.mounted?.getSnapshot?.()
  } catch {
    return undefined
  }
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const cwd = sessionCwdOf(ctx, sessionId) || store.state.workspaceRoot
  return fileAddressFor(sessionId, cwd, path)
}

/**
 * The click handler of the "open in the default browser" button.
 *
 * Only a saved document may be handed to the browser: it reads the file
 * from disk, so an unsaved buffer would show the content of the last save
 * (or nothing at all). The refusal is a message, never a silent no-op
 * (R11).
 * @param {object} store the workbench store
 * @param {object} tab the active tab
 * @returns {() => void} the handler
 */
export function openInDefaultBrowserAction(store, tab) {
  return () => {
    if (store.isPathDirty(tab.path) === true || tab.dirty === true) {
      store.toast('error', store.t('browser.unsavedChanges'))
      return
    }
    void store.openInDefaultBrowser(tab.path)
  }
}

/**
 * The click handler of the "preview in the DSH sidebar" button.
 *
 * The host's registry knows which viewers can take an address, so the
 * button asks it instead of naming one viewer; the built-in `text` preview
 * stays the fallback for a host that publishes no ranking.
 * @param {object} store the workbench store
 * @param {object} tab the active tab
 * @returns {() => void} the handler
 */
export function openInSidebarPreviewAction(store, tab) {
  return () => {
    const address = sidebarAddressOf(store, tab.path)
    if (address !== undefined) {
      const kind = defaultSidebarKind(store.ctx, address, IDE_TAB_KIND)
      if (kind !== undefined && openInDefaultSidebar(store.ctx, address, { kind, ownKind: IDE_TAB_KIND })) return
    }
    // No ranking, or no viewer took the address: the store opens it the way
    // it always did.
    void store.openInSidebar(tab.path)
  }
}

/**
 * Floating actions for HTML files: the right side of the workbench shows the
 * source, while DSH's own sidebar can render the document and the OS default
 * browser can open it with its normal relative-asset behaviour.
 */
function HtmlPreviewActions({ store, tab }) {
  const t = store.t
  if (tab.kind !== 'file' || !isHtmlPath(tab.path)) return null
  return React.createElement('div', { className: 'iwb-html-actions' },
    React.createElement('button', {
      type: 'button', className: 'iwb-html-action', title: t('editor.htmlPreviewSidebar'),
      'aria-label': t('editor.htmlPreviewSidebar'),
      onClick: openInSidebarPreviewAction(store, tab),
    }, React.createElement(IconGlobe, { width: 15, height: 15 })),
    React.createElement('button', {
      // The glyph is the familiar mark of the action, not a promise about the
      // program: the button opens the browser the *user* registered, which is
      // not necessarily the one the mark names.
      type: 'button', className: 'iwb-html-action iwb-chrome', title: t('editor.htmlPreviewBrowser'),
      'aria-label': t('editor.htmlPreviewBrowser'),
      onClick: openInDefaultBrowserAction(store, tab),
    }, React.createElement(IconChrome, { width: 15, height: 15 })),
  )
}

/**
 * Build the external-change dialog for one tab.
 *
 * The dialog is rendered inside the document pane (`.iwb-editor`), so it
 * centers on the document window instead of the whole workbench root. Both
 * actions reuse the store's own verbs: reload reads the file again, overwrite
 * writes the editor buffer back to disk. Cancel clears the notice, so the
 * document pane does not raise the same dialog again (PRD-v4 review M6).
 * @param {object} store the workbench store
 * @param {object} tab the active tab
 * @returns {{title: string, body: string, actions: Array<object>}|null}
 */
export function buildConflictDialog(store, tab) {
  if (tab === null || tab === undefined) return null
  if (tab.conflict === null || tab.conflict === undefined) return null
  const t = store.t
  return {
    title: t('editor.conflictTitle'),
    body: tab.conflict.message ?? t('editor.conflictBody'),
    actions: [
      {
        key: 'cancel',
        label: t('common.cancel'),
        action: () => { store.dismissConflict(tab.id) },
      },
      {
        key: 'reload',
        label: t('editor.reloadFromDisk'),
        action: () => { void store.reloadTab(tab.id) },
      },
      {
        key: 'overwrite',
        label: t('editor.overwriteDisk'),
        primary: true,
        action: () => { void store.saveTab(tab.id, { force: true }) },
      },
    ],
  }
}

/**
 * Build the document-area keydown handler.
 *
 * The global Find in Files view is reachable by shortcut only: `Ctrl+Shift+R`
 * (the documented default) plus the `Ctrl+Alt+F` fallback alias. The legacy
 * `Ctrl+Shift+F` combo is dead - it must never open the global view again.
 * The bare `Ctrl+F` stays the in-file find.
 *
 * Exported so the shortcut contract can be checked without a browser.
 * @param {object} store the workbench store
 * @param {{textTab: boolean, previewTab: boolean, findOpenRef: object, previewFindRef: object, editorApi: object|null, setFindOpen: Function, setPreviewFind: Function}} options
 * @returns {(event: object) => void}
 */
export function createEditorKeyHandler(store, options) {
  const { textTab, previewTab, findOpenRef, previewFindRef, editorApi, setFindOpen, setPreviewFind, seedFind, seedPreviewFind, onOpenReplace } = options
  return (event) => {
    if (store.state.active !== true) return
    const target = event.target
    if (target instanceof HTMLElement && target.closest('.iwb-search-popup-backdrop')) return
    // The selection of the moment is what the user wants to look for, but not
    // while the caret is already in the find bar: Ctrl+F there keeps the query
    // (the field is the selection's owner now).
    const inFindBar = target instanceof Element && target.closest('.iwb-findbar') !== null
    const mod = event.ctrlKey || event.metaKey
    const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
    if (!mod && event.altKey && !event.shiftKey && event.key === 'ArrowLeft') {
      if (store.navigateBack?.() === true) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
    if (!mod && event.altKey && !event.shiftKey && event.key === 'ArrowRight') {
      if (store.navigateForward?.() === true) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
    if (mod && event.shiftKey && !event.altKey && key === 'h') {
      event.preventDefault()
      event.stopPropagation()
      store.openReplacePopup?.(selectedText())
      return
    }
    if (mod && ((event.shiftKey && !event.altKey && key === 'r') || (event.altKey && !event.shiftKey && key === 'f'))) {
      event.preventDefault()
      event.stopPropagation()
      // The popup seeds itself from the selection (IDE behaviour).
      store.openSearchPopup(selectedText())
      return
    }
    if (mod && !event.altKey && !event.shiftKey && key === 'f' && textTab) {
      event.preventDefault()
      event.stopPropagation()
      if (!inFindBar) seedFind?.()
      setFindOpen(true)
      return
    }
    // The rendered preview keeps focus on `document.body` when the user
    // clicks plain text, so the shortcut must be owned here and not only by
    // the preview element.
    if (mod && !event.altKey && !event.shiftKey && key === 'f' && previewTab) {
      event.preventDefault()
      event.stopPropagation()
      if (!inFindBar) seedPreviewFind?.()
      setPreviewFind(true)
      return
    }
    if (mod && !event.altKey && !event.shiftKey && (key === 'r' || key === 'h') && textTab) {
      event.preventDefault()
      event.stopPropagation()
      if (!inFindBar) seedFind?.()
      onOpenReplace?.()
      setFindOpen(true)
      return
    }
    if (mod && !event.altKey && !event.shiftKey && key === 'g' && textTab) {
      event.preventDefault()
      event.stopPropagation()
      if (typeof editorApi?.openGoToLine === 'function') editorApi.openGoToLine()
      else setFindOpen(true)
      return
    }
    if (event.key === 'F3' && textTab) {
      event.preventDefault()
      event.stopPropagation()
      setFindOpen(true)
      return
    }
    if (event.key === 'F3' && !mod && previewTab) {
      event.preventDefault()
      event.stopPropagation()
      setPreviewFind(true)
      return
    }
    if (event.key === 'Escape' && findOpenRef.current) {
      event.preventDefault()
      findOpenRef.current = false
      editorApi?.clear()
      setFindOpen(false)
    }
    if (event.key === 'Escape' && previewFindRef.current) {
      event.preventDefault()
      previewFindRef.current = false
      setPreviewFind(false)
    }
  }
}

/**
 * The editor area of the workbench.
 *
 * The `contract` and the `renderSlot` come from the workbench: the editor
 * area is the render point of the `editorBridge` slot (PRD-v6 §3.3), the one
 * that sits on the same level as the editor itself.
 *
 * @param {{store: object, contract?: object, renderSlot?: Function}} props
 */
export function EditorArea({ store, state: _state, contract = null, renderSlot = null }) {
  // PERF-02: the editor subscribes to the fields it reads instead of the
  // whole snapshot, so a toast or a terminal chunk does not re-render it.
  // `state` is still accepted (the Workbench cleanup drops the prop in a
  // parallel step) but the panel reads its own slice from now on.
  const slice = useStoreSlice(store, selectEditorSlice, shallowEqual)
  const active = slice.tabs.find(tab => tab.id === slice.activeId)
  const [findOpen, setFindOpen] = useState(false)
  const [replaceTick, setReplaceTick] = useState(0)
  const [previewFind, setPreviewFind] = useState(false)
  const [editorApi, setEditorApi] = useState(null)
  const bindEditorApi = useCallback((api) => {
    setEditorApi(api)
    store.registerActiveEditorApi?.(api)
  }, [store])
  /**
   * The text the find bars were asked to start from.
   *
   * A hint and not a value: `nonce` marks the request, so pressing Ctrl+F on
   * a new selection re-seeds the field even when the two selections happen to
   * be the same word. The hint is what the IDE does - the selection of the
   * moment is what you are about to look for.
   */
  const [findHint, setFindHint] = useState(null)
  const [previewHint, setPreviewHint] = useState(null)
  const hintNonce = useRef(0)
  const nextHint = (text) => {
    const seed = findSeed(text)
    if (seed === '') return null
    hintNonce.current += 1
    return { text: seed, nonce: hintNonce.current }
  }
  const seedFind = () => {
    const hint = nextHint(editorApi?.getSelection?.() || selectedText())
    if (hint !== null) setFindHint(hint)
  }
  const seedPreviewFind = () => {
    const hint = nextHint(selectedText())
    if (hint !== null) setPreviewHint(hint)
  }
  const [dismissedTab, setDismissedTab] = useState(null)
  const findOpenRef = useRef(false)
  findOpenRef.current = findOpen
  const previewFindRef = useRef(false)
  previewFindRef.current = previewFind
  const textTab = active?.kind === 'file' && active.payload?.kind === 'text' && active.payload?.truncated !== true
    && !(isMarkdownPath(active.path) && (active.view ?? 'preview') === 'preview' && active.editing !== true)
  // A rendered Markdown document is not a CodeMirror buffer, so it needs the
  // DOM find bar rather than the CodeMirror FindBar.
  const previewTab = active?.kind === 'file' && active.payload?.kind === 'text' && active.payload?.truncated !== true
    && isMarkdownPath(active.path) && (active.view ?? 'preview') === 'preview' && active.editing !== true

  useEffect(() => {
    setFindOpen(false)
    setPreviewFind(false)
    // The editor API is owned by the editor itself: it hands a new one to
    // `onEditorReady` when it mounts and `null` when it is destroyed (see
    // CodeEditor). This effect must NOT clear it: React runs the effects of
    // the children before the effects of this component, so a reset here would
    // wipe the API of the editor that has just mounted - and the find bar,
    // which only renders with an API, would silently refuse to open until the
    // tab was switched again.
  }, [active?.id])

  useEffect(() => {
    const onKeyDown = createEditorKeyHandler(store, {
      textTab,
      previewTab,
      findOpenRef,
      previewFindRef,
      editorApi,
      setFindOpen,
      setPreviewFind,
      seedFind,
      seedPreviewFind,
      onOpenReplace: () => setReplaceTick(n => n + 1),
    })
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [store, textTab, previewTab, editorApi])

  useEffect(() => {
    const onKeyDown = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const target = event.target
      if (!(target instanceof Element) || target.closest('.iwb-root') === null) return
      if (target.closest('.iwb-commit, .iwb-term, .iwb-term-host, .iwb-diff, .iwb-search-popup-backdrop') !== null) return
      const preset = typeof store.keymapPreset === 'function' ? store.keymapPreset() : 'jetbrains'
      if (event.key === 'F4' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        const activeTab = store.state.tabs.find(item => item.id === store.state.activeId)
        if (activeTab !== undefined) store.closeTab(activeTab.id)
        return
      }
      if (event.key.toLowerCase() === 'w' && !event.shiftKey) {
        const inCodeMirror = target.closest('.cm-editor') !== null
        if (preset === 'vscode' || !inCodeMirror) {
          event.preventDefault()
          event.stopPropagation()
          const activeTab = store.state.tabs.find(item => item.id === store.state.activeId)
          if (activeTab !== undefined) store.closeTab(activeTab.id)
        }
        return
      }
      if (event.key.toLowerCase() !== 's') return
      const tab = store.state.tabs.find(item => item.id === store.state.activeId)
      if (tab === undefined || tab.kind !== 'file' || tab.dirty !== true) return
      event.preventDefault()
      event.stopPropagation()
      void store.saveTab(tab.id)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [store])

  // The external-change notice is a dialog inside the document pane, not a
  // chip in the toolbar: it centers on the document window and stays legible
  // on a narrow pane.
  // The poll re-detects the same divergence every couple of seconds, so the
  // dialog is keyed by the tab, not by the detection timestamp: a dismissed
  // notice stays away until the buffer is refreshed.
  const conflictTab = useMemo(() => {
    if (active?.conflict === null || active?.conflict === undefined) return null
    return { id: active.id, conflict: { message: active.conflict.message ?? null } }
  }, [active?.id, active?.conflict?.message])
  const conflictDialog = useMemo(() => {
    if (conflictTab === null || dismissedTab === conflictTab.id) return null
    // A root-level dialog (the save-conflict prompt) already owns the screen.
    if (slice.confirm !== null && slice.confirm !== undefined) return null
    return buildConflictDialog(store, conflictTab)
  }, [conflictTab, dismissedTab, slice.confirm, store])
  const closeConflict = useCallback(() => setDismissedTab(conflictTab?.id ?? null), [conflictTab?.id])
  // The poll re-detects the same divergence every couple of seconds, so a
  // dismissed notice has to stay dismissed until the buffer is reloaded or
  // overwritten - only then is the divergence really gone. The buffer stamp
  // changes exactly then (the store refreshes the payload).
  const bufferStamp = active?.payload?.mtimeMs ?? null
  useEffect(() => {
    setDismissedTab(null)
  }, [bufferStamp])

  // The Find-in-Files view and the diff view subscribe to their own slices;
  // the editor only hands them the store.

  if (active === undefined) {
    return React.createElement('div', { className: 'iwb-editor' },
      React.createElement(TabBar, { store, slice }),
      React.createElement(Welcome, { store, slice }),
    )
  }
  const content = active.kind === 'file'
    ? React.createElement(FilePreview, {
        store, slice, tab: active,
        previewFind,
        previewSeed: previewHint,
        onPreviewFindRequest: () => { seedPreviewFind(); setPreviewFind(true) },
        onClosePreviewFind: () => setPreviewFind(false),
        onEditorReady: bindEditorApi,
        onFindRequest: (opts) => {
          seedFind()
          if (opts?.replace === true) setReplaceTick(n => n + 1)
          setFindOpen(true)
        },
        onFindInFiles: () => store.openSearchPopup(selectedText()),
        contract,
        renderSlot,
      })
    : (active.loading === true
        ? React.createElement('div', { className: 'iwb-editor-empty' }, store.t('common.loading'))
        : (active.error !== null && active.error !== undefined
            ? React.createElement('div', { className: 'iwb-editor-empty' }, React.createElement('div', { className: 'iwb-error-box' }, active.error))
            : (active.kind === 'conflict'
                ? React.createElement(ConflictResolver, { store, tab: active })
                : React.createElement(DiffView, { store, tab: active }))))
  const guardedContent = React.createElement(ErrorBoundary, { resetKey: active?.id ?? 'none' }, content)
  return React.createElement('div', { className: 'iwb-editor' },
    React.createElement(TabBar, { store, slice }),
    React.createElement(EditorToolbar, { store, tab: active }),
    findOpen === true && textTab && editorApi !== null
      ? React.createElement(FindBar, {
          store,
          editor: editorApi,
          readOnly: active.editing !== true,
          seed: findHint,
          replaceTick,
          onClose: () => setFindOpen(false),
        })
      : null,
    React.createElement(SplitEditorContainer, {
      store,
      slice,
      primaryContent: guardedContent,
      activeTab: active,
      contract,
      renderSlot,
    }),
    // The contract bridge of the editor (PRD-v6 §3.3): the occupant sits on
    // the same level as the editor itself and receives the contract as its
    // prop. The core does not know who occupies it.
    renderSlot !== null && contract !== null
      ? React.createElement(ErrorBoundary, { fallback: null, resetKey: SLOT_KEYS.editorBridge }, renderSlot(SLOT_KEYS.editorBridge, { contract }))
      : null,
    React.createElement(HtmlPreviewActions, { store, tab: active }),
    conflictDialog !== null
      ? React.createElement(ConfirmModal, {
          dialog: conflictDialog,
          onClose: closeConflict,
          scope: 'editor',
        })
      : null,
  )
}
