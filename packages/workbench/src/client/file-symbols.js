/**
 * Zero-overhead document symbol extractor (`Ctrl+F12` File Structure) &
 * `Compare with Clipboard` unified diff generator.
 *
 * Uses CodeMirror's incremental `@lezer/*` syntaxTree when an EditorState is
 * mounted, and falls back seamlessly to a fast language-aware lexical outline
 * scanner so `Ctrl+F12` responds in < 2 ms for any file without starting LSP.
 */
import { syntaxTree } from '@codemirror/language'

function readIdentifierFromLine(lineText) {
  if (typeof lineText !== 'string' || lineText.length === 0 || lineText.length > 300) return ''
  const m = /(?:class|interface|type|enum|function|def|func|fn|struct|trait)\s*\*?\s+([A-Za-z_$][\w$]*)/.exec(lineText)
  if (m) return m[1]
  const m2 = /^\s*(?:export\s+)?(?:const|let|var|async|public|private|protected|static|get|set)?\s*([A-Za-z_$][\w$]*)\s*(?:=|\(|:)/.exec(lineText)
  return m2 ? m2[1] : ''
}

/**
 * Extract hierarchical file structure symbols from a live CodeMirror `EditorState`
 * (or plain text + file path when no syntax tree is loaded yet).
 *
 * @param {string} text
 * @param {string} path
 * @param {import('@codemirror/state').EditorState | null} [editorState]
 * @returns {Array<{ id: string, name: string, kind: string, line: number, col: number, depth: number, detail?: string }>}
 */
export function extractFileSymbols(text, path = '', editorState = null) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return []
  const lower = String(path ?? '').toLowerCase()
  const symbols = []
  const seen = new Set()

  const pushSymbol = (name, kind, line, col = 1, depth = 0, detail = '') => {
    const clean = String(name ?? '').trim()
    if (clean === '' || ['if', 'for', 'while', 'switch', 'catch', 'return'].includes(clean)) return
    const key = `${line}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    symbols.push({
      id: `${line}:${col}:${clean}`,
      name: clean,
      kind,
      line,
      col,
      depth,
      detail,
    })
  }

  // 1. Markdown headings
  if (/\.(?:md|markdown|mdx)$/.test(lower)) {
    const lines = raw.split(/\r?\n/)
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (/^\s*```/.test(line)) { inFence = !inFence; continue }
      if (inFence) continue
      const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
      if (m) {
        pushSymbol(m[2], 'heading', i + 1, 1, Math.max(0, m[1].length - 1), `H${m[1].length}`)
      }
    }
    return symbols
  }

  // 2. JSON top-level & second-level keys
  if (/\.jsonc?$/.test(lower)) {
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(\s{0,4})"([^"]+)"\s*:/.exec(lines[i])
      if (m) {
        const depth = m[1].length >= 3 ? 1 : 0
        pushSymbol(m[2], 'property', i + 1, m[1].length + 2, depth)
      }
    }
    return symbols
  }

  // 3. Lezer AST walk when available
  if (editorState !== null && editorState !== undefined) {
    const tree = syntaxTree(editorState)
    if (tree && tree.length > 0) {
      const classStack = []
      tree.iterate({
        enter(node) {
          while (classStack.length > 0 && node.from >= classStack[classStack.length - 1]) {
            classStack.pop()
          }
          const depth = classStack.length
          const typeName = node.name
          if (
            typeName === 'ClassDeclaration'
            || typeName === 'InterfaceDeclaration'
            || typeName === 'TypeAliasDeclaration'
            || typeName === 'EnumDeclaration'
            || typeName === 'StructItem'
            || typeName === 'TraitItem'
            || typeName === 'ImplItem'
          ) {
            const lineObj = editorState.doc.lineAt(node.from)
            const idNode = node.node.getChild('VariableDefinition') || node.node.getChild('TypeDefinition') || node.node.getChild('TypeName')
            const name = idNode ? editorState.sliceDoc(idNode.from, idNode.to) : readIdentifierFromLine(lineObj.text)
            const kind = typeName.startsWith('Interface') || typeName.startsWith('Trait')
              ? 'interface'
              : (typeName.startsWith('Type') ? 'type' : (typeName.startsWith('Enum') ? 'enum' : 'class'))
            pushSymbol(name, kind, lineObj.number, (node.from - lineObj.from) + 1, depth)
            classStack.push(node.to)
            return
          }
          if (
            typeName === 'FunctionDeclaration'
            || typeName === 'FunctionDefinition'
            || typeName === 'FunctionItem'
            || typeName === 'MethodDeclaration'
            || typeName === 'PropertyDeclaration'
          ) {
            const lineObj = editorState.doc.lineAt(node.from)
            const idNode = node.node.getChild('VariableDefinition') || node.node.getChild('PropertyDefinition') || node.node.getChild('PropertyName')
            const name = idNode ? editorState.sliceDoc(idNode.from, idNode.to) : readIdentifierFromLine(lineObj.text)
            const kind = typeName.startsWith('Property') ? 'property' : (depth > 0 || typeName.startsWith('Method') ? 'method' : 'function')
            pushSymbol(name, kind, lineObj.number, (node.from - lineObj.from) + 1, depth)
          } else if (typeName === 'RuleSet' && /\.(?:css|scss|less)$/.test(lower)) {
            const lineObj = editorState.doc.lineAt(node.from)
            const head = lineObj.text.split('{')[0].trim()
            if (head) pushSymbol(head, 'property', lineObj.number, 1, 0)
          }
        },
      })
    }
  }

  // 4. Lexical augmentation / fallback (catches `export const Foo = ...`, arrow components, or files before Lezer loads)
  const lines = raw.split(/\r?\n/)
  const isPython = /\.py[iw]?$/.test(lower)
  const isCss = /\.(?:css|scss|less)$/.test(lower)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.length > 240 || line.trim() === '') continue
    if (isCss) {
      const m = /^([.#@A-Za-z][^{;]{1,80})\{\s*$/.exec(line.trim())
      if (m) pushSymbol(m[1].trim(), 'property', i + 1, 1, 0)
      continue
    }
    if (isPython) {
      const cm = /^(\s*)class\s+([A-Za-z_]\w*)/.exec(line)
      if (cm) { pushSymbol(cm[2], 'class', i + 1, cm[1].length + 1, cm[1].length > 0 ? 1 : 0); continue }
      const dm = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line)
      if (dm) { pushSymbol(dm[2], dm[1].length > 0 ? 'method' : 'function', i + 1, dm[1].length + 1, dm[1].length > 0 ? 1 : 0); continue }
      continue
    }
    let m = /^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (m) { pushSymbol(m[2], 'class', i + 1, m[1].length + 1, 0); continue }
    m = /^(\s*)(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (m) { pushSymbol(m[2], 'interface', i + 1, m[1].length + 1, 0); continue }
    m = /^(\s*)(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<|=|\s+struct\b|\s+interface\b)/.exec(line)
    if (m) { pushSymbol(m[2], 'type', i + 1, m[1].length + 1, 0); continue }
    m = /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?|func\s+(?:\([^)]+\)\s*)?|pub\s+(?:async\s+)?fn|fn)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (m) { pushSymbol(m[2], m[1].length >= 2 ? 'method' : 'function', i + 1, m[1].length + 1, m[1].length >= 2 ? 1 : 0); continue }
    m = /^(\s*)(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:React\.(?:memo|forwardRef)\(|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/.exec(line)
    if (m) { pushSymbol(m[2], 'function', i + 1, m[1].length + 1, m[1].length >= 2 ? 1 : 0); continue }
    m = /^export\s+const\s+([A-Z0-9_]{2,}|[A-Za-z_$][\w$]*)\s*=/.exec(line)
    if (m) { pushSymbol(m[1], 'variable', i + 1, 1, 0); continue }
  }

  symbols.sort((a, b) => a.line - b.line || a.col - b.col)
  return symbols
}

/** Short JetBrains-style symbol badge letter (`C`, `f`, `m`, `I`, `T`, `v`, `p`, `#`). */
export function symbolBadgeOf(kind) {
  switch (kind) {
    case 'class': return 'C'
    case 'interface': return 'I'
    case 'type': return 'T'
    case 'enum': return 'E'
    case 'method': return 'm'
    case 'function': return 'f'
    case 'property': return 'p'
    case 'heading': return '#'
    default: return 'v'
  }
}

/**
 * Generate a unified diff patch comparing `leftText` (file or selection) against
 * `rightText` (system clipboard) so `DiffView` can render `Compare with Clipboard`
 * with full side-by-side / word-level diff & `F7` hunk navigation.
 *
 * @param {string} leftName
 * @param {string} leftText
 * @param {string} rightText
 * @returns {string}
 */
export function buildClipboardUnifiedDiff(leftName, leftText, rightText) {
  const a = String(leftText ?? '').replace(/\r\n/g, '\n').split('\n')
  const b = String(rightText ?? '').replace(/\r\n/g, '\n').split('\n')
  if (a.length === b.length && a.every((line, idx) => line === b[idx])) return ''

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < (a.length - prefix)
    && suffix < (b.length - prefix)
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const ctxBefore = Math.max(0, prefix - 3)
  const aEnd = Math.min(a.length, a.length - suffix + 3)
  const bEnd = Math.min(b.length, b.length - suffix + 3)

  const lines = [
    `--- a/${leftName}`,
    '+++ b/Clipboard',
  ]

  const aSlice = a.slice(ctxBefore, aEnd)
  const bSlice = b.slice(ctxBefore, bEnd)
  const cells = (aSlice.length + 1) * (bSlice.length + 1)

  const body = []
  if (cells <= 360000) {
    const n = aSlice.length
    const m = bSlice.length
    const w = m + 1
    const dp = new Int32Array((n + 1) * w)
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i * w + j] = aSlice[i] === bSlice[j]
          ? dp[(i + 1) * w + (j + 1)] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)])
      }
    }
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && aSlice[i] === bSlice[j]) {
        body.push(` ${aSlice[i]}`)
        i += 1
        j += 1
      } else if (i < n && (j === m || dp[(i + 1) * w + j] >= dp[i * w + (j + 1)])) {
        body.push(`-${aSlice[i]}`)
        i += 1
      } else {
        body.push(`+${bSlice[j]}`)
        j += 1
      }
    }
  } else {
    for (const l of aSlice) body.push(`-${l}`)
    for (const l of bSlice) body.push(`+${l}`)
  }

  lines.push(`@@ -${ctxBefore + 1},${aSlice.length} +${ctxBefore + 1},${bSlice.length} @@`)
  lines.push(...body)
  return `${lines.join('\n')}\n`
}
