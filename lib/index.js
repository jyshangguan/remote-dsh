/**
 * Host half of dsh-remote-panel-openssh: OpenSSH host bookkeeping + concurrent
 * live SSH sessions, one per connected host.
 *
 * Hosts come from ~/.ssh/config (lib/hosts.js); every remote operation rides
 * the SSH connection (lib/remote.js), so the remote keeps `dsh web` on
 * 127.0.0.1 and no helper or LAN binding is needed. A connect request returns
 * immediately with a job stage; the page polls /state while the remote is
 * checked, side-installed or started. This fork never kills or restarts a
 * remote process on its own: when taking over is unsafe the job lands in
 * 'manual-action-required' and the user decides.
 *
 * The DSH version is resolved host-side only (never trusted from the browser)
 * and gated against SUPPORTED_DSH_RANGE before /test or /connect may proceed.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { localFs } from './localfs.js'
import { SUPPORTED_DSH, SUPPORTED_DSH_RANGE, isSupportedDshVersion } from './version.js'
import { acceptWebSocket } from './ws.js'

/** Stable cordis plugin name. */
export const name = 'remote-dsh-openssh'

/** Service this plugin needs before it can register routes. */
export const inject = ['webServer']

/** Lowest supported DSH release and the full range accepted by this fork. */
export { SUPPORTED_DSH, SUPPORTED_DSH_RANGE, isSupportedDshVersion }

/** Read one candidate manifest; only the DSH CLI's own manifest counts. */
function readManifestVersion(file) {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (pkg.name !== '@deepseek-ai/dsh') return null
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : null
  } catch {
    return null
  }
}

/**
 * Resolve the running DSH version on the host. The authoritative source is
 * the profile context's installAnchor (the same fact shell-env turns into
 * DSH_INSTALL_DIR for tool shells — that env var is NOT necessarily present
 * in the host process itself). Falls back to a real DSH_INSTALL_DIR env, then
 * to resolving the CLI manifest from this module. Unresolvable reads fail
 * closed as 'unknown', which the gate rejects.
 * @param {object} [ctx] host plugin context carrying profileContext
 */
export function resolveDshVersion(ctx) {
  const candidates = []
  try {
    const anchor = ctx !== undefined && ctx !== null && typeof ctx.get === 'function'
      ? ctx.get('profileContext')?.installAnchor
      : undefined
    if (typeof anchor === 'string' && anchor !== '') {
      if (anchor.endsWith('package.json')) candidates.push(anchor)
      candidates.push(path.join(anchor, 'package.json'))
      // The anchor may be the package dir, its manifest, or a file inside it
      // (e.g. lib/bin.js): walk up a few levels and accept only the CLI manifest.
      let dir = path.dirname(anchor)
      for (let level = 0; level < 4; level++) {
        candidates.push(path.join(dir, 'package.json'))
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
  } catch { /* profileContext unavailable: fall through */ }
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir !== undefined && installDir !== '') candidates.push(path.join(installDir, 'package.json'))
  for (const file of candidates) {
    const version = readManifestVersion(file)
    if (version !== null) return version
  }
  try {
    const version = readManifestVersion(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
    if (version !== null) return version
  } catch { /* not resolvable from the plugin location */ }
  return 'unknown'
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return null }
}

/**
 * One file-manager route, mounted twice: the remote pane resolves SFTP from the
 * live session, the local pane always has the desktop filesystem. Same protocol,
 * so the browser's transfer view can treat both sides identically.
 * @param {string} base route prefix
 * @param {(payload: object, query: URLSearchParams) => object} resolve file API for this request
 */
function createFsRoute(base, resolve) {
  return {
    kind: 'prefix',
    path: base,
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://local')
      const action = url.pathname.slice(base.length).replace(/^\/+/, '')
      const method = req.method ?? 'GET'
      const fail = (status, message) => {
        if (res.headersSent) { res.destroy(); return }
        writeJson(res, status, { ok: false, error: message })
      }
      const requirePath = value => {
        if (typeof value !== 'string' || value === '') throw new Error('path is required')
        // Absolute on either platform: a drive letter or a leading slash.
        if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(value)) throw new Error('path must be absolute: ' + value)
        return value
      }

      try {
        if (method === 'GET' && action === 'list') {
          const api = resolve({}, url.searchParams)
          writeJson(res, 200, { ok: true, ...(await api.list(url.searchParams.get('path') ?? '')) })
          return
        }
        if (method === 'GET' && action === 'read') {
          const api = resolve({}, url.searchParams)
          writeJson(res, 200, { ok: true, ...(await api.read(requirePath(url.searchParams.get('path') ?? ''))) })
          return
        }
        if (method === 'GET' && action === 'download') {
          const api = resolve({}, url.searchParams)
          const target = requirePath(url.searchParams.get('path') ?? '')
          const file = await api.download(target)
          const name = target.split(/[\\/]/).pop() || 'download'
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(file.size),
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          })
          file.stream.on('error', () => { try { res.destroy() } catch { /* gone */ } })
          file.stream.pipe(res)
          return
        }
        if (method === 'POST' && action === 'upload') {
          const api = resolve({}, url.searchParams)
          const target = requirePath(url.searchParams.get('path') ?? '')
          writeJson(res, 200, { ok: true, ...(await api.upload(target, req)) })
          return
        }

        const body = await readBody(req)
        if (body === null) { fail(400, 'invalid JSON body'); return }
        const api = resolve(body, url.searchParams)

        if (method === 'POST' && action === 'write') {
          const text = typeof body.text === 'string' ? body.text : ''
          if (Buffer.byteLength(text, 'utf8') > 2 * 1024 * 1024) throw new Error('文件超过 2 MB，请用上传')
          writeJson(res, 200, { ok: true, ...(await api.write(requirePath(body.path), text)) })
          return
        }
        if (method === 'POST' && action === 'mkdir') {
          writeJson(res, 200, { ok: true, ...(await api.mkdir(requirePath(body.path))) })
          return
        }
        if (method === 'POST' && action === 'rename') {
          const result = await api.rename(requirePath(body.from), requirePath(body.to))
          writeJson(res, 200, { ok: true, ...result })
          return
        }
        if (method === 'POST' && action === 'remove') {
          const result = await api.remove(requirePath(body.path), body.recursive === true)
          writeJson(res, 200, { ok: true, ...result })
          return
        }
        fail(404, 'unknown fs action: ' + action)
      } catch (error) {
        fail(400, error instanceof Error ? error.message : String(error))
      }
    },
  }
}

/** Terminal job stages: a new connect may replace them; anything else is in flight. */
const isSettled = job => job.stage === 'ready' || job.stage === 'failed' || job.stage === 'manual-action-required'

/**
 * Build the panel's route table with injected dependencies, so tests can run
 * the whole HTTP surface without loading SSH modules.
 * @param {object} deps
 * @param {() => Promise<Array>} deps.listHosts
 * @param {(id: string) => Promise<object|null>} deps.resolveHost
 * @param {(alias: string, patch: object) => Promise<object>} deps.saveSettings
 * @param {(alias: string, hidden: boolean) => Promise<string[]>} deps.setHidden
 * @param {(entry: object, version: string) => Promise<object>} deps.probeHost
 * @param {(entry: object, options: object) => Promise<object>} deps.openSession
 * @param {(entry: object, options: object) => Promise<object>} deps.openTerminal
 * @param {() => object} deps.localFs
 * @param {string} deps.version host-resolved DSH version
 * @param {string|null} [deps.streamOrigin] webServer origin for WS URLs
 * @param {(message: string) => void} [deps.log]
 * @returns {{ routes: Array, upgrades: Array, closeAll: () => Promise<void> }}
 */
export function createApp(deps) {
  const { listHosts, resolveHost, saveSettings, setHidden, probeHost, openSession, openTerminal, localFs, version } = deps
  const streamOrigin = typeof deps.streamOrigin === 'string' ? deps.streamOrigin : null
  const log = deps.log ?? (message => console.log('[remote-dsh-openssh] ' + message))

  /** id -> { session, seq }: one entry per connected host (concurrent sessions). */
  const sessions = new Map()
  /** id -> { stage, error, detail, proxyUrl, startedAt } while connecting or settled. */
  const jobs = new Map()
  /**
   * hostId -> monotonic operation counter. Every connect/disconnect bumps only
   * that host's counter; a job whose generation is no longer current for its
   * own host was superseded and must close its own late-arriving session
   * instead of publishing it. Connecting one host never supersedes another's.
   */
  const generations = new Map()
  /**
   * Monotonic session identity: each published session gets a fresh seq, so
   * the browser can tell a kept-alive iframe's session from a rebuilt one.
   */
  let sessionSeq = 0

  // ------------------------------------------------------------- terminals
  //
  // 「终端」 sessions: one dedicated SSH connection each, fully independent
  // of the GUI sessions above. A terminal survives WS detaches (panel
  // switches) with its output mirrored into a bounded replay buffer; only an
  // explicit quit, SSH death, plugin disposal, or the unattended sweep below
  // ends it. See docs/DEVELOPMENT.md §2b.
  /** termId -> { terminal, alias, createdAt, lastDetachAt, attached } */
  const terminals = new Map()
  let termSeq = 0
  /** Unattended terminals are reclaimed after this long without a view. */
  const TERM_IDLE_MS = 2 * 60 * 60 * 1000
  const TERM_SWEEP_MS = 5 * 60 * 1000
  /** One terminal input frame cap (matches ws.js MAX_INBOUND_BYTES). */
  const TERM_INPUT_MAX = 256 * 1024

  const closeTerminal = async (termId) => {
    const record = terminals.get(termId)
    if (record === undefined) return
    terminals.delete(termId)
    await record.terminal.close().catch(() => {})
    log('terminal ' + termId + ' closed')
  }

  const termSweep = setInterval(() => {
    const now = Date.now()
    for (const [termId, record] of [...terminals]) {
      if (record.terminal.exited) { terminals.delete(termId); continue }
      if (record.attached > 0) continue
      const idleSince = record.lastDetachAt ?? record.createdAt
      if (now - idleSince > TERM_IDLE_MS) {
        void closeTerminal(termId)
        log('terminal ' + termId + ' reclaimed after unattended idle')
      }
    }
  }, TERM_SWEEP_MS)
  if (typeof termSweep.unref === 'function') termSweep.unref()

  /** Clamp an integer into [min, max]; other values fall back to `fallback`. */
  const clampInt = (value, min, max, fallback) => (
    Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback
  )

  /**
   * Vendored browser assets (xterm.js renderer), served from the plugin's own
   * route because the DSH client module table cannot supply third-party
   * browser packages. Exact names only — no path traversal by construction.
   */
  const VENDOR_TYPES = {
    'xterm.js': 'text/javascript; charset=utf-8',
    'addon-fit.js': 'text/javascript; charset=utf-8',
    'xterm.css': 'text/css; charset=utf-8',
  }
  const vendorCache = new Map()
  const readVendor = async name => {
    if (!Object.prototype.hasOwnProperty.call(VENDOR_TYPES, name)) return null
    if (vendorCache.has(name)) return vendorCache.get(name)
    const body = await fs.promises.readFile(new URL('./vendor/' + name, import.meta.url))
    const entry = { body, type: VENDOR_TYPES[name] }
    vendorCache.set(name, entry)
    return entry
  }

  /**
   * The terminal WebSocket upgrade route. The DSH webServer dispatches exact
   * upgrade paths here with the raw socket; we own the handshake and then
   * bridge: binary frames = terminal output, JSON text frames = control
   * (input/resize/quit). Detaching the socket never kills the remote shell.
   */
  const upgradeTerm = async (req, socket, head) => {
    let url
    try { url = new URL(req.url ?? '/', 'http://local') } catch { socket.destroy(); return }
    const termId = url.searchParams.get('term') ?? ''
    const record = terminals.get(termId)
    if (record === undefined) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      } catch { /* gone */ }
      socket.destroy()
      return
    }
    const ws = acceptWebSocket(req, socket, head)
    if (ws === null) return
    record.attached += 1
    let detached = false
    let detachTerminal = null
    let offExit = null
    const detach = () => {
      if (detached) return
      detached = true
      if (typeof detachTerminal === 'function') detachTerminal()
      if (typeof offExit === 'function') offExit()
      record.attached -= 1
      record.lastDetachAt = Date.now()
    }

    // Death first: an exit during attach must still reach this view.
    offExit = record.terminal.onExit(({ code }) => {
      try { ws.sendText(JSON.stringify({ t: 'e', code: code ?? null })) } catch { /* gone */ }
      try { ws.close() } catch { /* gone */ }
    })

    // Replay + live output, with socket backpressure pausing the PTY stream.
    detachTerminal = record.terminal.attach({
      sendBinary: buffer => {
        const flowing = ws.sendBinary(buffer)
        if (flowing === false) record.terminal.pause()
        return flowing
      },
      sendText: text => ws.sendText(text),
    })
    ws.onDrain(() => record.terminal.resume())

    // The view reports its fitted size on (re)connect); a missing dimension
    // leaves the remote PTY at its current size (Number(null) would be 0).
    const colsRaw = Number.parseInt(url.searchParams.get('cols') ?? '', 10)
    const rowsRaw = Number.parseInt(url.searchParams.get('rows') ?? '', 10)
    if (Number.isInteger(colsRaw) && Number.isInteger(rowsRaw)) record.terminal.resize(colsRaw, rowsRaw)

    ws.onMessage((opcode, payload) => {
      if (opcode !== 1) return // inbound binary is not part of the protocol
      let message = null
      try { message = JSON.parse(payload.toString('utf8')) } catch { return }
      if (message === null || typeof message !== 'object') return
      if (message.t === 'i' && typeof message.d === 'string' && Buffer.byteLength(message.d, 'utf8') <= TERM_INPUT_MAX) {
        record.terminal.write(message.d)
      } else if (message.t === 'r') {
        record.terminal.resize(clampInt(message.c, 2, 500, 80), clampInt(message.r, 1, 200, 24))
      } else if (message.t === 'q') {
        void closeTerminal(termId)
      }
    })
    ws.onClose(detach)
  }

  const versionGate = () => isSupportedDshVersion(version)
    ? null
    : '本插件仅支持 DSH ' + SUPPORTED_DSH_RANGE + '（当前 ' + version + '）'

  const describe = async () => (await listHosts()).map(host => {
    const job = jobs.get(host.id)
    const session = sessions.get(host.id)
    return {
      ...host,
      connected: session !== undefined,
      sessionId: session !== undefined ? session.seq : null,
      hidden: host.hidden === true,
      proxyUrl: session !== undefined ? session.session.proxyUrl : (job === undefined ? null : job.proxyUrl),
      stage: job !== undefined ? job.stage : (session !== undefined ? 'ready' : 'idle'),
      error: job === undefined ? null : job.error,
      detail: job === undefined ? null : job.detail,
      sinceMs: job === undefined ? 0 : Date.now() - job.startedAt,
    }
  })

  const closeSession = async (id) => {
    const entry = sessions.get(id)
    sessions.delete(id)
    if (entry !== undefined) await entry.session.close().catch(() => {})
  }

  /** Wrap a handler so no thrown error ever escapes to the webserver. */
  const guard = handler => async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      if (res.headersSent) { try { res.destroy() } catch { /* gone */ } return }
      writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  const runConnect = async (entry, job, gen, restart = false) => {
    const superseded = () => (generations.get(entry.id) ?? 0) !== gen || jobs.get(entry.id) !== job
    try {
      // Concurrent sessions: only this host's own previous session is replaced.
      await closeSession(entry.id)
      if (superseded()) return
      const session = await openSession(entry, {
        version,
        log,
        stage: value => { if (!superseded()) job.stage = value },
        // A Node auto-discovered during connect is persisted into the host's
        // settings, so the next connect and the 测试 probe use it directly
        // (and a stale path self-heals the same way). openSession treats a
        // failing persistence as non-fatal: logged, never connect-breaking.
        onNodeBinResolved: async nodeBin => {
          await saveSettings(entry.alias, { nodeBin })
          log('persisted auto-discovered remote nodeBin for ' + entry.alias + ': ' + nodeBin)
        },
        // 重启: the user asked to stop and re-boot the remote dsh web. The only
        // path that ever signals a remote process (SIGTERM; see remote.js).
        restart,
      })
      if (superseded()) {
        // A newer connect/disconnect won while we were opening: close our own
        // session and never publish it.
        await session.close().catch(() => {})
        return
      }
      sessions.set(entry.id, { session, seq: ++sessionSeq })
      session.onDead(() => {
        const current = sessions.get(entry.id)
        if (current === undefined || current.session !== session) return
        sessions.delete(entry.id)
        const dead = jobs.get(entry.id) ?? { startedAt: Date.now() }
        dead.stage = 'failed'
        dead.error = '远端连接已断开，请重新连接'
        dead.detail = null
        dead.proxyUrl = null
        jobs.set(entry.id, dead)
      })
      job.proxyUrl = session.proxyUrl
      job.stage = 'ready'
    } catch (error) {
      if (superseded()) return
      if (error !== null && typeof error === 'object' && error.code === 'manual-action-required') {
        job.stage = 'manual-action-required'
        job.error = error instanceof Error ? error.message : String(error)
        job.detail = error.detail ?? null
      } else {
        job.stage = 'failed'
        job.error = error instanceof Error ? error.message : String(error)
        job.detail = null
      }
      log('connect failed for ' + entry.id + ': ' + job.error)
    }
  }

  const startConnect = (entry, restart = false) => {
    const gen = (generations.get(entry.id) ?? 0) + 1
    generations.set(entry.id, gen)
    const job = { stage: restart ? 'restarting' : 'connecting', error: null, detail: null, proxyUrl: null, startedAt: Date.now() }
    jobs.set(entry.id, job)
    void runConnect(entry, job, gen, restart)
    return job
  }

  const routes = [
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/hosts',
      handler: guard(async (req, res) => {
        const method = req.method ?? 'GET'
        if (method === 'GET') { writeJson(res, 200, { hosts: await describe() }); return }
        if (method === 'POST') {
          const body = await readBody(req)
          if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
          const alias = typeof body.alias === 'string' ? body.alias : ''
          if (alias === '') { writeJson(res, 400, { error: 'alias is required' }); return }
          try {
            await saveSettings(alias, {
              webPort: body.webPort,
              profile: body.profile,
              webLog: body.webLog,
              nodeBin: body.nodeBin,
              installProxy: body.installProxy,
            })
            writeJson(res, 201, { hosts: await describe() })
          } catch (error) {
            writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        writeJson(res, 405, { error: 'method not allowed' })
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/connect',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const gate = versionGate()
        if (gate !== null) { writeJson(res, 409, { error: gate }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') { writeJson(res, 400, { error: 'id is required' }); return }
        const entry = await resolveHost(id)
        if (entry === null) { writeJson(res, 404, { error: '未找到主机 ' + id }); return }
        if (entry.hidden === true) { writeJson(res, 409, { error: '主机已隐藏，请先在面板中恢复' }); return }
        // Idempotent reconnect: a healthy session stays untouched (no
        // generation bump, no teardown) so the panel can keep its iframe.
        const live = sessions.get(id)
        if (live !== undefined) {
          writeJson(res, 200, {
            stage: 'ready',
            alreadyConnected: true,
            proxyUrl: live.session.proxyUrl,
            sessionId: live.seq,
            sinceMs: 0,
            hosts: await describe(),
          })
          return
        }
        const existing = jobs.get(id)
        if (existing !== undefined && !isSettled(existing)) {
          writeJson(res, 202, { stage: existing.stage, sinceMs: Date.now() - existing.startedAt, hosts: await describe() })
          return
        }
        const job = startConnect(entry)
        writeJson(res, 202, { stage: job.stage, sinceMs: 0, hosts: await describe() })
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/restart',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const gate = versionGate()
        if (gate !== null) { writeJson(res, 409, { error: gate }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') { writeJson(res, 400, { error: 'id is required' }); return }
        const entry = await resolveHost(id)
        if (entry === null) { writeJson(res, 404, { error: '未找到主机 ' + id }); return }
        if (entry.hidden === true) { writeJson(res, 409, { error: '主机已隐藏，请先在面板中恢复' }); return }
        const existing = jobs.get(id)
        if (existing !== undefined && !isSettled(existing)) {
          writeJson(res, 409, { error: '该主机已有连接任务在进行，请稍候再重启' })
          return
        }
        // Always supersedes: runConnect closes the live session first, then
        // openSession({ restart: true }) SIGTERMs the port-matching dsh web
        // and boots it again (see remote.js stopRemoteWeb).
        const job = startConnect(entry, true)
        writeJson(res, 202, { stage: job.stage, sinceMs: 0, hosts: await describe() })
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/disconnect',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id !== '') {
          generations.set(id, (generations.get(id) ?? 0) + 1)
          jobs.delete(id)
          await closeSession(id)
        }
        writeJson(res, 200, { hosts: await describe() })
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/hide',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') { writeJson(res, 400, { error: 'id is required' }); return }
        if (typeof body.hidden !== 'boolean') { writeJson(res, 400, { error: 'hidden must be a boolean' }); return }
        const entry = await resolveHost(id)
        if (entry === null) { writeJson(res, 404, { error: '未找到主机 ' + id }); return }
        const job = jobs.get(id)
        if (body.hidden === true && (sessions.has(id) || (job !== undefined && !isSettled(job)))) {
          writeJson(res, 409, { error: '主机已连接或正在连接，请先断开再隐藏' })
          return
        }
        try {
          await setHidden(entry.alias, body.hidden)
          writeJson(res, 200, { hosts: await describe() })
        } catch (error) {
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/state',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        writeJson(res, 200, { hosts: await describe() })
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/test',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const gate = versionGate()
        if (gate !== null) { writeJson(res, 409, { error: gate }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') { writeJson(res, 400, { error: 'id is required' }); return }
        const entry = await resolveHost(id)
        if (entry === null) { writeJson(res, 404, { error: '未找到主机 ' + id }); return }
        try {
          writeJson(res, 200, await probeHost(entry, version))
        } catch (error) {
          writeJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/term/open',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') { writeJson(res, 400, { error: 'id is required' }); return }
        const entry = await resolveHost(id)
        if (entry === null) { writeJson(res, 404, { error: '未找到主机 ' + id }); return }
        // A terminal needs only SSH — no remote DSH, so no version gate here.
        const cols = clampInt(body.cols, 2, 500, 80)
        const rows = clampInt(body.rows, 1, 200, 24)
        try {
          const terminal = await openTerminal(entry, { cols, rows, log })
          const termId = 'term-' + (++termSeq)
          terminals.set(termId, { terminal, alias: entry.alias, createdAt: Date.now(), lastDetachAt: null, attached: 0 })
          log('terminal ' + termId + ' opened for ' + id)
          writeJson(res, 200, { ok: true, termId, streamOrigin, cols, rows })
        } catch (error) {
          writeJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }),
    },
    {
      kind: 'exact',
      path: '/api/remote-dsh-openssh/term/close',
      handler: guard(async (req, res) => {
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readBody(req)
        if (body === null) { writeJson(res, 400, { error: 'invalid JSON body' }); return }
        const termId = typeof body.termId === 'string' ? body.termId : ''
        if (termId === '') { writeJson(res, 400, { error: 'termId is required' }); return }
        await closeTerminal(termId)
        writeJson(res, 200, { ok: true })
      }),
    },
    {
      kind: 'prefix',
      path: '/api/remote-dsh-openssh/vendor',
      handler: guard(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://local')
        const name = url.pathname.slice('/api/remote-dsh-openssh/vendor'.length).replace(/^\/+/, '')
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        let entry = null
        try { entry = await readVendor(name) } catch { /* missing on disk */ }
        if (entry === null) { writeJson(res, 404, { error: 'vendor asset not found: ' + name }); return }
        res.writeHead(200, {
          'content-type': entry.type,
          'cache-control': 'no-store',
          'content-length': String(entry.body.length),
        })
        res.end(entry.body)
      }),
    },
    createFsRoute('/api/remote-dsh-openssh/fs', (payload, query) => {
      const id = typeof payload.id === 'string' ? payload.id : (query.get('id') ?? '')
      const entry = sessions.get(id)
      if (entry === undefined) throw new Error('主机未连接，请先连接后再浏览文件')
      return entry.session.fs
    }),
    createFsRoute('/api/remote-dsh-openssh/local', () => localFs()),
  ]

  const closeAll = async () => {
    clearInterval(termSweep)
    for (const key of [...generations.keys()]) generations.set(key, generations.get(key) + 1)
    jobs.clear()
    const entries = [...sessions.values()]
    sessions.clear()
    const terminalRecords = [...terminals.values()]
    terminals.clear()
    await Promise.all([
      ...entries.map(entry => entry.session.close().catch(() => {})),
      ...terminalRecords.map(record => record.terminal.close().catch(() => {})),
    ])
  }

  return {
    routes,
    upgrades: [
      {
        path: '/api/remote-dsh-openssh/term-ws',
        // Raw socket, not a response: destroy on any failure (the webserver
        // also destroys on a rejected handler; both paths are safe).
        handler: async (req, socket, head) => {
          try {
            await upgradeTerm(req, socket, head)
          } catch (error) {
            log('terminal ws upgrade failed: ' + (error instanceof Error ? error.message : String(error)))
            try { socket.destroy() } catch { /* already gone */ }
          }
        },
      },
    ],
    closeAll,
  }
}

/**
 * Mount the panel's routes. The SSH-facing modules load dynamically inside
 * apply so importing this file (tests, tooling) never pulls in ssh2.
 * @param ctx - host plugin context carrying webServer.
 */
export function apply(ctx) {
  const ready = Promise.all([import('./hosts.js'), import('./remote.js'), import('./term.js')]).then(([hosts, remote, term]) => createApp({
    listHosts: hosts.listHosts,
    resolveHost: hosts.resolveHost,
    saveSettings: hosts.saveSettings,
    setHidden: hosts.setHidden,
    probeHost: remote.probeHost,
    openSession: remote.openSession,
    openTerminal: term.openTerminal,
    localFs,
    version: resolveDshVersion(ctx),
    streamOrigin: typeof ctx.webServer.getOrigin === 'function' ? ctx.webServer.getOrigin() : null,
    log: message => console.log('[remote-dsh-openssh] ' + message),
  }))
  try {
    ctx.effect(() => {
      let app = null
      let disposers = []
      let disposed = false
      void ready.then(value => {
        app = value
        if (disposed) { void app.closeAll(); return }
        disposers = [
          ...app.routes.map(route => ctx.webServer.register(route)),
          ...app.upgrades.map(route => ctx.webServer.registerUpgrade(route)),
        ]
      }).catch(error => {
        console.warn('[remote-dsh-openssh] route registration failed:', error)
      })
      return () => {
        disposed = true
        for (const dispose of disposers) dispose()
        if (app !== null) void app.closeAll()
      }
    }, 'remote-dsh-openssh: routes')
  } catch (error) {
    console.warn('[remote-dsh-openssh] route registration failed:', error)
  }
}
