/**
 * Unit tests for the minimal server-side WebSocket (lib/ws.js).
 *
 * Uses real loopback TCP socket pairs so frame parsing, masking, the
 * handshake and the close handshake all run against actual socket
 * semantics (chunk boundaries, drains, destroys).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { acceptKey, acceptWebSocket, MAX_INBOUND_BYTES } from '../lib/ws.js'

const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

/** Real duplex pair over loopback TCP. */
const socketPair = async () => {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const client = net.connect(port)
  const serverSide = await new Promise(resolve => server.once('connection', resolve))
  const close = () => {
    client.destroy()
    serverSide.destroy()
    server.close()
  }
  return { client, serverSide, close }
}

/** Build one masked client frame exactly as a browser sends it. */
const clientFrame = (opcode, payload, { fin = true } = {}) => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const mask = Buffer.from([0x0a, 0x0b, 0x0c, 0x0d])
  let header
  if (body.length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | body.length
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(body.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(body.length), 2)
  }
  header[0] = (fin ? 0x80 : 0x00) | opcode
  const masked = Buffer.from(body)
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3]
  return Buffer.concat([header, mask, masked])
}

/** Collect raw bytes the client receives. */
const collector = socket => {
  const state = { chunks: [], closed: false }
  socket.on('data', chunk => state.chunks.push(Buffer.from(chunk)))
  socket.on('close', () => { state.closed = true })
  socket.on('error', () => { /* mid-write EPIPE when the peer drops a big frame */ })
  return state
}

/** Parse unmasked server frames out of collected chunks. */
const parseFrames = chunks => {
  const frames = []
  for (const chunk of chunks) {
    let offset = 0
    if (chunk.slice(0, 4).toString('utf8') === 'HTTP') {
      const split = chunk.indexOf('\r\n\r\n')
      if (split === -1) continue
      offset = split + 4
    }
    while (offset + 2 <= chunk.length) {
      const opcode = chunk[offset] & 0x0f
      const length = chunk[offset + 1] & 0x7f
      let headerSize = 2
      let payloadLength = length
      if (length === 126) { payloadLength = chunk.readUInt16BE(offset + 2); headerSize = 4 }
      else if (length === 127) { payloadLength = Number(chunk.readBigUInt64BE(offset + 2)); headerSize = 10 }
      if (offset + headerSize + payloadLength > chunk.length) break
      frames.push({ opcode, payload: chunk.subarray(offset + headerSize, offset + headerSize + payloadLength) })
      offset += headerSize + payloadLength
    }
  }
  return frames
}

const waitFor = async (fn, label, timeoutMs = 3000) => {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('acceptKey matches the RFC 6455 example vector', () => {
  assert.equal(acceptKey(WS_KEY), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
})

test('handshake: 101 response carries the computed accept token', async () => {
  const { client, serverSide, close } = await socketPair()
  const received = collector(client)
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  assert.ok(conn !== null)
  const first = await waitFor(() => received.chunks.length > 0 ? received.chunks[0].toString('utf8') : null, '101 response')
  assert.match(first, /^HTTP\/1\.1 101 Switching Protocols/)
  assert.match(first, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/)
  assert.match(first, /Upgrade: websocket/)
  conn.destroy()
  close()
})

test('handshake: a request without a key is refused (socket destroyed, null)', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: {} }, serverSide, Buffer.alloc(0))
  assert.equal(conn, null)
  assert.ok(serverSide.destroyed)
  close()
})

test('inbound masked text and binary frames reach onMessage', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const messages = []
  conn.onMessage((opcode, payload) => messages.push({ opcode, payload: Buffer.from(payload) }))
  client.write(clientFrame(1, 'hello'))
  client.write(clientFrame(2, Buffer.from([0x01, 0x02, 0xff])))
  await waitFor(() => messages.length === 2, 'both frames delivered')
  assert.deepEqual(messages[0], { opcode: 1, payload: Buffer.from('hello') })
  assert.deepEqual(messages[1], { opcode: 2, payload: Buffer.from([0x01, 0x02, 0xff]) })
  conn.destroy()
  close()
})

test('inbound fragmented message is reassembled across frames and chunks', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const messages = []
  conn.onMessage((opcode, payload) => messages.push({ opcode, payload: Buffer.from(payload) }))
  const part1 = clientFrame(1, 'hel', { fin: false })
  const part2 = clientFrame(0, 'lo ', { fin: false })
  const part3 = clientFrame(0, 'world')
  // Split part2 across two TCP writes to exercise partial buffering.
  client.write(part1)
  client.write(part2.subarray(0, 3))
  client.write(part2.subarray(3))
  client.write(part3)
  await waitFor(() => messages.length === 1, 'fragmented message reassembled')
  assert.equal(messages[0].opcode, 1)
  assert.equal(messages[0].payload.toString('utf8'), 'hello world')
  conn.destroy()
  close()
})

test('outbound frames: sendText and sendBinary produce correct unmasked bytes', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const received = collector(client)
  conn.sendText('终端 OK')
  conn.sendBinary(Buffer.alloc(300, 7)) // forces the 16-bit length form
  await waitFor(() => parseFrames(received.chunks).length === 2, 'both server frames')
  const frames = parseFrames(received.chunks)
  assert.equal(frames[0].opcode, 1)
  assert.equal(frames[0].payload.toString('utf8'), '终端 OK')
  assert.equal(frames[1].opcode, 2)
  assert.equal(frames[1].payload.length, 300)
  assert.ok(frames[1].payload.every(byte => byte === 7))
  conn.destroy()
  close()
})

test('ping is answered with a pong carrying the same payload', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const received = collector(client)
  client.write(clientFrame(9, 'ping-payload'))
  await waitFor(() => parseFrames(received.chunks).length === 1, 'pong frame')
  const frame = parseFrames(received.chunks)[0]
  assert.equal(frame.opcode, 10)
  assert.equal(frame.payload.toString('utf8'), 'ping-payload')
  conn.destroy()
  close()
})

test('close handshake: client close is echoed and onClose fires once', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const received = collector(client)
  let closedCount = 0
  conn.onClose(() => { closedCount += 1 })
  client.write(clientFrame(8, Buffer.from([0x03, 0xe8])))
  await waitFor(() => closedCount === 1, 'onClose after client close')
  await waitFor(() => parseFrames(received.chunks).some(frame => frame.opcode === 8), 'close echo')
  assert.ok(conn.dead)
  close()
})

test('oversized inbound message destroys the connection', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const messages = []
  conn.onMessage((opcode, payload) => messages.push(payload))
  client.on('error', () => { /* ECONNRESET when the server drops the frame */ })
  const big = Buffer.alloc(MAX_INBOUND_BYTES + 64, 0x61)
  client.write(clientFrame(1, big))
  await waitFor(() => conn.dead, 'connection destroyed after oversized frame')
  assert.equal(messages.length, 0)
  close()
})

test('upgrade head bytes are parsed before the data events', async () => {
  const { client, serverSide, close } = await socketPair()
  try {
    // Bytes already buffered by the server before the handler ran.
    const head = clientFrame(1, 'early')
    const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, head)
    const messages = []
    conn.onMessage((opcode, payload) => messages.push(payload.toString('utf8')))
    await waitFor(() => messages.length === 1, 'head frame parsed')
    assert.equal(messages[0], 'early')
    conn.destroy()
  } finally {
    close()
  }
})

test('close() sends a close frame and destroys the socket', async () => {
  const { client, serverSide, close } = await socketPair()
  const conn = acceptWebSocket({ headers: { 'sec-websocket-key': WS_KEY } }, serverSide, Buffer.alloc(0))
  const received = collector(client)
  conn.close()
  await waitFor(() => parseFrames(received.chunks).length === 1, 'server close frame')
  const frame = parseFrames(received.chunks)[0]
  assert.equal(frame.opcode, 8)
  assert.equal(frame.payload.readUInt16BE(0), 1000)
  assert.ok(conn.dead)
  close()
})
