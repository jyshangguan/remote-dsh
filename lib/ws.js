/**
 * Minimal server-side WebSocket (RFC 6455 subset) for the terminal channel.
 *
 * Why hand-rolled: the plugin keeps ssh2 as its only npm dependency and the
 * DSH webServer's registerUpgrade() hands routes the raw socket, so the
 * terminal speaks the smallest protocol slice it needs: the opening
 * handshake, masked inbound frames (text/binary/continuation/close/ping),
 * unmasked outbound frames and a close handshake. No extensions, no
 * compression, no fragmentation on send.
 *
 * Fail-closed: a malformed frame, an oversized inbound message, or an
 * unmasked client frame destroys the socket.
 */
import crypto from 'node:crypto'

/** RFC 6455 magic GUID used to derive Sec-WebSocket-Accept. */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Hard cap on one complete inbound message (client sends are keystrokes/paste). */
export const MAX_INBOUND_BYTES = 256 * 1024

/** Hard cap on one frame header's declared length (rejects absurd frames early). */
const MAX_FRAME_BYTES = 32 * 1024 * 1024

/** opcodes */
const OP_CONTINUATION = 0
const OP_TEXT = 1
const OP_BINARY = 2
const OP_CLOSE = 8
const OP_PING = 9
const OP_PONG = 10

/**
 * Compute the Sec-WebSocket-Accept value for a client key.
 * @param {string} key the request's sec-websocket-key header
 * @returns {string} base64 accept token
 */
export function acceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64')
}

/** Write one unmasked server frame; returns the socket write outcome. */
function writeFrame(socket, opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))
  let header
  if (body.length < 126) {
    header = Buffer.alloc(2)
    header[1] = body.length
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(body.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(body.length), 2)
  }
  header[0] = 0x80 | opcode
  try {
    return socket.write(Buffer.concat([header, body]))
  } catch {
    return false
  }
}

/**
 * One accepted WebSocket connection over a raw socket.
 * Emits nothing itself; consumers subscribe via onMessage/onClose/onDrain.
 */
export class WsConnection {
  /** @param {import('node:net').Socket} socket */
  constructor(socket) {
    this.socket = socket
    this.messageListeners = new Set()
    this.closeListeners = new Set()
    this.drainListeners = new Set()
    /** accumulated bytes not yet parsed into complete frames */
    this.pending = []
    this.pendingBytes = 0
    /** fragmented message being assembled: { opcode, chunks, total } */
    this.fragments = null
    /**
     * Messages that completed before any listener registered (e.g. bytes the
     * webServer already buffered as the upgrade head). Kept until the first
     * onMessage subscriber drains them.
     */
    this.undelivered = []
    this.closed = false
    socket.on('data', chunk => this.feed(chunk))
    const onGone = () => this.finish()
    socket.on('close', onGone)
    socket.on('error', onGone)
    socket.on('end', onGone)
    socket.on('drain', () => {
      for (const listener of [...this.drainListeners]) {
        try { listener() } catch { /* listener owns its failures */ }
      }
    })
  }

  /** Feed raw socket bytes (the upgrade head first, then data events). */
  feed(chunk) {
    if (this.closed || chunk === undefined || chunk === null) return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.pending.push(buffer)
    this.pendingBytes += buffer.length
    this.parse()
  }

  /** Parse as many complete frames as the pending buffer allows. */
  parse() {
    for (;;) {
      const head = this.take(2)
      if (head === null) return
      const fin = (head[0] & 0x80) !== 0
      const opcode = head[0] & 0x0f
      const masked = (head[1] & 0x80) !== 0
      let length = head[1] & 0x7f
      if (length === 126) {
        const extended = this.take(2)
        if (extended === null) return
        length = extended.readUInt16BE(0)
      } else if (length === 127) {
        const extended = this.take(8)
        if (extended === null) return
        const big = extended.readBigUInt64BE(0)
        if (big > BigInt(MAX_FRAME_BYTES)) { this.destroy(); return }
        length = Number(big)
      }
      if (length > MAX_FRAME_BYTES) { this.destroy(); return }
      const mask = masked ? this.take(4) : null
      if (masked && mask === null) return
      const payload = this.take(length)
      if (payload === null) return
      if (masked && mask !== null) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      }
      if (!this.consume(fin, opcode, payload)) return
    }
  }

  /** Take exactly `count` bytes out of the pending buffer, or null. */
  take(count) {
    if (this.pendingBytes < count) return null
    const out = Buffer.alloc(count)
    let filled = 0
    while (filled < count) {
      const first = this.pending[0]
      const needed = count - filled
      if (first.length <= needed) {
        first.copy(out, filled)
        filled += first.length
        this.pending.shift()
      } else {
        first.copy(out, filled, 0, needed)
        this.pending[0] = first.subarray(needed)
        filled += needed
      }
    }
    this.pendingBytes -= count
    return out
  }

  /** Handle one complete frame; false stops the parse loop. */
  consume(fin, opcode, payload) {
    if (opcode === OP_CLOSE) {
      try { writeFrame(this.socket, OP_CLOSE, payload.subarray(0, 2)) } catch { /* gone */ }
      this.destroy()
      return false
    }
    if (opcode === OP_PING) {
      try { writeFrame(this.socket, OP_PONG, payload) } catch { /* gone */ }
      return true
    }
    if (opcode === OP_PONG) return true

    if (opcode === OP_CONTINUATION) {
      if (this.fragments === null) { this.destroy(); return false }
      this.fragments.chunks.push(payload)
      this.fragments.total += payload.length
      if (this.fragments.total > MAX_INBOUND_BYTES) { this.destroy(); return false }
      if (!fin) return true
      const message = { opcode: this.fragments.opcode, payload: Buffer.concat(this.fragments.chunks) }
      this.fragments = null
      this.deliver(message.opcode, message.payload)
      return true
    }

    if (opcode !== OP_TEXT && opcode !== OP_BINARY) { this.destroy(); return false }

    if (!fin) {
      this.fragments = { opcode, chunks: [payload], total: payload.length }
      if (payload.length > MAX_INBOUND_BYTES) { this.destroy(); return false }
      return true
    }
    if (payload.length > MAX_INBOUND_BYTES) { this.destroy(); return false }
    this.deliver(opcode, payload)
    return true
  }

  /** Deliver one complete message to the listeners (or hold until one exists). */
  deliver(opcode, payload) {
    if (this.messageListeners.size === 0) {
      this.undelivered.push({ opcode, payload })
      return
    }
    for (const listener of [...this.messageListeners]) {
      try { listener(opcode, payload) } catch { /* listener owns its failures */ }
    }
  }

  /** @param {(opcode: number, payload: Buffer) => void} fn */
  onMessage(fn) {
    this.messageListeners.add(fn)
    while (this.undelivered.length > 0) {
      const message = this.undelivered.shift()
      for (const listener of [...this.messageListeners]) {
        try { listener(message.opcode, message.payload) } catch { /* listener owns its failures */ }
      }
    }
  }

  /** @param {() => void} fn fires once when the socket is gone. */
  onClose(fn) { this.closeListeners.add(fn) }

  /** @param {() => void} fn fires when the socket drained after a pressured write. */
  onDrain(fn) { this.drainListeners.add(fn) }

  /** Send a UTF-8 text frame; returns false when the socket is backed up. */
  sendText(text) { return writeFrame(this.socket, OP_TEXT, text) }

  /** Send a binary frame; returns false when the socket is backed up. */
  sendBinary(buffer) { return writeFrame(this.socket, OP_BINARY, buffer) }

  /** Whether the peer closed / the socket died. */
  get dead() { return this.closed }

  /** Start the closing handshake and drop the socket. */
  close() {
    if (this.closed) return
    try { writeFrame(this.socket, OP_CLOSE, Buffer.from([0x03, 0xe8])) } catch { /* gone */ }
    this.destroy()
  }

  /** Hard teardown without a close frame. */
  destroy() {
    if (this.closed) return
    this.finish()
    try { this.socket.destroy() } catch { /* already gone */ }
  }

  /** Internal: mark closed and notify listeners exactly once. */
  finish() {
    if (this.closed) return
    this.closed = true
    for (const listener of [...this.closeListeners]) {
      try { listener() } catch { /* listener owns its failures */ }
    }
  }
}

/**
 * Accept an HTTP upgrade request as a WebSocket on the raw socket.
 * The DSH webServer's upgrade dispatch hands over (req, socket, head); this
 * helper owns the 101 handshake and returns the connection, or null when the
 * request is not a usable WebSocket upgrade (socket destroyed).
 * @param {object} req node request (headers already received)
 * @param {import('node:net').Socket} socket the raw socket
 * @param {Buffer} [head] bytes already buffered before the handler ran
 * @returns {WsConnection|null}
 */
export function acceptWebSocket(req, socket, head) {
  const key = String(req?.headers?.['sec-websocket-key'] ?? '')
  if (key === '') {
    try { socket.destroy() } catch { /* already gone */ }
    return null
  }
  const response = 'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + 'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
  try {
    socket.write(response)
  } catch {
    try { socket.destroy() } catch { /* already gone */ }
    return null
  }
  const connection = new WsConnection(socket)
  if (head !== undefined && head !== null && head.length > 0) connection.feed(head)
  return connection
}
