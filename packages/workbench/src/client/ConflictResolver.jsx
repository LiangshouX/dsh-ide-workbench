/**
 * Three-way Merge Conflict Resolver (`tab.kind === 'conflict'`).
 *
 * Shows Ours (`:2:` / current branch), Editable Result (with per-hunk
 * Accept Ours / Accept Theirs / Accept Both actions), and Theirs (`:3:` / incoming)
 * side by side, then writes the resolved document and stages it to clear the
 * unmerged index state.
 */
import React, { useEffect, useMemo, useState } from 'react'
import { IconCheck, IconRestore } from './icons.jsx'
import { formatTemplate } from './i18n.js'

/**
 * Parse Git conflict markers (`<<<<<<<`, optional `|||||||`, `=======`, `>>>>>>>`)
 * into clean text segments and structured conflict blocks.
 * @param {string} content
 * @returns {Array<{ kind: 'clean', text: string } | { kind: 'conflict', index: number, oursLabel: string, theirsLabel: string, ours: string, base: string|null, theirs: string }>}
 */
export function parseConflictMarkers(content) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n')
  const segments = []
  let cleanBuf = []
  let index = 0
  let conflictId = 0

  const flushClean = () => {
    if (cleanBuf.length > 0) {
      segments.push({ kind: 'clean', text: cleanBuf.join('\n') })
      cleanBuf = []
    }
  }

  while (index < lines.length) {
    const line = lines[index]
    if (!line.startsWith('<<<<<<<')) {
      cleanBuf.push(line)
      index += 1
      continue
    }
    const oursLabel = line.slice(7).trim() || 'HEAD'
    let cursor = index + 1
    const oursLines = []
    const baseLines = []
    const theirsLines = []
    let section = 'ours'
    let hasBase = false
    let foundMid = false
    let foundEnd = false
    let theirsLabel = 'Incoming'

    while (cursor < lines.length) {
      const cur = lines[cursor]
      if (section === 'ours' && cur.startsWith('|||||||')) {
        hasBase = true
        section = 'base'
        cursor += 1
        continue
      }
      if ((section === 'ours' || section === 'base') && cur.startsWith('=======')) {
        foundMid = true
        section = 'theirs'
        cursor += 1
        continue
      }
      if (section === 'theirs' && cur.startsWith('>>>>>>>')) {
        foundEnd = true
        theirsLabel = cur.slice(7).trim() || 'Incoming'
        cursor += 1
        break
      }
      if (section === 'ours') oursLines.push(cur)
      else if (section === 'base') baseLines.push(cur)
      else theirsLines.push(cur)
      cursor += 1
    }

    if (!foundMid || !foundEnd) {
      cleanBuf.push(line)
      index += 1
      continue
    }

    flushClean()
    segments.push({
      kind: 'conflict',
      index: conflictId,
      oursLabel,
      theirsLabel,
      ours: oursLines.join('\n'),
      base: hasBase ? baseLines.join('\n') : null,
      theirs: theirsLines.join('\n'),
    })
    conflictId += 1
    index = cursor
  }
  flushClean()
  return segments
}

/**
 * Rebuild a document by replacing conflict block `targetIndex` (or all blocks
 * when `targetIndex === -1`) with `'ours' | 'theirs' | 'both'`.
 * @param {string} content
 * @param {'ours'|'theirs'|'both'} choice
 * @param {number} [targetIndex] -1 applies to every conflict block
 * @returns {string}
 */
export function applyConflictChoice(content, choice, targetIndex = -1) {
  const segments = parseConflictMarkers(content)
  const parts = []
  for (const seg of segments) {
    if (seg.kind === 'clean') {
      parts.push(seg.text)
      continue
    }
    if (targetIndex >= 0 && seg.index !== targetIndex) {
      const raw = [
        `<<<<<<< ${seg.oursLabel}`,
        seg.ours,
        ...(seg.base !== null ? ['||||||| base', seg.base] : []),
        '=======',
        seg.theirs,
        `>>>>>>> ${seg.theirsLabel}`,
      ].join('\n')
      parts.push(raw)
      continue
    }
    if (choice === 'ours') parts.push(seg.ours)
    else if (choice === 'theirs') parts.push(seg.theirs)
    else parts.push([seg.ours, seg.theirs].filter(part => part !== '').join('\n'))
  }
  return parts.join('\n')
}

export function ConflictResolver({ store, tab }) {
  const t = store.t
  const payload = tab.payload ?? {}
  const initialResult = payload.worktree ?? payload.ours ?? payload.theirs ?? ''
  const [resultText, setResultText] = useState(initialResult)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setResultText(payload.worktree ?? payload.ours ?? payload.theirs ?? '')
  }, [tab.id, payload.worktree, payload.ours, payload.theirs])

  const segments = useMemo(() => parseConflictMarkers(resultText), [resultText])
  const conflicts = useMemo(() => segments.filter(s => s.kind === 'conflict'), [segments])
  const remaining = conflicts.length

  const choose = (choice, idx = -1) => {
    if (idx === -1 && conflicts.length === 0) {
      if (choice === 'ours' && typeof payload.ours === 'string') { setResultText(payload.ours); return }
      if (choice === 'theirs' && typeof payload.theirs === 'string') { setResultText(payload.theirs); return }
    }
    setResultText(current => applyConflictChoice(current, choice, idx))
  }

  const onResolveSave = async () => {
    if (saving) return
    setSaving(true)
    try {
      await store.resolveConflictFile(tab.rel, resultText, payload.encoding ?? 'utf-8')
    } finally {
      setSaving(false)
    }
  }

  return React.createElement('div', { className: 'iwb-conflict-view' },
    React.createElement('div', { className: 'iwb-diff-toolbar iwb-conflict-toolbar' },
      React.createElement('b', null, `${t('git.conflictTitle')}: ${tab.rel}`),
      React.createElement('span', { className: `iwb-conflict-badge ${remaining === 0 ? 'iwb-resolved' : ''}` },
        remaining === 0 ? t('git.conflictReady') : formatTemplate(t('git.conflictsRemaining'), { count: remaining })),
      React.createElement('div', { className: 'iwb-spacer' }),
      React.createElement('button', {
        type: 'button', className: 'iwb-textbtn iwb-small',
        onClick: () => choose('ours', -1),
      }, t('git.acceptAllOurs')),
      React.createElement('button', {
        type: 'button', className: 'iwb-textbtn iwb-small',
        onClick: () => choose('theirs', -1),
      }, t('git.acceptAllTheirs')),
      React.createElement('button', {
        type: 'button', className: 'iwb-iconbtn', title: t('editor.restore'),
        onClick: () => setResultText(initialResult),
      }, React.createElement(IconRestore, { width: 13, height: 13 })),
      React.createElement('button', {
        type: 'button',
        className: 'iwb-textbtn iwb-primary iwb-small',
        disabled: saving || remaining > 0,
        onClick: () => { void onResolveSave() },
      },
        React.createElement(IconCheck, { width: 12, height: 12 }),
        ' ',
        t('git.markResolved'),
      ),
    ),
    conflicts.length > 0
      ? React.createElement('div', { className: 'iwb-conflict-hunks' },
          conflicts.map(block => React.createElement('div', { key: block.index, className: 'iwb-conflict-hunk-bar' },
            React.createElement('span', { className: 'iwb-conflict-hunk-title' },
              `#${block.index + 1} (${block.oursLabel} vs ${block.theirsLabel})`),
            React.createElement('button', {
              type: 'button', className: 'iwb-textbtn iwb-small',
              onClick: () => choose('ours', block.index),
            }, t('git.acceptOurs')),
            React.createElement('button', {
              type: 'button', className: 'iwb-textbtn iwb-small',
              onClick: () => choose('theirs', block.index),
            }, t('git.acceptTheirs')),
            React.createElement('button', {
              type: 'button', className: 'iwb-textbtn iwb-small',
              onClick: () => choose('both', block.index),
            }, t('git.acceptBoth')),
          )),
        )
      : null,
    React.createElement('div', { className: 'iwb-conflict-grid' },
      React.createElement('div', { className: 'iwb-conflict-col' },
        React.createElement('div', { className: 'iwb-diff-side-head' }, t('git.oursSide')),
        React.createElement('pre', { className: 'iwb-conflict-pre' }, payload.ours ?? ''),
      ),
      React.createElement('div', { className: 'iwb-conflict-col iwb-conflict-result' },
        React.createElement('div', { className: 'iwb-diff-side-head' }, t('git.resultSide')),
        React.createElement('textarea', {
          className: 'iwb-conflict-textarea',
          value: resultText,
          spellCheck: false,
          onChange: event => setResultText(event.target.value),
        }),
      ),
      React.createElement('div', { className: 'iwb-conflict-col' },
        React.createElement('div', { className: 'iwb-diff-side-head' }, t('git.theirsSide')),
        React.createElement('pre', { className: 'iwb-conflict-pre' }, payload.theirs ?? ''),
      ),
    ),
  )
}
