/**
 * Local gateway to a remote DSH web UI.
 *
 * Why this exists: the desktop shell serves its own document from the custom
 * `dsh-app://app` origin, so an iframe pointing straight at the remote is a
 * third-party context and the remote's `SameSite=Strict` auth cookie is never
 * sent. This gateway takes the cookie out of the browser entirely: it
 * authenticates once itself (token -> cookie) and forwards HTTP + WebSocket
 * traffic with that cookie attached. The iframe only talks to
 * `http://127.0.0.1:<gatewayPort>`, which needs no auth of its own.
 *
 * The TCP target (connectHost/connectPort) and the authority the remote
 * believes it serves (authority) are separate: over SSH the target is a local
 * tunnel port while the authority stays `127.0.0.1:<remoteWebPort>`, so the
 * cookie the remote issues matches the Host header of every forwarded request.
 */
import http from 'node:http'
import net from 'node:net'
import zlib from 'node:zlib'

/**
 * Injected into proxied HTML documents. Escape pressed inside the embedded app
 * must reach the embedding page, because that page owns the maximize state and
 * a focused child frame never bubbles key events to its parent.
 */
const ESC_BRIDGE = '<script>(function(){try{document.documentElement.dataset.dshRemoteBridge="1"}catch(e){}document.addEventListener("keydown",function(event){if(event.key!=="Escape"&&event.key!=="Esc")return;setTimeout(function(){try{if(document.querySelector("[role=dialog],[aria-modal=true]"))return;parent.postMessage({type:"dsh-remote-esc"},"*")}catch(error){}},0)},false);})();</script>'

/**
 * @param {object} options
 * @param {string} options.connectHost TCP target host
 * @param {number} options.connectPort TCP target port
 * @param {string} options.authority Host header the remote expects
 * @param {() => Promise<string>} [options.tokenProvider]
 * @param {string} [options.stateUrl] fallback: helper that answers {"webUrl": "...?token=..."}
 * @param {number} [options.preferredPort] stable per-host port to bind when free: the
 *   iframe's ORIGIN must survive reconnects, because the remote web app keeps its session
 *   selection (dsh.sessions.current) in per-origin localStorage — a random port every
 *   connect means a fresh origin every login, and the remote can never restore the
 *   previous session. EADDRINUSE scans a few ports forward; exhausting the range falls
 *   back to a random port (origin changes; logged).
 * @param {(message: string) => void} [options.log]
 */
export async function createGateway({ connectHost, connectPort, authority, tokenProvider, stateUrl, preferredPort = 0, log = () => {} }) {
  let cookie = ''
  let refreshing = null

  async function readToken() {
    if (typeof tokenProvider === 'function') return tokenProvider()
    const response = await fetch(stateUrl, { signal: AbortSignal.timeout(45_000) })
    const value = await response.json()
    if (typeof value.webUrl !== 'string') throw new Error(value.error ?? 'helper returned no webUrl')
    return new URL(value.webUrl).searchParams.get('token')
  }

  /** One HTTP request to the target, keeping the remote authority as Host. */
  function request({ method, path, headers }) {
    return new Promise((resolve, reject) => {
      const upstream = http.request({ host: connectHost, port: connectPort, method, path, headers }, resolve)
      upstream.on('error', reject)
      upstream.end()
    })
  }

  async function refreshCookie() {
    if (refreshing !== null) return refreshing
    refreshing = (async () => {
      const token = await readToken()
      if (token === null || token === undefined || token === '') throw new Error('empty launch token')
      const response = await request({
        method: 'GET',
        path: '/?token=' + encodeURIComponent(token),
        headers: { host: authority, accept: 'text/html' },
      })
      const rawCookie = response.headers['set-cookie']
      const raw = Array.isArray(rawCookie) ? rawCookie : rawCookie === undefined ? [] : [rawCookie]
      cookie = raw.map(item => String(item).split(';')[0]).join('; ')
      // The cookie is already in the headers. Ignore errors draining the body.
      response.on('error', () => {})
      response.resume()
      log('cookie refreshed (status ' + response.statusCode + ', cookies ' + raw.length + ')')
    })().finally(() => { refreshing = null })
    return refreshing
  }

  const rewrite = (headers) => {
    const out = { ...headers }
    out.host = authority
    if (typeof out.origin === 'string') out.origin = 'http://' + authority
    if (typeof out.referer === 'string') {
      try {
        const url = new URL(out.referer)
        out.referer = 'http://' + authority + url.pathname + url.search
      } catch { /* keep original */ }
    }
    if (cookie !== '') out.cookie = cookie
    // Force identity responses: HTML bodies get rewritten below, and a
    // compressed body cannot be patched without inflating it first.
    delete out['accept-encoding']
    return out
  }

  const sendUpstream = (req, headers, retried, res) => {
    if (res.destroyed || res.writableEnded) return

    // Only the first failure can end the response.
    let settled = false
    let attemptActive = true
    const terminate = text => {
      if (settled) return
      settled = true
      if (res.writableEnded || res.destroyed) return
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end(text)
        return
      }
      // The upstream promised more body than it delivered, so ending here would
      // look like a complete (short) answer. Reset the connection instead: the
      // browser retries or reports a network error, never silently keeps a
      // half document.
      res.destroy()
    }
    const fail = error => {
      if (attemptActive) terminate('gateway error: ' + error.message)
    }

    const upstream = http.request({ host: connectHost, port: connectPort, method: req.method, path: req.url, headers }, reply => {
      if (res.destroyed || res.writableEnded) { reply.destroy(); return }
      if (reply.statusCode === 401 && !retried && req.method === 'GET') {
        // The rejected body is discarded and control passes to a fresh attempt:
        // a late error on this one must not race the retry.
        attemptActive = false
        reply.on('error', () => {})
        reply.resume()
        refreshCookie().then(
          () => sendUpstream(req, rewrite(req.headers), true, res),
          () => terminate('gateway: remote auth failed'),
        )
        return
      }

      // A dropped tunnel truncates the reply, and http only emits 'error' on an
      // IncomingMessage that has a listener. Without one, pipe() silently
      // unpipes and the forwarded response is never ended (the embedded view
      // waits forever), so every forwarded body gets this one listener.
      reply.on('error', fail)

      // Documents get one injected bridge: Escape inside the embedded app has
      // to reach the embedding page, which owns the maximize state.
      const type = String(reply.headers['content-type'] ?? '')
      if (type.includes('text/html')) {
        const encoding = String(reply.headers['content-encoding'] ?? '').toLowerCase()
        const chunks = []
        reply.on('data', chunk => chunks.push(chunk))
        reply.on('end', () => {
          let raw = Buffer.concat(chunks)
          try {
            if (encoding.includes('br')) raw = zlib.brotliDecompressSync(raw)
            else if (encoding.includes('gzip')) raw = zlib.gunzipSync(raw)
            else if (encoding.includes('deflate')) raw = zlib.inflateSync(raw)
          } catch { /* not actually compressed: keep the bytes */ }
          let html = raw.toString('utf8')
          const at = html.lastIndexOf('</body>')
          html = at === -1 ? html + ESC_BRIDGE : html.slice(0, at) + ESC_BRIDGE + html.slice(at)
          const body = Buffer.from(html, 'utf8')
          const responseHeaders = { ...reply.headers }
          delete responseHeaders['content-encoding']
          delete responseHeaders['transfer-encoding']
          responseHeaders['content-length'] = String(body.length)
          res.writeHead(reply.statusCode ?? 200, responseHeaders)
          res.end(body)
        })
        return
      }

      res.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(res)
    })
    upstream.on('error', fail)
    // The browser can walk away mid-request (panel closed, tab switched, iframe
    // reloaded): stop the upstream half instead of keeping a dead request on
    // the tunnel.
    req.on('error', () => upstream.destroy())
    res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
    req.pipe(upstream)
  }

  const server = http.createServer((req, res) => {
    sendUpstream(req, rewrite(req.headers), false, res)
  })

  // Live upgraded (WebSocket) pairs. The HTTP server hands these sockets over
  // entirely: they are no longer tracked for request completion, so their peer
  // teardown and close() have to be managed here. A pair stays tracked until
  // BOTH halves are closed — after one side ends, the other may still be
  // flushing the bytes pipe() already queued for it.
  const upgraded = new Set()

  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(connectPort, connectHost, () => {
      const headers = rewrite(req.headers)
      const lines = [req.method + ' ' + req.url + ' HTTP/1.1']
      for (const [key, value] of Object.entries(headers)) {
        if (value === undefined) continue
        if (Array.isArray(value)) for (const item of value) lines.push(key + ': ' + item)
        else lines.push(key + ': ' + value)
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head !== undefined && head.length > 0) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    let socketClosed = false
    let upstreamClosed = false
    const teardown = () => {
      upgraded.delete(teardown)
      if (!socket.destroyed) socket.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }
    upgraded.add(teardown)
    upstream.on('error', teardown)
    socket.on('error', teardown)
    // A peer that vanishes must not leave the other half (and the SSH channel
    // behind it) open. A clean upstream FIN is forwarded with end() so already
    // queued bytes still flush; the pair stays tracked until the browser half
    // closes too.
    socket.on('close', () => {
      socketClosed = true
      if (upstreamClosed) teardown()
      else upstream.destroy()
    })
    upstream.on('close', () => {
      upstreamClosed = true
      if (socketClosed) teardown()
      else socket.end()
    })
  })

  await refreshCookie()
  const listenOn = port => new Promise((resolve, reject) => {
    const onError = error => { server.removeListener('error', onError); reject(error) }
    server.on('error', onError)
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', onError); resolve() })
  })
  let port = 0
  if (Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort < 65536) {
    // Stable origin first: EADDRINUSE scans forward a little (another host's
    // gateway, or a second app instance); only a fully busy range gives up and
    // changes the origin, which loses the remote's saved session selection.
    for (let candidate = preferredPort; candidate < preferredPort + 10 && candidate < 65536; candidate++) {
      try {
        await listenOn(candidate)
        port = candidate
        break
      } catch (error) {
        if (error === undefined || error === null || error.code !== 'EADDRINUSE') throw error
      }
    }
    if (port === 0) log('gateway: port range ' + preferredPort + '.. busy, falling back to a random port — the embedded origin changes and the remote session selection is lost')
  }
  if (port === 0) await listenOn(0)
  port = server.address().port
  log('gateway on 127.0.0.1:' + port + ' -> ' + connectHost + ':' + connectPort + ' as ' + authority)

  return {
    port,
    refresh: refreshCookie,
    close: () => new Promise(resolve => {
      // server.close() drains ordinary HTTP requests. Close upgraded sockets explicitly.
      for (const teardown of upgraded) teardown()
      server.close(() => resolve())
    }),
  }
}
