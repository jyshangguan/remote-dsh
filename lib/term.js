/**
 * One interactive SSH terminal per open request (the 「终端」 button).
 *
 * Security model: the connection comes from lib/openssh.js connectClient()
 * — the same fail-closed door the GUI session uses (ssh -G resolution,
 * known_hosts verification before the handshake, OpenSSH agent/identity
 * auth, no credentials stored). Nothing is ever executed automatically on
 * the remote: the shell channel is a plain PTY the panel user types into.
 *
 * Lifecycle: a terminal is independent of the GUI session (its own ssh2
 * connection) and survives WebSocket detaches — switching panels unmounts
 * the view, the shell keeps running here. Output is mirrored into a bounded
 * replay buffer so a returning view reattaches with recent history. Only an
 * explicit close(), SSH/channel death, or host-side disposal ends it.
 *
 * A channel 'error' is a death case, never an uncaught exception: Node throws
 * an EventEmitter 'error' that has no listener, which would take the whole host
 * process (and every other panel) down with this one terminal.
 *
 * External effects are injectable through the final `deps` argument so
 * tests run without loading ssh2.
 */

/** Clamp an integer into [min, max]. */
function clampInt(value, min, max) {
  return Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : null
}

/**
 * Open a terminal: connect SSH, then open a shell channel with a PTY.
 * @param {{ alias?: string, sshAlias?: string }} entry host picker entry
 * @param {{ cols?: number, rows?: number, log?: (message: string) => void, replayCapBytes?: number }} [opts]
 * @param {{ connectClient?: Function }} [deps]
 * @returns {Promise<object>} terminal handle (see module doc)
 */
export async function openTerminal(entry, { cols = 80, rows = 24, log = () => {}, replayCapBytes = 256 * 1024 } = {}, deps = {}) {
  const connectClient = deps.connectClient ?? (await import('./openssh.js')).connectClient
  const alias = String(entry?.alias ?? entry?.sshAlias ?? '').trim()
  const safeCols = clampInt(cols, 2, 500) ?? 80
  const safeRows = clampInt(rows, 1, 200) ?? 24

  const client = await connectClient({ sshAlias: alias })
  log('terminal ssh connection up for ' + alias)

  let shell
  try {
    shell = await new Promise((resolve, reject) => {
      client.shell({ term: 'xterm-256color', cols: safeCols, rows: safeRows }, (error, stream) => {
        if (error) reject(error)
        else resolve(stream)
      })
    })
  } catch (error) {
    // Startup failure: nothing owns this connection yet, so end it — a failed
    // open must not leave a live SSH client (and its keepalive timer) behind.
    try { client.end() } catch { /* already gone */ }
    throw error
  }

  /** Replay ring: recent output kept while no view is attached. */
  const replayChunks = []
  let replayTotal = 0
  let trimmedBytes = 0
  /** Attached views: { sendBinary(buffer), sendText(str) } — output fans out. */
  const senders = new Set()
  const exitCallbacks = new Set()
  let dead = false
  let exitInfo = null
  let pendingExit = null
  let closing = null

  /** Append to the replay ring, trimming the front past the cap. */
  const record = chunk => {
    if (dead) return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    if (buffer.length === 0) return
    replayChunks.push(buffer)
    replayTotal += buffer.length
    while (replayTotal > replayCapBytes && replayChunks.length > 0) {
      const first = replayChunks[0]
      const excess = replayTotal - replayCapBytes
      if (first.length <= excess) {
        replayChunks.shift()
        replayTotal -= first.length
        trimmedBytes += first.length
      } else {
        replayChunks[0] = first.subarray(excess)
        replayTotal -= excess
        trimmedBytes += excess
      }
    }
    for (const sender of senders) {
      try { sender.sendBinary(buffer) } catch { /* the sender owns its failures */ }
    }
  }

  const finalize = () => {
    if (dead) return
    dead = true
    exitInfo = pendingExit ?? { code: null }
    for (const callback of [...exitCallbacks]) {
      try { callback(exitInfo) } catch { /* callback owns its failures */ }
    }
    try { client.end() } catch { /* already gone */ }
  }

  shell.on('data', record)
  shell.on('exit', (code, signal) => { pendingExit = { code: code ?? null, signal: signal ?? null } })
  shell.on('close', finalize)
  shell.on('error', finalize)
  // ssh2 exposes stderr as a separate stream that can emit its own errors.
  shell.stderr?.on('error', finalize)
  client.on('close', finalize)
  client.on('error', finalize)

  return {
    alias,
    /** Whether the shell/channel is gone; dead terminals never accept input. */
    get exited() { return dead },
    /** User input from the view (keystrokes, paste — plain PTY bytes). */
    write(data) {
      if (dead || typeof shell.write !== 'function' || !shell.writable) return
      try { shell.write(data) } catch { /* channel closed mid-write */ }
    },
    /** PTY resize from the view. */
    resize(nextCols, nextRows) {
      const colsIn = clampInt(nextCols, 2, 500)
      const rowsIn = clampInt(nextRows, 1, 200)
      if (dead || colsIn === null || rowsIn === null) return
      if (typeof shell.setWindow !== 'function') return
      try { shell.setWindow(rowsIn, colsIn, 0, 0) } catch { /* channel closed */ }
    },
    /** Pause/resume the PTY stream (socket backpressure; see the ws route). */
    pause() { if (!dead && typeof shell.pause === 'function') shell.pause() },
    resume() { if (!dead && typeof shell.resume === 'function') shell.resume() },
    /**
     * Attach a view: replays the buffered output (≤16 KiB frames), then live
     * output. Input is NOT routed through the terminal — the ws route calls
     * write()/resize() from the connection's messages.
     * @returns {() => void} detach
     */
    attach(sender) {
      senders.add(sender)
      const replay = Buffer.concat(replayChunks)
      for (let offset = 0; offset < replay.length; offset += 16384) {
        try { sender.sendBinary(replay.subarray(offset, offset + 16384)) } catch { /* sender gone */ }
      }
      return () => { senders.delete(sender) }
    },
    /**
     * Subscribe to the terminal's death; fires immediately when already dead.
     * @returns {() => void} unsubscribe (the ws route drops its callback on
     * detach so reconnects cannot accumulate dead listeners)
     */
    onExit(callback) {
      if (dead) {
        try { callback(exitInfo) } catch { /* callback owns its failures */ }
        return () => { /* already fired */ }
      }
      exitCallbacks.add(callback)
      return () => { exitCallbacks.delete(callback) }
    },
    /** @returns {{ buffer: Buffer, trimmedBytes: number }} snapshot for tests. */
    replay() { return { buffer: Buffer.concat(replayChunks), trimmedBytes } },
    /** Explicit close (user quit / reclaim): end shell + client, bounded wait. */
    close() {
      if (closing !== null) return closing
      closing = new Promise(resolve => {
        if (dead) { resolve(); return }
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          finalize()
          resolve()
        }
        const timer = setTimeout(finish, 3000)
        shell.once('close', finish)
        try { shell.end() } catch { finish() }
        try { client.end() } catch { /* already gone */ }
      })
      return closing
    },
  }
}
