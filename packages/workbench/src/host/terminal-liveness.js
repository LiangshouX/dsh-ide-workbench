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
/** Bound of the input queue kept while a write is in flight or stalled. */
export const PTY_WRITE_QUEUE_MAX_BYTES = 64 * 1024
export const PTY_WRITE_QUEUE_MAX_FRAMES = 256

/**
 * Serialize writes to one PTY with a deadline per write.
 *
 * A write that never settles used to block every later write behind it,
 * silently: the chain was `writeChain.then(() => handle.write(data)).catch(() => {})`.
 *
 * The writer keeps one write in flight at a time. When a write outlives its
 * deadline the writer enters the stalled state:
 *
 *   - `onStall` fires once for the whole stall episode;
 *   - later input is queued (bounded) instead of being written concurrently,
 *     so a slow PTY still receives bytes in the original order;
 *   - if the in-flight write later resolves, `onResumed` fires once and the
 *     queue is drained in order;
 *   - if it rejects, `onError` reports the failure; the queue continues with
 *     the next write (a later success ends the stall episode through
 *     `onResumed`).
 *
 * A write that never settles and never rejects is recovered by the session
 * layer (the "Restart terminal" path), not by dropping bytes on the floor.
 *
 * @param {{ write: (data: string) => Promise<unknown>|unknown }} handle the PTY handle
 * @param {object} [options]
 * @param {number} [options.timeoutMs] the deadline of one write
 * @param {(message: string) => void} [options.onStall] called once when a stall episode starts
 * @param {() => void} [options.onResumed] called when a write settles after a stall
 * @param {(message: string) => void} [options.onError] called when a write rejects
 * @param {(message: string) => void} [options.onOverflow] called when the queue drops input
 * @param {number} [options.maxQueueBytes]
 * @param {number} [options.maxQueueFrames]
 * @param {typeof setTimeout} [options.setTimeout] timer injection (tests)
 * @param {typeof clearTimeout} [options.clearTimeout] timer injection (tests)
 * @returns {{ write: (data: string) => Promise<boolean>, dispose: () => void }}
 */
export function createPtyWriter(handle, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : PTY_WRITE_TIMEOUT_MS
  const maxQueueBytes = Number.isFinite(options.maxQueueBytes) && options.maxQueueBytes > 0
    ? options.maxQueueBytes
    : PTY_WRITE_QUEUE_MAX_BYTES
  const maxQueueFrames = Number.isFinite(options.maxQueueFrames) && options.maxQueueFrames > 0
    ? options.maxQueueFrames
    : PTY_WRITE_QUEUE_MAX_FRAMES
  const setTimer = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimeout ?? (timer => clearTimeout(timer))
  const onStall = typeof options.onStall === 'function' ? options.onStall : () => {}
  const onResumed = typeof options.onResumed === 'function' ? options.onResumed : () => {}
  const onError = typeof options.onError === 'function' ? options.onError : () => {}
  const onOverflow = typeof options.onOverflow === 'function' ? options.onOverflow : () => {}

  let disposed = false
  let inflight = null
  let stallEpisode = false
  let overflowNotified = false
  let queuedBytes = 0
  const queue = []

  const byteLength = (data) => Buffer.byteLength(data, 'utf8')

  const failQueued = () => {
    for (const item of queue.splice(0, queue.length)) item.resolve(false)
    queuedBytes = 0
    if (inflight !== null) {
      const current = inflight
      inflight = null
      if (current.timer !== null) { clearTimer(current.timer); current.timer = null }
      current.resolve(false)
    }
  }

  const finishStallIfNeeded = () => {
    if (!stallEpisode) return
    stallEpisode = false
    onResumed()
  }

  const begin = (item) => {
    inflight = item
    item.timer = setTimer(() => {
      if (inflight !== item) return
      item.timer = null
      item.stalled = true
      if (!stallEpisode) {
        stallEpisode = true
        onStall(`terminal write stalled after ${timeoutMs}ms`)
      }
    }, timeoutMs)
    item.timer?.unref?.()
    let pending
    try {
      pending = Promise.resolve(handle.write(item.data))
    } catch (error) {
      pending = Promise.reject(error)
    }
    pending.then(() => {
      if (item.timer !== null) { clearTimer(item.timer); item.timer = null }
      if (inflight === item) inflight = null
      if (disposed) { item.resolve(false); return }
      item.resolve(true)
      finishStallIfNeeded()
      drain()
    }, (error) => {
      if (item.timer !== null) { clearTimer(item.timer); item.timer = null }
      if (inflight === item) inflight = null
      if (disposed) { item.resolve(false); return }
      item.resolve(false)
      onError(error instanceof Error ? error.message : String(error))
      // Leave the stall episode open until a write actually succeeds.
      drain()
    })
  }

  const drain = () => {
    if (disposed || inflight !== null) return
    if (queue.length === 0) {
      overflowNotified = false
      return
    }
    const item = queue.shift()
    queuedBytes -= item.bytes
    begin(item)
  }

  /**
   * Queue one write. The returned promise resolves true when the write
   * settled successfully and false when it was rejected, dropped or the
   * writer was disposed. A stalled write stays pending until the handle
   * settles it: dropping it would let a later write overtake it.
   *
   * @param {string} data the input to write
   * @returns {Promise<boolean>} whether the write succeeded
   */
  const write = (data) => {
    if (disposed) return Promise.resolve(false)
    if (typeof data !== 'string' || data === '') return Promise.resolve(false)
    const bytes = byteLength(data)
    if (inflight === null && queue.length === 0) {
      return new Promise((resolve) => {
        const item = { data, bytes, resolve, timer: null, stalled: false }
        begin(item)
      })
    }
    if (queue.length >= maxQueueFrames || queuedBytes + bytes > maxQueueBytes) {
      if (!overflowNotified) {
        overflowNotified = true
        onOverflow(`terminal input queue full (${maxQueueBytes} bytes / ${maxQueueFrames} frames); dropped ${bytes} bytes`)
      }
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      queue.push({ data, bytes, resolve, timer: null, stalled: false })
      queuedBytes += bytes
    })
  }

  return {
    write,
    dispose() {
      if (disposed) return
      disposed = true
      failQueued()
    },
  }
}
