/**
 * JetBrains-style Live VCS Change Gutter, Scrollbar Stripe Markers & Hunk Rollback.
 *
 * Compares the live editor buffer against the repository `HEAD` version of the
 * open file (`git.show` `HEAD:<path>`) and paints a slim 3px gutter indicator
 * right beside the line numbers:
 *   - Green (`added`): newly inserted lines
 *   - Blue (`modified`): changed lines
 *   - Triangle (`deleted`): removed lines at the seam line
 *
 * Clicking any gutter indicator opens an inline Floating Mini-Diff Popover with
 * Prev/Next Hunk navigation, original code preview, Copy Original Text, and
 * single-click Rollback Lines (`userEvent: 'vcs.rollback'`, Ctrl+Z undoable).
 */
import { StateEffect, StateField } from '@codemirror/state'
import { GutterMarker, gutter } from '@codemirror/view'

export const setVcsChanges = StateEffect.define()

export const vcsChangesField = StateField.define({
  create: () => ({ hunks: [], lineMap: new Map() }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setVcsChanges)) return effect.value
    }
    return value
  },
})

function splitNormalizedLines(text) {
  if (typeof text !== 'string' || text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

/**
 * Compute line-level VCS hunks between `baseText` (`HEAD`) and `currentText` (buffer).
 * Uses fast common-prefix/suffix anchoring + bounded LCS on the changed interior.
 *
 * @param {string | null | undefined} baseText `HEAD` content (`null` = not tracked / no baseline)
 * @param {string} currentText current editor content
 * @returns {{ hunks: Array<object>, lineMap: Map<number, { hunkIndex: number, kind: string, deletedPosition?: string }> }}
 */
export function computeVcsChanges(baseText, currentText) {
  const empty = { hunks: [], lineMap: new Map() }
  if (typeof baseText !== 'string' || typeof currentText !== 'string') return empty
  const normBase = baseText.replace(/\r\n/g, '\n')
  const normCur = currentText.replace(/\r\n/g, '\n')
  if (normBase === normCur) return empty

  const a = normBase === '' ? [] : normBase.split('\n')
  const b = normCur === '' ? [] : normCur.split('\n')

  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1

  let suffix = 0
  while (
    suffix < (a.length - prefix)
    && suffix < (b.length - prefix)
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)

  const rawOps = []
  const cells = (aMid.length + 1) * (bMid.length + 1)
  if (aMid.length === 0 || bMid.length === 0 || cells > 360000) {
    if (aMid.length > 0 || bMid.length > 0) {
      rawOps.push({
        aStart: prefix,
        aEnd: prefix + aMid.length,
        bStart: prefix,
        bEnd: prefix + bMid.length,
      })
    }
  } else {
    const n = aMid.length
    const m = bMid.length
    const width = m + 1
    const dp = new Int32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i * width + j] = aMid[i] === bMid[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
      }
    }
    const matches = []
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        matches.push([i, j])
        i += 1
        j += 1
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        i += 1
      } else {
        j += 1
      }
    }
    let ai = 0
    let bi = 0
    for (const [mi, mj] of matches) {
      if (mi > ai || mj > bi) {
        rawOps.push({ aStart: prefix + ai, aEnd: prefix + mi, bStart: prefix + bi, bEnd: prefix + mj })
      }
      ai = mi + 1
      bi = mj + 1
    }
    if (ai < n || bi < m) {
      rawOps.push({ aStart: prefix + ai, aEnd: prefix + n, bStart: prefix + bi, bEnd: prefix + m })
    }
  }

  const hunks = []
  const lineMap = new Map()
  const maxBLine = Math.max(1, b.length)

  rawOps.forEach((op, index) => {
    const oldLines = a.slice(op.aStart, op.aEnd)
    const newLines = b.slice(op.bStart, op.bEnd)
    let kind = 'modified'
    let startLine = op.bStart + 1
    let endLine = op.bEnd
    let deletedPosition = 'above'

    if (oldLines.length === 0 && newLines.length > 0) {
      kind = 'added'
    } else if (oldLines.length > 0 && newLines.length === 0) {
      kind = 'deleted'
      if (op.bStart < b.length) {
        startLine = op.bStart + 1
        endLine = startLine
        deletedPosition = 'above'
      } else {
        startLine = maxBLine
        endLine = maxBLine
        deletedPosition = 'below'
      }
    }

    const hunk = {
      id: index,
      kind,
      startLine,
      endLine: Math.max(startLine, endLine),
      bStart: op.bStart,
      bEnd: op.bEnd,
      deletedPosition,
      oldLines,
      newLines,
    }
    hunks.push(hunk)

    for (let ln = hunk.startLine; ln <= hunk.endLine; ln += 1) {
      if (!lineMap.has(ln) || kind !== 'deleted') {
        lineMap.set(ln, { hunkIndex: index, kind, deletedPosition })
      }
    }
  })

  return { hunks, lineMap }
}

class VcsLineMarker extends GutterMarker {
  constructor(kind, hunkIndex, deletedPosition, onSelectHunk) {
    super()
    this.kind = kind
    this.hunkIndex = hunkIndex
    this.deletedPosition = deletedPosition
    this.onSelectHunk = onSelectHunk
  }

  eq(other) {
    return other instanceof VcsLineMarker
      && other.kind === this.kind
      && other.hunkIndex === this.hunkIndex
      && other.deletedPosition === this.deletedPosition
  }

  toDOM() {
    const el = document.createElement('span')
    el.className = `iwb-vcs-bar iwb-vcs-${this.kind}${this.kind === 'deleted' && this.deletedPosition === 'below' ? ' iwb-vcs-del-below' : ''}`
    el.dataset.hunk = String(this.hunkIndex)
    el.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    el.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const rect = el.getBoundingClientRect()
      this.onSelectHunk?.(this.hunkIndex, rect)
    })
    return el
  }
}

/**
 * CodeMirror gutter painting slim 3px live VCS change bars.
 */
export function vcsChangeGutter(onSelectHunk) {
  return gutter({
    class: 'iwb-vcs-gutter',
    lineMarker(view, line) {
      const data = view.state.field(vcsChangesField, false)
      if (!data || data.lineMap.size === 0) return null
      const lineNum = view.state.doc.lineAt(line.from).number
      const hit = data.lineMap.get(lineNum)
      if (hit === undefined) return null
      return new VcsLineMarker(hit.kind, hit.hunkIndex, hit.deletedPosition, onSelectHunk)
    },
  })
}

/**
 * Roll back a single VCS hunk in a live CodeMirror `EditorView` (`Ctrl+Z` undoable).
 *
 * @param {import('@codemirror/view').EditorView} view
 * @param {object} hunk hunk from `computeVcsChanges`
 * @returns {boolean}
 */
export function rollbackVcsHunk(view, hunk) {
  if (!view || !hunk) return false
  const doc = view.state.doc
  const totalLines = doc.lines
  const oldBlock = hunk.oldLines.join('\n')

  if (hunk.kind === 'added') {
    const first = doc.line(Math.min(Math.max(1, hunk.startLine), totalLines))
    const last = doc.line(Math.min(Math.max(1, hunk.endLine), totalLines))
    let from = first.from
    let to = last.to
    if (last.number < totalLines) {
      to = doc.line(last.number + 1).from
    } else if (first.number > 1) {
      from = doc.line(first.number - 1).to
    }
    view.dispatch({
      changes: { from, to, insert: '' },
      userEvent: 'vcs.rollback',
    })
    return true
  }

  if (hunk.kind === 'deleted') {
    const anchorLine = doc.line(Math.min(Math.max(1, hunk.startLine), totalLines))
    if (doc.length === 0) {
      view.dispatch({
        changes: { from: 0, to: 0, insert: oldBlock },
        userEvent: 'vcs.rollback',
      })
      return true
    }
    if (hunk.deletedPosition === 'below') {
      view.dispatch({
        changes: { from: anchorLine.to, to: anchorLine.to, insert: `\n${oldBlock}` },
        userEvent: 'vcs.rollback',
      })
    } else {
      view.dispatch({
        changes: { from: anchorLine.from, to: anchorLine.from, insert: `${oldBlock}\n` },
        userEvent: 'vcs.rollback',
      })
    }
    return true
  }

  // Modified hunk: replace [startLine..endLine] with oldBlock
  const first = doc.line(Math.min(Math.max(1, hunk.startLine), totalLines))
  const last = doc.line(Math.min(Math.max(1, hunk.endLine), totalLines))
  view.dispatch({
    changes: { from: first.from, to: last.to, insert: oldBlock },
    userEvent: 'vcs.rollback',
  })
  return true
}

export { splitNormalizedLines }
