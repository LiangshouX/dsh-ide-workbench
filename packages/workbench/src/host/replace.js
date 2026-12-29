/**
 * Project-wide Replace in Files (`fs.replace`).
 *
 * Uses `searchFiles` to locate candidate files inside the workspace fence,
 * verifies every target through `resolveRealInside` (blocking symlink / NTFS
 * junction escapes), skips binary or non-lossless legacy encodings, preserves
 * original encoding (UTF-8 / BOM / UTF-16LE / UTF-16BE) and CRLF/LF line
 * endings, and supports both `dryRun` preview and atomic write execution.
 */
import { buildPattern, searchFiles } from './search.js'
import { readFileForPreview, resolveRealInside, writeFileText } from './workspace.js'
import { ApiError } from './wire.js'

/** Maximum number of files modified in one batch replace operation. */
export const MAX_REPLACE_FILES = 500

/**
 * Replace all matches of `pattern` in `content` while preserving each line's
 * original `\r\n` or `\n` terminator when operating line-by-line, or across
 * lines while keeping the file's dominant line ending intact.
 *
 * For literal searches (`regexp !== true`), `$` in `replacement` is treated
 * literally (never as `$1` / `$&` special replacement patterns); for regular
 * expressions (`regexp === true`), standard JS capture-group `$1` syntax works.
 *
 * @param {string} content
 * @param {string} query
 * @param {string} replacement
 * @param {{ caseSensitive?: boolean, wholeWord?: boolean, regexp?: boolean }} options
 * @returns {{ nextContent: string, count: number }}
 */
export function applyTextReplacement(content, query, replacement, options = {}) {
  if (typeof content !== 'string' || content === '' || typeof query !== 'string' || query === '') {
    return { nextContent: content, count: 0 }
  }
  const basePattern = buildPattern(query, options)
  const flags = basePattern.flags.includes('g') ? basePattern.flags : `${basePattern.flags}g`
  const globalPattern = new RegExp(basePattern.source, flags)
  const hasCrlf = content.includes('\r\n')
  const normalized = hasCrlf ? content.replace(/\r\n/g, '\n') : content
  const normalizedReplacement = String(replacement ?? '').replace(/\r\n/g, '\n')

  let count = 0
  let replaced
  if (options.regexp === true) {
    replaced = normalized.replace(globalPattern, (...args) => {
      const match = args[0]
      if (match === '') return ''
      count += 1
      // Let native String#replace expand $1, $&, $<name> on this single match
      return match.replace(new RegExp(basePattern.source, basePattern.flags.replace(/g/g, '')), normalizedReplacement)
    })
  } else {
    replaced = normalized.replace(globalPattern, (match) => {
      if (match === '') return ''
      count += 1
      return normalizedReplacement
    })
  }

  if (count === 0) return { nextContent: content, count: 0 }
  const nextContent = hasCrlf ? replaced.replace(/\n/g, '\r\n') : replaced
  return { nextContent, count }
}

/**
 * Execute (or dry-run) a project-wide search & replace across workspace files.
 *
 * @param {{ root: string, workspaceRoot: string, prefix?: string, subPrefix?: string, isRepo?: boolean, gitPath?: string }} env
 * @param {{
 *   query: string,
 *   replacement: string,
 *   caseSensitive?: boolean,
 *   wholeWord?: boolean,
 *   regexp?: boolean,
 *   include?: string[],
 *   exclude?: string[],
 *   paths?: string[],
 *   dryRun?: boolean,
 *   signal?: AbortSignal,
 * }} options
 */
export async function replaceInFiles(env, options = {}) {
  const query = typeof options.query === 'string' ? options.query : ''
  if (query === '') throw new ApiError('bad-request', 'replace query must not be empty', 400)
  const replacement = typeof options.replacement === 'string' ? options.replacement : ''
  const dryRun = options.dryRun === true
  const workspaceRoot = env.workspaceRoot ?? env.root

  // Validate regex early before touching files.
  buildPattern(query, options)

  let candidatePaths
  if (Array.isArray(options.paths) && options.paths.length > 0) {
    candidatePaths = [...new Set(options.paths.filter(p => typeof p === 'string' && p.trim() !== ''))]
  } else {
    const found = await searchFiles(env, {
      query,
      caseSensitive: options.caseSensitive === true,
      wholeWord: options.wholeWord === true,
      regexp: options.regexp === true,
      include: options.include,
      exclude: options.exclude,
      maxResults: 2000,
      signal: options.signal,
    })
    candidatePaths = (found.files ?? []).map(file => file.path)
  }

  if (candidatePaths.length > MAX_REPLACE_FILES) {
    throw new ApiError(
      'too-many-files',
      `replace spans ${candidatePaths.length} files (limit ${MAX_REPLACE_FILES}); narrow the filter first`,
      413,
    )
  }

  const updatedFiles = []
  const skippedFiles = []
  let totalReplacements = 0

  for (const relPath of candidatePaths) {
    if (options.signal?.aborted === true) break
    let absolute
    try {
      absolute = await resolveRealInside(workspaceRoot, relPath, { followLeaf: false })
    } catch {
      skippedFiles.push({ path: relPath, reason: 'outside-workspace' })
      continue
    }
    let preview
    try {
      preview = await readFileForPreview(workspaceRoot, absolute)
    } catch {
      skippedFiles.push({ path: relPath, reason: 'unreadable' })
      continue
    }
    if (preview.kind !== 'text' || preview.truncated === true || preview.readOnly === true) {
      skippedFiles.push({ path: relPath, reason: preview.readOnly === true ? 'unsupported-encoding' : 'non-editable' })
      continue
    }
    const { nextContent, count } = applyTextReplacement(preview.content ?? '', query, replacement, options)
    if (count === 0 || nextContent === preview.content) continue

    if (!dryRun) {
      await writeFileText(workspaceRoot, absolute, nextContent, preview.encoding ?? 'utf-8', {
        expectedMtimeMs: preview.mtimeMs,
      })
    }
    totalReplacements += count
    updatedFiles.push({ path: preview.path ?? relPath, replacements: count })
  }

  return {
    dryRun,
    filesChanged: updatedFiles.length,
    replacements: totalReplacements,
    updatedFiles,
    skippedFiles,
  }
}
