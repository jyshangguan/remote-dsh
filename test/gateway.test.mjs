/**
 * Tests for lib/gateway.js — the stable per-host ORIGIN that lets the remote
 * web app's localStorage (session selection) survive reconnects, plus the
 * failure paths the embedded view hits when a connection dies under it:
 * a truncated upstream body (the SSH tunnel dropping mid-response) and an
 * upgraded (WebSocket) socket whose peer vanishes. Real loopback sockets: a
 * mini "remote" answering the token exchange, plus blockers proving the
 * EADDRINUSE scan.
 */
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createGateway } from '../lib/gateway.js'

/**
 * Mini remote.
 *  - `/?token=…` answers 303 + cookie (the gateway's auth exchange)
 *  - `/truncated-json`: headers + partial body, then the socket is destroyed
 *  - `/truncated-html`: same, but as a document
 *  - `/stream`: a chunked JSON body that must pass through untouched
 *  - `/heal`: only accepts `dsh_auth=fresh`; a stale cookie answers 401 with a
 *    truncated body (the gateway must refresh and retry)
 *  - everything else: a small HTML page
 * Options model the two auth sizes: a cookie that is stale on the first
 * exchange, and a refresh answer whose body is cut off after its headers.
 */
async function miniRemote({ staleFirstCookie = false, truncateRefresh = 0 } = {}) {
  let exchanges = 0
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/?token=')) {
      exchanges += 1
      const cookie = staleFirstCookie && exchanges === 1 ? 'dsh_auth=stale' : 'dsh_auth=fresh'
      if (truncateRefresh > 0 && exchanges === truncateRefresh) {
        // The redirect headers (and the cookie) arrive, then the tunnel drops
        // while the body is still promised.
        res.writeHead(303, { location: '/', 'set-cookie': cookie + '; Path=/; HttpOnly', 'content-length': '512' })
        res.write('partial-auth-body')
        setImmediate(() => res.socket.destroy())
        return
      }
      res.writeHead(303, { location: '/', 'set-cookie': [cookie + '; Path=/; HttpOnly'] })
      res.end()
      return
    }
    if (req.url === '/truncated-json') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '4096' })
      res.write('{"partial":')
      setImmediate(() => res.socket.destroy())
      return
    }
    if (req.url === '/truncated-html') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '4096' })
      res.write('<html><body>half')
      setImmediate(() => res.socket.destroy())
      return
    }
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"a":')
      setTimeout(() => { res.write('1}'); res.end() }, 10)
      return
    }
    if (req.url === '/heal') {
      if (req.headers.cookie !== 'dsh_auth=fresh') {
        // A rejected session: 401 whose body is cut off mid-way.
        res.writeHead(401, { 'content-type': 'text/plain', 'content-length': '4096' })
        res.write('session expired; refres')
        setImmediate(() => res.socket.destroy())
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"healed":true}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><body>remote-page</body></html>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, exchanges: () => exchanges }
}

/** Mini remote that also accepts an HTTP upgrade and echoes its traffic. */
async function miniUpgradeRemote() {
  const sockets = []
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/?token=')) {
      res.writeHead(303, { location: '/', 'set-cookie': ['dsh_auth=gwtest; Path=/; HttpOnly'] })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('http-ok')
  })
  server.on('upgrade', (req, socket, head) => {
    sockets.push(socket)
    socket.on('error', () => { /* the gateway drops the peer on teardown */ })
    // Behave like a WebSocket server: a half-close from the proxy is answered
    // with a half-close instead of holding the connection open.
    socket.on('end', () => socket.end())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n')
    if (head !== undefined && head.length > 0) socket.write(head)
    socket.on('data', chunk => socket.write(chunk))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, sockets }
}

/** One free loopback port (bound then released). */
async function freePort() {
  const probe = net.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

const make = (upstream, preferredPort, log) => createGateway({
  connectHost: '127.0.0.1',
  connectPort: upstream.port,
  authority: '127.0.0.1:' + upstream.port,
  tokenProvider: async () => 'gwtest-token',
  ...(preferredPort === undefined ? {} : { preferredPort }),
  log: log ?? (() => {}),
})

/** Reject instead of hanging forever when a stream should have finished. */
function deadline(promise, ms, label) {
  let timer
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out: ' + label)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

/** Close a mini remote without waiting on sockets the test intentionally left. */
function stopRemote(remote) {
  for (const socket of remote.sockets ?? []) socket.destroy()
  remote.server.closeAllConnections?.()
  return new Promise(resolve => remote.server.close(resolve))
}

/**
 * One raw GET through the gateway, reporting how the response ended:
 * 'end' (complete), 'error:<code>' (reset) or 'close' (aborted). A response
 * that never terminates never resolves.
 */
function rawGet(port, path) {
  return new Promise(resolve => {
    const chunks = []
    const settle = end => resolve({ status: undefined, body: Buffer.concat(chunks).toString(), end })
    const request = http.get({ host: '127.0.0.1', port, path }, reply => {
      reply.on('data', chunk => chunks.push(chunk))
      reply.on('end', () => resolve({ status: reply.statusCode, body: Buffer.concat(chunks).toString(), end: 'end' }))
      reply.on('aborted', () => { /* deprecated alias; 'error' follows */ })
      reply.on('error', error => resolve({ status: reply.statusCode, body: Buffer.concat(chunks).toString(), end: 'error:' + error.code }))
      reply.on('close', () => settle('close'))
    })
    request.on('error', error => resolve({ body: '', end: 'request-error:' + error.code }))
  })
}

/** Open one raw upgraded connection through the gateway. */
function openUpgrade(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    })
    const onError = error => reject(error)
    socket.once('error', onError)
    socket.once('data', chunk => {
      socket.removeListener('error', onError)
      socket.on('error', () => { /* expected when a peer is torn down */ })
      assert.match(chunk.toString(), /101 Switching Protocols/)
      resolve({ socket, head: chunk.toString() })
    })
  })
}

test('gateway binds the preferred port when free and proxies through it', async () => {
  const upstream = await miniRemote()
  const preferred = await freePort()
  const gateway = await make(upstream, preferred)
  assert.equal(gateway.port, preferred, 'did not bind the preferred port')

  const response = await fetch('http://127.0.0.1:' + gateway.port + '/')
  assert.equal(response.status, 200)
  const body = await response.text()
  assert.ok(body.includes('remote-page'), 'page not proxied')
  assert.ok(body.includes('dsh-remote-esc'), 'esc bridge not injected')

  await gateway.close()
  upstream.server.close()
})

test('gateway scans forward when the preferred port is taken', async () => {
  const upstream = await miniRemote()
  const preferred = await freePort()
  const blocker = net.createServer()
  await new Promise(resolve => blocker.listen(preferred, '127.0.0.1', resolve))
  const gateway = await make(upstream, preferred)
  assert.ok(gateway.port > preferred && gateway.port < preferred + 10, 'did not scan forward: ' + gateway.port)

  await gateway.close()
  await new Promise(resolve => blocker.close(resolve))
  upstream.server.close()
})

test('gateway without a preferred port takes a random one', async () => {
  const upstream = await miniRemote()
  const gateway = await make(upstream)
  assert.ok(Number.isInteger(gateway.port) && gateway.port > 0)
  await gateway.close()
  upstream.server.close()
})

test('rebinding the same preferred port after close works (reconnect keeps the origin)', async () => {
  const upstream = await miniRemote()
  const preferred = await freePort()
  const first = await make(upstream, preferred)
  assert.equal(first.port, preferred)
  const response = await fetch('http://127.0.0.1:' + first.port + '/')
  await response.text()
  await first.close()

  const second = await make(upstream, preferred)
  assert.equal(second.port, preferred, 'same preferred port not rebound after close')
  await second.close()
  upstream.server.close()
})

test('a truncated non-HTML upstream body fails the forwarded response instead of hanging it', { timeout: 5000 }, async () => {
  const upstream = await miniRemote()
  const gateway = await make(upstream)
  try {
    // Pre-fix: the upstream reply is destroyed silently, pipe() unpipes, and the
    // forwarded response is never ended — this never resolves (and the embedded
    // view waits on it forever).
    const outcome = await deadline(rawGet(gateway.port, '/truncated-json'), 1500, 'forwarded response never terminated')
    assert.equal(outcome.status, 200)
    assert.equal(outcome.body, '{"partial":', 'partial body must not be padded or completed')
    assert.notEqual(outcome.end, 'end', 'a truncated body must not look complete to the browser')

    // The gateway survives it: the next request is proxied normally.
    const healthy = await deadline(rawGet(gateway.port, '/'), 1500, 'gateway stopped serving after truncation')
    assert.equal(healthy.status, 200)
    assert.equal(healthy.end, 'end')
    assert.ok(healthy.body.includes('remote-page'))
  } finally {
    await deadline(gateway.close(), 1000, 'gateway.close after truncation').catch(() => {})
    await stopRemote(upstream)
  }
})

test('a truncated HTML document answers 502 without breaking the gateway', { timeout: 5000 }, async () => {
  const upstream = await miniRemote()
  const gateway = await make(upstream)
  try {
    const outcome = await deadline(rawGet(gateway.port, '/truncated-html'), 1500, 'truncated HTML never answered')
    assert.equal(outcome.status, 502, 'truncated document did not fail as a gateway error')
    assert.match(outcome.body, /gateway error/)
    assert.equal(outcome.end, 'end', 'the 502 itself must be a complete response')

    const healthy = await deadline(rawGet(gateway.port, '/'), 1500, 'gateway stopped serving after truncated HTML')
    assert.equal(healthy.status, 200)
    assert.ok(healthy.body.includes('remote-page'))
  } finally {
    await deadline(gateway.close(), 1000, 'gateway.close after truncated HTML').catch(() => {})
    await stopRemote(upstream)
  }
})

test('a chunked non-HTML body still streams through unchanged', { timeout: 5000 }, async () => {
  const upstream = await miniRemote()
  const gateway = await make(upstream)
  try {
    const outcome = await deadline(rawGet(gateway.port, '/stream'), 1500, 'chunked body never completed')
    assert.equal(outcome.status, 200)
    assert.equal(outcome.end, 'end')
    assert.equal(outcome.body, '{"a":1}')
  } finally {
    await gateway.close()
    await stopRemote(upstream)
  }
})

test('a 401 with a truncated body self-heals: the cookie is refreshed and the request retried', { timeout: 5000 }, async () => {
  const upstream = await miniRemote({ staleFirstCookie: true })
  const gateway = await make(upstream)
  try {
    assert.equal(upstream.exchanges(), 1, 'startup did not exchange the token once')
    const outcome = await deadline(rawGet(gateway.port, '/heal'), 2000, '401 retry never completed')
    assert.equal(outcome.status, 200)
    assert.equal(outcome.body, '{"healed":true}')
    assert.equal(upstream.exchanges(), 2, 'the stale cookie was not refreshed exactly once')
  } finally {
    await deadline(gateway.close(), 1000, 'gateway.close after 401 heal').catch(() => {})
    await stopRemote(upstream)
  }
})

test('a refresh answer truncated after its headers still yields the cookie', { timeout: 5000 }, async () => {
  const upstream = await miniRemote({ truncateRefresh: 2 })
  const gateway = await make(upstream)
  try {
    await deadline(gateway.refresh(), 2000, 'refresh hung while draining a truncated body')
    const outcome = await deadline(rawGet(gateway.port, '/'), 2000, 'proxy after a truncated refresh never answered')
    assert.equal(outcome.status, 200)
    assert.equal(outcome.end, 'end')
    assert.ok(outcome.body.includes('remote-page'))
  } finally {
    await deadline(gateway.close(), 1000, 'gateway.close after truncated refresh').catch(() => {})
    await stopRemote(upstream)
  }
})

test('upgraded traffic is forwarded both ways', { timeout: 5000 }, async () => {
  const upstream = await miniUpgradeRemote()
  const gateway = await make(upstream)
  const { socket } = await openUpgrade(gateway.port)
  try {
    const echoed = new Promise(resolve => socket.once('data', chunk => resolve(chunk.toString())))
    socket.write('ping')
    assert.equal(await deadline(echoed, 1000, 'upgrade echo'), 'ping')
  } finally {
    socket.destroy()
    await deadline(gateway.close(), 1000, 'gateway.close after upgrade').catch(() => {})
    await stopRemote(upstream)
  }
})

test('gateway.close ends a live upgraded socket and resolves', { timeout: 5000 }, async () => {
  const upstream = await miniUpgradeRemote()
  const gateway = await make(upstream)
  const { socket } = await openUpgrade(gateway.port)
  try {
    // Pre-fix: server.close() never ends an upgraded socket, so this hangs —
    // a disconnect keeps the gateway (and its loopback port) alive.
    const closed = new Promise(resolve => socket.on('close', resolve))
    await deadline(gateway.close(), 1000, 'gateway.close() hung with a live upgraded socket')
    await deadline(closed, 1000, 'gateway.close() did not end the upgraded browser socket')
  } finally {
    socket.destroy()
    await stopRemote(upstream)
  }
})

test('an upstream close flushes its last bytes and half-closes the browser peer', { timeout: 5000 }, async () => {
  const upstream = await miniUpgradeRemote()
  const gateway = await make(upstream)
  const { socket } = await openUpgrade(gateway.port)
  try {
    const received = []
    socket.on('data', chunk => received.push(chunk))
    const ended = new Promise(resolve => socket.on('end', resolve))
    assert.equal(upstream.sockets.length, 1)
    upstream.sockets[0].write('bye')
    upstream.sockets[0].end()

    await deadline(ended, 1000, 'browser peer was not half-closed after the upstream end')
    assert.ok(Buffer.concat(received).toString().includes('bye'), 'the final upstream bytes were dropped')
  } finally {
    socket.destroy()
    await deadline(gateway.close(), 1000, 'gateway.close after upstream end').catch(() => {})
    await stopRemote(upstream)
  }
})

test('losing the upstream upgraded peer closes the browser socket', { timeout: 5000 }, async () => {
  const upstream = await miniUpgradeRemote()
  const gateway = await make(upstream)
  const { socket } = await openUpgrade(gateway.port)
  try {
    const closed = new Promise(resolve => socket.on('close', resolve))
    assert.equal(upstream.sockets.length, 1)
    upstream.sockets[0].destroy()
    await deadline(closed, 1000, 'browser peer stayed open after the upstream peer was lost')
  } finally {
    socket.destroy()
    await deadline(gateway.close(), 1000, 'gateway.close after upstream loss').catch(() => {})
    await stopRemote(upstream)
  }
})

test('a browser socket that resets tears down its upstream peer', { timeout: 5000 }, async () => {
  const upstream = await miniUpgradeRemote()
  const gateway = await make(upstream)
  const { socket } = await openUpgrade(gateway.port)
  try {
    assert.equal(upstream.sockets.length, 1)
    const peer = upstream.sockets[0]
    const peerClosed = new Promise(resolve => {
      if (peer.destroyed) resolve()
      else peer.on('close', resolve)
    })
    // A reset is what an abrupt loss (killed renderer, dropped tunnel) looks
    // like: the proxy must not leave the far side of the forwarded connection
    // open.
    socket.resetAndDestroy()
    await deadline(peerClosed, 1000, 'upstream peer stayed open after the browser reset')
  } finally {
    await deadline(gateway.close(), 1000, 'gateway.close after browser reset').catch(() => {})
    await stopRemote(upstream)
  }
})
