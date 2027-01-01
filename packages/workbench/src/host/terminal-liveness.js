/**
 * Liveness helpers for terminal sessions.
 *
 * The status dot of a terminal tab only ever meant "the browser socket is
 * open". A PTY can stop accepting input while its output stream still looks
 * healthy, so every layer of the input path needs its own deadline and its
 * own way of saying "this write did not finish".
 */

/** A PTY write that has not settled after this long is considered stalled. */
export const PTY_WRITE_TIMEOUT_MS = 5000

/**
 * Serialize writes to one PTY with a deadline per write.
 *
 * A write that never settles used to block every later write behind it,
 * silently: the chain was `writeChain.then(() => handle.write(data)).catch(() => {})`.
 * Here each write races the next one, but any write that times out is
 * abandoned and the chain is released, so later input is never queued behind
 * a promise that will never resolve. Failures and timeouts are reported
 * through callbacks - nothing is swallowed.
 *
 * @param {{ write: (data: string) => Promise<unknown>|unknown }} handle the PTY handle
 * @param {object} [options]
 * @param {number} [options.timeoutMs] the deadline of one write
 * @param {(message: string) => void} [options.onStall] called when a write times out
 * @param {(message: string) => void} [options.onError] called when a write rejects
 * @param {typeof setTimeout} [options.setTimeout] timer injection (tests)
 * @param {typeof clearTimeout} [options.clearTimeout] timer injection (tests)
 * @returns {{ write: (data: string) => Promise<boolean>, dispose: () => void }}
 */
export function createPtyWriter(handle, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : PTY_WRITE_TIMEOUT_MS
  const setTimer = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimeout ?? (timer => clearTimeout(timer))
  const onStall = typeof options.onStall === 'function' ? options.onStall : () => {}
  const onError = typeof options.onError === 'function' ? options.onError : () => {}
  let tail = Promise.resolve(true)
  let disposed = false

  /**
   * Queue one write. The returned promise never rejects: it resolves false
   * when the write was abandoned or failed (the callbacks carry the reason).
   * @param {string} data the input to write
   * @returns {Promise<boolean>} whether the write settled successfully
   */
  const write = (data) => {
    if (disposed) return Promise.resolve(false)
    const task = tail.then(() => new Promise((resolve) => {
      let settled = false
      const timer = setTimer(() => {
        if (settled) return
        settled = true
        // Release the chain: later writes start fresh instead of waiting for
        // a write that may never resolve.
        onStall(`terminal write stalled after ${timeoutMs}ms`)
        resolve(false)
      }, timeoutMs)
      timer?.unref?.()
      let pending
      try {
        pending = Promise.resolve(handle.write(data))
      } catch (error) {
        pending = Promise.reject(error)
      }
      pending.then(() => {
        if (settled) return
        settled = true
        clearTimer(timer)
        resolve(true)
      }, (error) => {
        if (settled) return
        settled = true
        clearTimer(timer)
        onError(error instanceof Error ? error.message : String(error))
        resolve(false)
      })
    }))
    tail = task
    return task
  }

  return {
    write,
    dispose() {
      disposed = true
    },
  }
}
