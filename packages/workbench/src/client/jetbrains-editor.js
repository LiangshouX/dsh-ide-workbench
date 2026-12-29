/**
 * Authentic JetBrains IDE editor ergonomics & keymap presets.
 *
 * Implements IntelliJ / WebStorm muscle-memory editing actions on top of
 * CodeMirror 6 and its incremental `@lezer/*` syntax trees:
 *   - `Ctrl+W` / `Ctrl+Shift+W`: AST-aware Extend / Shrink Selection
 *   - `Ctrl+D`: Duplicate current line or active selection
 *   - `Ctrl+Y`: Delete whole line(s)
 *   - `Alt+J`: Select next occurrence (JetBrains equivalent of VS Code Ctrl+D)
 *   - `Alt+Shift+Up/Down`: Move current line / selected block up or down
 *   - `Shift+Enter`: Start new indented line below from anywhere in a line
 *   - `Ctrl+/`: Language-aware toggle line/block comment
 *
 * Every document-mutating command tags its transaction with an explicit
 * `userEvent` so `fidelityGuard()` (`editor-fidelity.js`) recognizes it as a
 * deliberate user gesture.
 */
import { syntaxTree } from '@codemirror/language'

/**
 * Per-view selection history stack for `Ctrl+W` / `Ctrl+Shift+W`.
 * @type {WeakMap<object, Array<{ anchor: number, head: number, targetFrom: number, targetTo: number }>>}
 */
const selectionStacks = new WeakMap()

function rangeEq(aFrom, aTo, bFrom, bTo) {
  return aFrom === bFrom && aTo === bTo
}

function enclosingDelimiterCandidate(docText, from, to) {
  // Check tightest balanced quote or bracket pair on a reasonably bounded window around [from, to]
  const windowPad = 2000
  const minScan = Math.max(0, from - windowPad)
  const maxScan = Math.min(docText.length, to + windowPad)
  const openPairs = new Map([['(', ')'], ['[', ']'], ['{', '}']])
  const closePairs = new Map([[')', '('], [']', '['], ['}', '{']])
  const quotes = new Set(['"', '\'', '`'])

  // 1. Check quotes on the same line first (inner string content, then outer quotes)
  let lineStart = from
  while (lineStart > minScan && docText[lineStart - 1] !== '\n') lineStart -= 1
  let lineEnd = to
  while (lineEnd < maxScan && docText[lineEnd] !== '\n') lineEnd += 1
  if (from >= lineStart && to <= lineEnd) {
    for (let left = from - 1; left >= lineStart; left -= 1) {
      const ch = docText[left]
      if (!quotes.has(ch) || (left > lineStart && docText[left - 1] === '\\')) continue
      for (let right = to; right < lineEnd; right += 1) {
        if (docText[right] === ch && docText[right - 1] !== '\\') {
          const innerFrom = left + 1
          const innerTo = right
          if (innerFrom < innerTo && !(innerFrom === from && innerTo === to) && innerFrom <= from && innerTo >= to) {
            return { from: innerFrom, to: innerTo }
          }
          if (!(left === from && right + 1 === to)) {
            return { from: left, to: right + 1 }
          }
          break
        }
      }
    }
  }

  // 2. Check nearest unmatched opening bracket to the left and its matching close to the right
  const rightStack = []
  let leftIdx = -1
  let openCh = ''
  for (let i = from - 1; i >= minScan; i -= 1) {
    const ch = docText[i]
    if (closePairs.has(ch)) {
      rightStack.push(closePairs.get(ch))
    } else if (openPairs.has(ch)) {
      if (rightStack.length > 0 && rightStack[rightStack.length - 1] === ch) {
        rightStack.pop()
      } else {
        leftIdx = i
        openCh = ch
        break
      }
    }
  }
  if (leftIdx >= 0) {
    const wantClose = openPairs.get(openCh)
    const leftStack = []
    for (let j = to; j < maxScan; j += 1) {
      const ch = docText[j]
      if (openPairs.has(ch)) {
        leftStack.push(openPairs.get(ch))
      } else if (closePairs.has(ch)) {
        if (leftStack.length > 0 && leftStack[leftStack.length - 1] === ch) {
          leftStack.pop()
        } else if (ch === wantClose && leftStack.length === 0) {
          const innerFrom = leftIdx + 1
          const innerTo = j
          if (innerFrom < innerTo && !(innerFrom === from && innerTo === to) && innerFrom <= from && innerTo >= to) {
            return { from: innerFrom, to: innerTo }
          }
          if (!(leftIdx === from && j + 1 === to)) {
            return { from: leftIdx, to: j + 1 }
          }
          break
        }
      }
    }
  }
  return null
}

/**
 * Compute the next expanded range `[from, to]` around `[curFrom, curTo]` in `state`.
 * Pure helper exported for unit tests.
 *
 * @param {import('@codemirror/state').EditorState} state
 * @param {number} curFrom
 * @param {number} curTo
 * @returns {{ from: number, to: number } | null}
 */
export function computeExtendedRange(state, curFrom, curTo) {
  const docLen = state.doc.length
  if (docLen === 0) return null
  if (curFrom <= 0 && curTo >= docLen) return null

  // 1. Empty cursor -> word at cursor (or non-space token)
  if (curFrom === curTo) {
    const word = state.wordAt(curFrom)
    if (word !== null && word.from < word.to) {
      return { from: word.from, to: word.to }
    }
    const line = state.doc.lineAt(curFrom)
    const rel = curFrom - line.from
    let s = rel
    let e = rel
    while (s > 0 && !/\s/.test(line.text[s - 1])) s -= 1
    while (e < line.text.length && !/\s/.test(line.text[e])) e += 1
    if (s < e) return { from: line.from + s, to: line.from + e }
  }

  const candidates = []

  // 2. AST syntaxTree ancestor candidates
  const tree = syntaxTree(state)
  if (tree && tree.length > 0) {
    let node = tree.resolveInner(curFrom, 1)
    while (node !== null) {
      let nFrom = node.from
      let nTo = node.to
      // Trim trailing newline on statement/block nodes when appropriate
      if (nTo > nFrom && state.sliceDoc(nTo - 1, nTo) === '\n') {
        const trimmedTo = nTo - (nTo - 1 > nFrom && state.sliceDoc(nTo - 2, nTo - 1) === '\r' ? 2 : 1)
        if (trimmedTo > curTo || (trimmedTo === curTo && nFrom < curFrom)) {
          candidates.push({ from: nFrom, to: trimmedTo })
        }
      }
      if (nFrom <= curFrom && nTo >= curTo && !rangeEq(nFrom, nTo, curFrom, curTo)) {
        candidates.push({ from: nFrom, to: nTo })
      }
      node = node.parent
    }
  }

  // 3. String / bracket inner-before-outer candidate
  const docText = state.doc.toString()
  const delim = enclosingDelimiterCandidate(docText, curFrom, curTo)
  if (delim !== null && delim.from <= curFrom && delim.to >= curTo && !rangeEq(delim.from, delim.to, curFrom, curTo)) {
    candidates.push(delim)
  }

  // 4. Lexical line / paragraph / document fallbacks
  const startLine = state.doc.lineAt(curFrom)
  const endLine = state.doc.lineAt(curTo)
  if (startLine.number === endLine.number) {
    const leadMatch = /^\s*/.exec(startLine.text)
    const trailMatch = /\s*$/.exec(startLine.text)
    const trimFrom = startLine.from + (leadMatch ? leadMatch[0].length : 0)
    const trimTo = startLine.to - (trailMatch ? trailMatch[0].length : 0)
    if (trimFrom < trimTo && trimFrom <= curFrom && trimTo >= curTo && !rangeEq(trimFrom, trimTo, curFrom, curTo)) {
      candidates.push({ from: trimFrom, to: trimTo })
    }
    if (startLine.from <= curFrom && startLine.to >= curTo && !rangeEq(startLine.from, startLine.to, curFrom, curTo)) {
      candidates.push({ from: startLine.from, to: startLine.to })
    }
  }

  // Paragraph (contiguous non-empty lines)
  let pStart = startLine.number
  let pEnd = endLine.number
  while (pStart > 1 && state.doc.line(pStart - 1).text.trim() !== '') pStart -= 1
  while (pEnd < state.doc.lines && state.doc.line(pEnd + 1).text.trim() !== '') pEnd += 1
  const paraFrom = state.doc.line(pStart).from
  const paraTo = state.doc.line(pEnd).to
  if (paraFrom <= curFrom && paraTo >= curTo && !rangeEq(paraFrom, paraTo, curFrom, curTo)) {
    candidates.push({ from: paraFrom, to: paraTo })
  }

  candidates.push({ from: 0, to: docLen })

  // Pick the tightest enclosing candidate (smallest span strictly containing [curFrom, curTo])
  let best = null
  for (const c of candidates) {
    if (c.from > curFrom || c.to < curTo || rangeEq(c.from, c.to, curFrom, curTo)) continue
    if (best === null || (c.to - c.from) < (best.to - best.from)) {
      best = c
    }
  }
  return best
}

/** JetBrains `Ctrl+W`: Extend Selection along AST & lexical hierarchy. */
export function extendAstSelection(view) {
  const sel = view.state.selection.main
  let stack = selectionStacks.get(view)
  if (!Array.isArray(stack)) {
    stack = []
    selectionStacks.set(view, stack)
  }
  if (stack.length > 0) {
    const top = stack[stack.length - 1]
    if (top.targetFrom !== sel.from || top.targetTo !== sel.to) {
      stack.length = 0
    }
  }
  const next = computeExtendedRange(view.state, sel.from, sel.to)
  if (next === null) return true
  stack.push({
    anchor: sel.anchor,
    head: sel.head,
    targetFrom: next.from,
    targetTo: next.to,
  })
  view.dispatch({
    selection: { anchor: next.from, head: next.to },
    scrollIntoView: true,
    userEvent: 'select.extend',
  })
  return true
}

/** JetBrains `Ctrl+Shift+W`: Shrink Selection back down the history stack. */
export function shrinkAstSelection(view) {
  const sel = view.state.selection.main
  const stack = selectionStacks.get(view)
  if (!Array.isArray(stack) || stack.length === 0) {
    if (!sel.empty) {
      view.dispatch({ selection: { anchor: sel.head }, userEvent: 'select.shrink' })
    }
    return true
  }
  const top = stack[stack.length - 1]
  if (top.targetFrom !== sel.from || top.targetTo !== sel.to) {
    stack.length = 0
    return true
  }
  const popped = stack.pop()
  const max = view.state.doc.length
  view.dispatch({
    selection: {
      anchor: Math.min(popped.anchor, max),
      head: Math.min(popped.head, max),
    },
    scrollIntoView: true,
    userEvent: 'select.shrink',
  })
  return true
}

/** JetBrains `Ctrl+D`: Duplicate current line or active selection. */
export function duplicateLineOrSelection(view, readOnly = false) {
  if (readOnly) return false
  const { state } = view
  const sel = state.selection.main
  if (sel.empty) {
    const line = state.doc.lineAt(sel.head)
    const col = sel.head - line.from
    const insert = `\n${line.text}`
    const nextCaret = line.to + 1 + col
    view.dispatch({
      changes: { from: line.to, to: line.to, insert },
      selection: { anchor: nextCaret },
      scrollIntoView: true,
      userEvent: 'input.duplicate',
    })
    return true
  }
  const chosen = state.sliceDoc(sel.from, sel.to)
  view.dispatch({
    changes: { from: sel.to, to: sel.to, insert: chosen },
    selection: { anchor: sel.to, head: sel.to + chosen.length },
    scrollIntoView: true,
    userEvent: 'input.duplicate',
  })
  return true
}

/** JetBrains `Ctrl+Y`: Delete whole line(s) covered by selection. */
export function deleteLineJetBrains(view, readOnly = false) {
  if (readOnly) return false
  const { state } = view
  const sel = state.selection.main
  const startLine = state.doc.lineAt(sel.from)
  const endLine = sel.to > sel.from && sel.to === state.doc.lineAt(sel.to).from
    ? state.doc.line(Math.max(startLine.number, state.doc.lineAt(sel.to).number - 1))
    : state.doc.lineAt(sel.to)
  const col = sel.head - state.doc.lineAt(sel.head).from

  let delFrom = startLine.from
  let delTo = endLine.to
  if (endLine.number < state.doc.lines) {
    delTo = state.doc.line(endLine.number + 1).from
  } else if (startLine.number > 1) {
    delFrom = state.doc.line(startLine.number - 1).to
  }

  view.dispatch({
    changes: { from: delFrom, to: delTo, insert: '' },
    userEvent: 'delete.line',
  })
  // Restore column comfortably on the surviving line
  const afterDoc = view.state.doc
  const targetLineNum = Math.min(startLine.number, afterDoc.lines)
  const targetLine = afterDoc.line(targetLineNum)
  const nextHead = Math.min(targetLine.from + col, targetLine.to)
  view.dispatch({
    selection: { anchor: nextHead },
    scrollIntoView: true,
    userEvent: 'select',
  })
  return true
}

/** Move current line or selected line block up (`delta = -1`) or down (`delta = 1`). */
export function moveLineDelta(view, delta, readOnly = false) {
  if (readOnly) return false
  const { state } = view
  const sel = state.selection.main
  const firstLine = state.doc.lineAt(sel.from)
  const rawEndLine = state.doc.lineAt(sel.to)
  const lastLine = sel.to > sel.from && sel.to === rawEndLine.from && rawEndLine.number > firstLine.number
    ? state.doc.line(rawEndLine.number - 1)
    : rawEndLine

  if (delta < 0) {
    if (firstLine.number <= 1) return true
    const above = state.doc.line(firstLine.number - 1)
    const blockText = state.sliceDoc(firstLine.from, lastLine.to)
    const replacement = `${blockText}\n${above.text}`
    const shift = -(above.text.length + 1)
    view.dispatch({
      changes: { from: above.from, to: lastLine.to, insert: replacement },
      selection: { anchor: sel.anchor + shift, head: sel.head + shift },
      scrollIntoView: true,
      userEvent: 'move.line',
    })
    return true
  }

  if (lastLine.number >= state.doc.lines) return true
  const below = state.doc.line(lastLine.number + 1)
  const blockText = state.sliceDoc(firstLine.from, lastLine.to)
  const replacement = `${below.text}\n${blockText}`
  const shift = below.text.length + 1
  view.dispatch({
    changes: { from: firstLine.from, to: below.to, insert: replacement },
    selection: { anchor: sel.anchor + shift, head: sel.head + shift },
    scrollIntoView: true,
    userEvent: 'move.line',
  })
  return true
}

/** JetBrains `Shift+Enter`: Start new indented line below without splitting current line. */
export function startNewLineBelow(view, readOnly = false) {
  if (readOnly) return false
  const { state } = view
  const line = state.doc.lineAt(state.selection.main.head)
  const baseIndent = (/^\s*/.exec(line.text) ?? [''])[0]
  const opensBlock = /[{(:\[]\s*$/.test(line.text.trim())
  const indent = opensBlock ? `${baseIndent}  ` : baseIndent
  const insert = `\n${indent}`
  const caret = line.to + insert.length
  view.dispatch({
    changes: { from: line.to, to: line.to, insert },
    selection: { anchor: caret },
    scrollIntoView: true,
    userEvent: 'input.newline',
  })
  return true
}

/** Determine comment tokens for `path`. */
export function commentSpecForPath(path) {
  const lower = String(path ?? '').toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot < 0 ? '' : lower.slice(dot)
  switch (ext) {
    case '.py': case '.pyw': case '.pyi':
    case '.yml': case '.yaml': case '.toml':
    case '.sh': case '.bash': case '.zsh': case '.ps1':
      return { line: '#' }
    case '.sql':
      return { line: '--' }
    case '.css': case '.scss': case '.less':
      return { blockStart: '/*', blockEnd: '*/' }
    case '.html': case '.htm': case '.xml': case '.svg': case '.md': case '.markdown':
      return { blockStart: '<!--', blockEnd: '-->' }
    default:
      return { line: '//' }
  }
}

/** `Ctrl+/`: Toggle line or block comment across the selected line(s). */
export function toggleLineComment(view, path = '', readOnly = false) {
  if (readOnly) return false
  const spec = commentSpecForPath(path)
  const { state } = view
  const sel = state.selection.main
  const firstLine = state.doc.lineAt(sel.from)
  const rawLast = state.doc.lineAt(sel.to)
  const lastLine = sel.to > sel.from && sel.to === rawLast.from && rawLast.number > firstLine.number
    ? state.doc.line(rawLast.number - 1)
    : rawLast

  const lines = []
  for (let n = firstLine.number; n <= lastLine.number; n += 1) {
    lines.push(state.doc.line(n))
  }
  const nonEmpty = lines.filter(l => l.text.trim() !== '')
  if (nonEmpty.length === 0) return true

  if (spec.line !== undefined) {
    const token = spec.line
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const lineRe = new RegExp(`^(\\s*)${escaped} ?`)
    const allCommented = nonEmpty.every(l => lineRe.test(l.text))
    const minIndent = Math.min(...nonEmpty.map(l => (/^\s*/.exec(l.text) ?? [''])[0].length))
    const changes = []
    for (const l of lines) {
      if (l.text.trim() === '') continue
      if (allCommented) {
        const m = lineRe.exec(l.text)
        if (m) {
          const removeLen = m[0].length - m[1].length
          changes.push({ from: l.from + m[1].length, to: l.from + m[1].length + removeLen, insert: '' })
        }
      } else {
        changes.push({ from: l.from + minIndent, to: l.from + minIndent, insert: `${token} ` })
      }
    }
    if (changes.length > 0) {
      view.dispatch({ changes, userEvent: 'input.comment' })
    }
    return true
  }

  // Block-comment wrapper per line or selection
  const { blockStart, blockEnd } = spec
  const blockText = state.sliceDoc(firstLine.from, lastLine.to)
  const trimmed = blockText.trim()
  if (trimmed.startsWith(blockStart) && trimmed.endsWith(blockEnd)) {
    const sIdx = blockText.indexOf(blockStart)
    const eIdx = blockText.lastIndexOf(blockEnd)
    const inner = blockText.slice(0, sIdx)
      + blockText.slice(sIdx + blockStart.length, eIdx).replace(/^ /, '').replace(/ $/, '')
      + blockText.slice(eIdx + blockEnd.length)
    view.dispatch({
      changes: { from: firstLine.from, to: lastLine.to, insert: inner },
      userEvent: 'input.comment',
    })
  } else {
    view.dispatch({
      changes: { from: firstLine.from, to: lastLine.to, insert: `${blockStart} ${blockText} ${blockEnd}` },
      userEvent: 'input.comment',
    })
  }
  return true
}
