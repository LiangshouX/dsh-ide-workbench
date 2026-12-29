/**
 * Find & Replace in Files as a modal POPUP over the workbench (PRD-v5 FIND-01/02 + Phase 3 Replace).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { FileTypeIcon, IconClose, IconReplace, IconSearch } from './icons.jsx'
import { shallowEqual, useStoreSlice } from './hooks.js'
import { formatTemplate as interpolate } from './i18n.js'

function PreviewLine({ number, text, hit, key }) {
  return React.createElement('div', { key, className: `iwb-search-popup-line ${hit ? 'iwb-hit' : ''}` },
    React.createElement('span', { className: 'iwb-search-popup-number' }, String(number)),
    React.createElement('span', { className: 'iwb-search-popup-text' }, text),
  )
}

export function searchPopupSlice(state) {
  return { search: state.search, popup: state.searchPopup }
}

export function SearchPopup({ store }) {
  const t = store.t
  const { search, popup: rawPopup } = useStoreSlice(store, searchPopupSlice, shallowEqual)
  const popup = rawPopup ?? { open: false, index: 0, generation: 0 }
  const open = popup.open === true
  const inputRef = useRef(null)
  const timer = useRef(null)
  const generation = popup.generation ?? 0
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [includeMask, setIncludeMask] = useState('')
  const [excludeMask, setExcludeMask] = useState('')
  const [showFilters, setShowFilters] = useState(false)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regexp, setRegexp] = useState(false)
  const [seeded, setSeeded] = useState(false)
  const lastRun = useRef('')

  const replaceMode = search?.replaceMode === true
  const replacing = search?.replacing === true

  const files = useMemo(() => (search?.results ?? []).filter(file => (file?.matches ?? []).length > 0), [search?.results])

  const totals = useMemo(() => {
    let matches = 0
    for (const file of files) matches += (file.matches ?? []).length
    return { matches, files: files.length }
  }, [files])

  const selected = files.length === 0
    ? null
    : files[Math.min(Math.max(popup.index ?? 0, 0), files.length - 1)]

  useEffect(() => {
    if (open !== true) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open])

  useEffect(() => {
    if (open !== true) return
    const live = store.state?.search ?? search ?? {}
    setQuery(live.query ?? '')
    setCaseSensitive(live.caseSensitive === true)
    setWholeWord(live.wholeWord === true)
    setRegexp(live.regexp === true)
    setIncludeMask(live.include ?? '')
    setExcludeMask(live.exclude ?? '')
    setReplacement('')
    setSeeded(true)
    lastRun.current = ''
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generation, open])

  useEffect(() => {
    if (open !== true) return undefined
    if (seeded !== true) return undefined
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      const key = `${query}\u0000${caseSensitive} ${wholeWord} ${regexp} ${includeMask} ${excludeMask}`
      if (lastRun.current === key) return
      lastRun.current = key
      void store.runSearch(query, { caseSensitive, wholeWord, regexp, include: includeMask, exclude: excludeMask })
    }, query === '' ? 0 : 220)
    return () => {
      if (timer.current !== null) clearTimeout(timer.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, caseSensitive, wholeWord, regexp, includeMask, excludeMask, seeded, open])

  if (open !== true) return null

  const openHit = (path, line, column) => {
    if (typeof path !== 'string' || path === '') return
    store.openSearchResult(path, line, column)
  }

  const runReplaceOneFile = () => {
    if (selected === null || query === '' || replacing) return
    void store.replaceInProject({
      query,
      replacement,
      caseSensitive,
      wholeWord,
      regexp,
      include: includeMask,
      exclude: excludeMask,
      paths: [selected.path],
    })
  }

  const runReplaceAll = () => {
    if (files.length === 0 || query === '' || replacing) return
    const execute = () => {
      void store.replaceInProject({
        query,
        replacement,
        caseSensitive,
        wholeWord,
        regexp,
        include: includeMask,
        exclude: excludeMask,
      })
    }
    if (files.length > 1 && typeof store.askConfirm === 'function') {
      store.askConfirm(
        t('search.replaceAllTitle'),
        interpolate(t('search.replaceAllConfirm'), { count: totals.matches, files: totals.files }),
        t('editor.replaceAll'),
        execute,
        false,
      )
      return
    }
    execute()
  }

  const handleKey = (event) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); store.moveSearchSelection(1); return true }
    if (event.key === 'ArrowUp') { event.preventDefault(); store.moveSearchSelection(-1); return true }
    if (event.key === 'Enter') {
      if (event.target?.dataset?.role === 'replace-input') {
        event.preventDefault()
        if (event.ctrlKey || event.metaKey) runReplaceAll()
        else runReplaceOneFile()
        return true
      }
      event.preventDefault()
      const first = selected?.matches?.[0]
      if (selected !== null && first !== undefined) openHit(selected.path, first.line, first.column)
      else void store.runSearch(query, { caseSensitive, wholeWord, regexp, include: includeMask, exclude: excludeMask })
      return true
    }
    if (event.key === 'Escape') { event.preventDefault(); store.closeSearchPopup(); return true }
    if (event.key === 'F8') { event.preventDefault(); store.moveSearchSelection(event.shiftKey ? -1 : 1); return true }
    return false
  }

  const onContainerKeyDown = (event) => {
    if (handleKey(event) !== true) return
    event.stopPropagation()
  }

  const onInputKeyDown = (event) => {
    if (handleKey(event) !== true) return
    event.stopPropagation()
  }

  const flag = (on, label, title, onClick) => React.createElement('button', {
    type: 'button',
    className: `iwb-find-flag ${on ? 'iwb-on' : ''}`,
    title,
    'aria-pressed': on,
    onClick,
  }, label)

  return React.createElement('div', {
    className: 'iwb-quick-backdrop iwb-search-popup-backdrop',
    tabIndex: -1,
    onKeyDown: onContainerKeyDown,
    onMouseDown: event => { if (event.target === event.currentTarget) store.closeSearchPopup() },
  },
    React.createElement('div', {
      className: 'iwb-quick iwb-search-popup',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('search.title'),
    },
      React.createElement('div', { className: 'iwb-quick-head' },
        React.createElement('button', {
          type: 'button',
          className: `iwb-iconbtn ${replaceMode ? 'iwb-on' : ''}`,
          title: t('search.toggleReplace'),
          'aria-pressed': replaceMode,
          onClick: () => store.setSearchReplaceMode?.(!replaceMode),
        }, React.createElement(IconReplace, { width: 13, height: 13 })),
        React.createElement(IconSearch, { width: 14, height: 14, style: { color: 'var(--iwb-muted)' } }),
        React.createElement('input', {
          ref: inputRef,
          className: 'iwb-quick-input',
          value: query,
          placeholder: t('search.placeholder'),
          spellCheck: false,
          onChange: event => setQuery(event.target.value),
          onKeyDown: onInputKeyDown,
        }),
        flag(caseSensitive, 'Aa', t('search.caseSensitive'), () => setCaseSensitive(value => !value)),
        flag(wholeWord, 'W', t('search.wholeWord'), () => setWholeWord(value => !value)),
        flag(regexp, '.*', t('search.regexp'), () => setRegexp(value => !value)),
        flag(showFilters || includeMask !== '' || excludeMask !== '', 'Files', t('search.fileMasks'), () => setShowFilters(v => !v)),
        React.createElement('button', {
          type: 'button', className: 'iwb-iconbtn', title: t('common.close'), 'aria-label': t('common.close'),
          onClick: () => store.closeSearchPopup(),
        }, React.createElement(IconClose, { width: 13, height: 13 })),
      ),
      replaceMode
        ? React.createElement('div', { className: 'iwb-search-replace-row' },
            React.createElement('input', {
              'data-role': 'replace-input',
              className: 'iwb-quick-input iwb-replace-field',
              value: replacement,
              placeholder: t('editor.replaceWith'),
              spellCheck: false,
              onChange: event => setReplacement(event.target.value),
              onKeyDown: onInputKeyDown,
            }),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-textbtn iwb-small',
              disabled: selected === null || query === '' || replacing,
              onClick: runReplaceOneFile,
            }, t('search.replaceFile')),
            React.createElement('button', {
              type: 'button',
              className: 'iwb-textbtn iwb-primary iwb-small',
              disabled: files.length === 0 || query === '' || replacing,
              onClick: runReplaceAll,
            }, t('editor.replaceAll')),
          )
        : null,
      showFilters || includeMask !== '' || excludeMask !== ''
        ? React.createElement('div', { className: 'iwb-search-filter-row' },
            React.createElement('input', {
              className: 'iwb-input iwb-search-mask-input',
              value: includeMask,
              placeholder: t('search.includePlaceholder'),
              spellCheck: false,
              onChange: event => setIncludeMask(event.target.value),
              onKeyDown: onInputKeyDown,
            }),
            React.createElement('input', {
              className: 'iwb-input iwb-search-mask-input',
              value: excludeMask,
              placeholder: t('search.excludePlaceholder'),
              spellCheck: false,
              onChange: event => setExcludeMask(event.target.value),
              onKeyDown: onInputKeyDown,
            }),
          )
        : null,
      React.createElement('div', { className: 'iwb-search-popup-meta' },
        search?.loading === true
          ? t('search.searching')
          : (query === ''
            ? t('search.empty')
            : (search?.error !== null && search?.error !== undefined
              ? search.error
              : interpolate(t('search.popup.matches'), { count: totals.matches, files: totals.files }))),
        search?.truncated === true ? React.createElement('span', { className: 'iwb-search-warn' }, t('search.truncated')) : null,
      ),
      React.createElement('div', { className: 'iwb-search-popup-list' },
        search?.error !== null && search?.error !== undefined && query !== ''
          ? React.createElement('div', { className: 'iwb-search-error' }, search.error)
          : (files.length === 0 && query !== '' && search?.loading !== true
            ? React.createElement('div', { className: 'iwb-quick-empty' },
                search?.truncated === true ? t('search.truncated') : t('search.noResults'))
            : files.map((file, index) => React.createElement('button', {
              key: file.path,
              type: 'button',
              className: `iwb-search-popup-file ${index === (popup.index ?? 0) ? 'iwb-selected' : ''}`,
              title: file.path,
              onClick: () => store.set({ searchPopup: { ...popup, index } }),
              onDoubleClick: () => {
                const first = file.matches?.[0]
                if (first !== undefined) openHit(file.path, first.line, first.column)
              },
            },
              React.createElement(FileTypeIcon, { path: file.path, size: 14 }),
              React.createElement('span', { className: 'iwb-search-popup-file-name' }, file.path.split('/').pop()),
              React.createElement('span', { className: 'iwb-search-popup-file-dir' }, file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : ''),
              React.createElement('span', { className: 'iwb-search-popup-file-count' },
                interpolate(t('search.popup.matchCount'), { count: (file.matches ?? []).length })),
            ))),
      ),
      React.createElement('div', { className: 'iwb-search-popup-preview' },
        selected === null
          ? React.createElement('div', { className: 'iwb-quick-empty' }, t('search.popup.noPreview'))
          : React.createElement('div', { className: 'iwb-search-popup-blocks' },
              (selected.matches ?? []).map((match, index) => {
                const before = Array.isArray(match.before) ? match.before : []
                const after = Array.isArray(match.after) ? match.after : []
                const line = match.line ?? 0
                const binary = match.binary === true
                return React.createElement('div', {
                  key: `${selected.path}:${match.line}:${match.column}:${index}`,
                  className: 'iwb-search-popup-block',
                  onDoubleClick: () => openHit(selected.path, match.line, match.column),
                },
                  React.createElement('div', { className: 'iwb-search-popup-block-head' },
                    React.createElement('span', { className: 'iwb-search-popup-block-pos' }, `${selected.path}:${line}`),
                    React.createElement('span', { className: 'iwb-search-popup-block-preview' }, match.preview ?? ''),
                  ),
                  binary
                    ? React.createElement('div', { className: 'iwb-quick-empty' }, t('search.popup.binary'))
                    : React.createElement('div', { className: 'iwb-search-popup-code' },
                        before.map((text, at) => PreviewLine({
                          key: `before-${at}`,
                          number: line - before.length + at,
                          text,
                          hit: false,
                        })),
                        PreviewLine({ key: 'hit', number: line, text: match.preview ?? '', hit: true }),
                        after.map((text, at) => PreviewLine({
                          key: `after-${at}`,
                          number: line + at + 1,
                          text,
                          hit: false,
                        })),
                      ),
                )
              }),
            ),
      ),
      React.createElement('div', { className: 'iwb-quick-foot' },
        `${totals.files} · ${t('search.popup.hint')}`,
        search?.tookMs > 0 ? ` · ${search.tookMs} ${t('search.took')}` : '',
      ),
    ),
  )
}
