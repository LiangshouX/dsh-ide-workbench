/**
 * Path comparison for the code intelligence plugin.
 *
 * The language server manager keys its live sessions by a normalized path
 * (see `rootKey` in `lsp.js`), so a second spelling of the same folder has to
 * be recognized as the same folder - otherwise one project would be indexed
 * twice under two names.
 *
 * It is a COPY of the helper of the IDE workbench (PRD-v6 CUT-02): the two
 * plugins must not depend on each other, so the few lines are duplicated on
 * purpose.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'

/**
 * The comparison key of one Windows path.
 *
 * @param {string} value
 * @returns {string}
 */
export function windowsKey(value) {
  return value.replace(/\\/g, '/').toLowerCase()
}

/**
 * Expand Windows 8.3 short-name path segments (e.g. `RUNNER~1` -> `runneradmin`)
 * without following symbolic links or NTFS junctions.
 *
 * @param {string} input
 * @returns {string}
 */
export function expandWin32ShortPath(input) {
  if (process.platform !== 'win32' || typeof input !== 'string' || !input.includes('~')) {
    return input
  }
  const resolved = resolve(input)
  if (!resolved.includes('~')) return resolved
  const { root } = parse(resolved)
  if (!root) return resolved
  const parts = resolved.slice(root.length).split(sep).filter(Boolean)
  let acc = root
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]
    const next = join(acc, seg)
    if (!seg.includes('~')) {
      acc = next
      continue
    }
    try {
      const info = lstatSync(next)
      if (!info.isSymbolicLink()) {
        const real = realpathSync.native(next)
        if (windowsKey(dirname(real)) === windowsKey(acc)) {
          acc = join(acc, basename(real))
          continue
        }
      }
    } catch {
      return join(next, ...parts.slice(i + 1))
    }
    acc = next
  }
  return acc
}

/**
 * Compare two absolute paths for identity.
 *
 * Windows paths are case-insensitive, accept both separators, and may mix
 * DOS 8.3 short names (`RUNNER~1`) with canonical long names (`runneradmin`).
 *
 * Everywhere else the comparison stays exact.
 * @param {string} left
 * @param {string} right
 * @returns {boolean} whether the two paths name the same folder
 */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  if (process.platform === 'win32') {
    if (windowsKey(left) === windowsKey(right)) return true
    if (left.includes('~') || right.includes('~')) {
      return windowsKey(expandWin32ShortPath(left)) === windowsKey(expandWin32ShortPath(right))
    }
    return false
  }
  return left === right
}
