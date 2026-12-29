/**
 * Native DeepSeek Harness (DSH) model-callable tool registration for
 * pull-based AI Code Review and Commit Message Digestion.
 *
 * Dynamically resolves `@deepseek-ai/dsh-tools` when running inside DSH Host
 * (`0.1.x` / `0.2.x` / `0.3.x`) while degrading cleanly to a no-op or plain
 * mock registration in standalone Node test runners where the DSH host runtime
 * packages are absent.
 */
import { queryReviewSnapshot } from './review-snapshot.js'

export const REVIEW_TOOL_NAME = 'ide_workbench_review'

let cachedDefineTool = null
const dshToolsPreload = import('@deepseek-ai/dsh-tools')
  .then((mod) => {
    if (typeof mod?.defineTool === 'function') cachedDefineTool = mod.defineTool
    return cachedDefineTool
  })
  .catch(() => null)

/** Normalize optional string args (`""` -> `undefined`, matching LLM tool-call quirks). */
function optionalText(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Normalize optional positive/non-negative integer args. */
function optionalInt(value, min = 0) {
  if (value === undefined || value === null || value === '') return undefined
  const num = Number(value)
  if (!Number.isFinite(num)) return undefined
  const intVal = Math.trunc(num)
  return intVal >= min ? intVal : undefined
}

/**
 * Build the `ide_workbench_review` tool specification.
 *
 * @param {import('./review-snapshot.js').ReviewSnapshotStore} snapshotStore
 * @param {(spec: any) => any} defineToolFn
 */
export function buildReviewToolDefinition(snapshotStore, defineToolFn = spec => spec) {
  return defineToolFn({
    name: REVIEW_TOOL_NAME,
    description:
      'Read structured, boilerplate-stripped, line-numbered Git diff snapshots prepared by the IDE Workbench for AI Code Review or Commit Message generation. '
      + 'Actions: "overview" (list semantic groups, file stats, active diagnostics, and excluded build/lock files), '
      + '"group" (fetch compact line-numbered hunks for a 1-based semantic groupId; concurrency-safe for parallel group calls), '
      + '"file" (paginate hunks of a large file via path, hunkOffset, hunkLimit), '
      + 'or "commit_digest" (fetch a bounded whole-commit summary across all changed files and symbols).',
    parameters: {
      snapshotId: {
        type: 'string',
        description: 'Snapshot ID from the user prompt (e.g. "rv-7c4e1a"), or "latest" to use the most recent IDE snapshot.',
      },
      action: {
        type: 'string',
        description: 'Query mode: "overview", "group", "file", or "commit_digest".',
      },
      groupId: {
        type: 'integer',
        description: '1-based semantic review group index when action is "group".',
      },
      path: {
        type: 'string',
        description: 'Relative file path when action is "file".',
      },
      hunkOffset: {
        type: 'integer',
        description: '0-based starting hunk index when paginating a large file (action="file").',
      },
      hunkLimit: {
        type: 'integer',
        description: 'Maximum number of hunks to return for action="file" (default 20, max 50).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: String(result ?? '') }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const safeArgs = args && typeof args === 'object' ? args : {}
      const rootHint = optionalText(exec?.agent?.session?.header?.cwd) ?? ''
      try {
        return queryReviewSnapshot(snapshotStore, {
          snapshotId: optionalText(safeArgs.snapshotId),
          action: optionalText(safeArgs.action),
          groupId: optionalInt(safeArgs.groupId, 1),
          path: optionalText(safeArgs.path),
          hunkOffset: optionalInt(safeArgs.hunkOffset, 0),
          hunkLimit: optionalInt(safeArgs.hunkLimit, 1),
          rootHint,
        })
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? `[${error.code}] ` : ''
        const msg = error instanceof Error ? error.message : String(error)
        return `IDE Review Tool Error ${code}${msg}`
      }
    },
  })
}

/**
 * Mount `ide_workbench_review` onto Cordis `ctx` whenever the optional `tools`
 * service is available.
 *
 * @param {any} ctx Cordis host context
 * @param {import('./review-snapshot.js').ReviewSnapshotStore} snapshotStore
 * @param {{ defineTool?: (spec: any) => any }} [options]
 * @returns {{ isAvailable: () => boolean, dispose: () => void }}
 */
export function mountReviewTools(ctx, snapshotStore, options = {}) {
  let activeCount = 0
  let rootDisposed = false
  const disposers = new Set()

  const attachToToolsService = (targetCtx, toolsService) => {
    if (rootDisposed || !toolsService || typeof toolsService.register !== 'function') return () => {}
    let localDisposed = false
    let unregister = null
    let counted = false

    const registerNow = (defineFn) => {
      if (rootDisposed || localDisposed) return
      try {
        const def = buildReviewToolDefinition(snapshotStore, defineFn)
        const handle = toolsService.register(def)
        if (typeof handle === 'function') unregister = handle
        else if (handle && typeof handle.dispose === 'function') unregister = () => handle.dispose()
        activeCount += 1
        counted = true
      } catch (error) {
        targetCtx?.logger?.warn?.(
          'dsh-ide-workbench: failed to register %s tool: %s',
          REVIEW_TOOL_NAME,
          error instanceof Error ? error.message : String(error),
        )
      }
    }

    const immediateDefine = options.defineTool ?? cachedDefineTool
    if (typeof immediateDefine === 'function') {
      registerNow(immediateDefine)
    } else {
      void dshToolsPreload.then((loaded) => {
        registerNow(loaded ?? (spec => spec))
      })
    }

    const cleanup = () => {
      if (localDisposed) return
      localDisposed = true
      if (counted) {
        counted = false
        activeCount = Math.max(0, activeCount - 1)
      }
      const fn = unregister
      unregister = null
      try { fn?.() } catch { /* ignore teardown race */ }
      disposers.delete(cleanup)
    }
    disposers.add(cleanup)
    if (typeof targetCtx?.effect === 'function') {
      targetCtx.effect(() => cleanup, 'dsh-ide-workbench: review tool')
    }
    return cleanup
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['tools'], (innerCtx) => {
      const svc = innerCtx?.tools ?? innerCtx?.get?.('tools')
      attachToToolsService(innerCtx, svc)
    })
  } else {
    const directTools = ctx?.tools ?? ctx?.get?.('tools')
    if (directTools && typeof directTools.register === 'function') {
      attachToToolsService(ctx, directTools)
    }
  }

  return {
    isAvailable: () => !rootDisposed && activeCount > 0,
    dispose: () => {
      rootDisposed = true
      for (const fn of [...disposers]) fn()
      disposers.clear()
      activeCount = 0
    },
  }
}
