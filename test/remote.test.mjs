/**
 * Tests for lib/remote.js — the attach-only, never-destructive remote session.
 *
 * A fake ssh2 client (EventEmitter with exec/end/forwardOut) scripts responses
 * by regex on the command text, so every assertion is about the COMMANDS issued
 * and the lifecycle, with no real SSH, no ssh2 import and no remote effects.
 * The gateway, SFTP, sleep and token-validation transport are all injected.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import net from 'node:net'
import http from 'node:http'
import test from 'node:test'
import assert from 'node:assert/strict'
import { ManualActionRequired, openSession, probeHost, run, probeWebPort, webServers, portInUse, gatewayPortFor } from '../lib/remote.js'

const BASE = '$HOME/.local/share/dsh-remote-panel-openssh'
const LOCK = BASE + '/locks/web-18080.lock'
const RUNTIME = BASE + '/runtime/0.3.0'
const COOKIE = { statusCode: 303, headers: { 'set-cookie': ['dsh_auth=abc; Path=/; HttpOnly; SameSite=Strict'] } }
const REJECT = { statusCode: 401, headers: {} }

const ENTRY = { id: 'openssh:myhost', alias: 'myhost', webPort: 18080, profile: 'web', webLog: null, installProxy: '' }

/** The fork's cardinal rule: no command may ever contain `kill`. */
function assertNoKill(commands) {
  for (const command of commands) {
    assert.ok(!/kill/i.test(command), 'kill command issued: ' + command)
  }
}

/** Assert a probe Host run issued no mutating commands at all. */
function assertReadOnly(commands) {
  for (const command of commands) {
    assert.ok(!/mkdir|npm |nohup|rm -rf|test -e|\.lock|kill/i.test(command), 'mutating command in probe: ' + command)
  }
}

/**
 * Fake ssh2 client. `script` is an ordered list of [regex, reply] where reply is
 * { code, stdout, stderr } or a function(command) returning one. First match
 * wins; unmatched commands resolve empty/success.
 *
 * `forwardOut` overrides the tunnel transport: default fails every channel, a
 * test can hand back a real loopback stream or reproduce ssh2's synchronous
 * "Not connected" throw.
 */
function fakeClient(script, { forwardOut } = {}) {
  const client = new EventEmitter()
  const commands = []
  client.commands = commands
  client.ended = 0
  client.forwardCalls = 0
  client.exec = (command, cb) => {
    commands.push(command)
    let reply = { code: 0, stdout: '', stderr: '' }
    for (const [pattern, value] of script) {
      if (pattern.test(command)) {
        reply = typeof value === 'function' ? value(command) : value
        break
      }
    }
    const stream = new EventEmitter()
    stream.stderr = new EventEmitter()
    queueMicrotask(() => {
      cb(null, stream)
      if (reply.stdout) stream.emit('data', reply.stdout)
      if (reply.stderr) stream.stderr.emit('data', reply.stderr)
      stream.emit('close', reply.code ?? 0)
    })
  }
  client.end = () => { client.ended++ }
  client.forwardOut = (srcHost, srcPort, dstHost, dstPort, cb) => {
    client.forwardCalls++
    if (typeof forwardOut === 'function') return forwardOut(srcHost, srcPort, dstHost, dstPort, cb)
    cb(new Error('fake: no forward'))
  }
  return client
}

/** Injected deps + observable state. `verdicts` is mutable between calls. */
function makeDeps(client, { verdicts = {}, defaultVerdict = REJECT } = {}) {
  const state = { connectArgs: [], gatewayOptions: [], gatewayClosed: 0, fsClosed: 0, fsCreated: 0, httpCalls: [], tokensReturned: [] }
  let gatewayPort = 41000
  const deps = {
    connectClient: async entry => { state.connectArgs.push(entry); return client },
    createGateway: async options => {
      state.gatewayOptions.push(options)
      const token = await options.tokenProvider()
      state.tokensReturned.push(token)
      return { port: gatewayPort++, refresh: async () => {}, close: async () => { state.gatewayClosed++ } }
    },
    remoteFs: () => { state.fsCreated++; return { close: () => { state.fsClosed++ }, list: async () => ({ entries: [] }) } },
    sleep: async () => {},
    httpRequest: async request => {
      state.httpCalls.push(request)
      const token = new URL('http://local' + request.path).searchParams.get('token')
      const verdict = verdicts[token] ?? defaultVerdict
      return typeof verdict === 'function' ? verdict(request) : verdict
    },
  }
  return { deps, state }
}

// Convenience reply builders (ordered most-specific first where it matters).
const nodeReply = (v = 'v24.22.3') => [/^node -v/, { code: 0, stdout: v + '\n', stderr: '' }]
const probeReply = code => [/^curl /, { code: 0, stdout: code, stderr: '' }]
const pgrepReply = (stdout = '') => [/pgrep -f/, { code: 0, stdout, stderr: '' }]
const portReply = (count = '0') => [/ss -ltn/, { code: 0, stdout: count + '\n', stderr: '' }]
const sideReply = v => [/node_modules\/\.bin\/dsh" --version/, { code: 0, stdout: v === '' ? '' : v + '\n', stderr: '' }]
const lsReply = (names = []) => [/^ls -1t/, { code: 0, stdout: names.length ? names.join('\n') + '\n' : '', stderr: '' }]
const npmPathReply = () => [/command -v npm/, { code: 0, stdout: '/usr/bin/npm\n', stderr: '' }]
const installMkdirReply = () => [/^mkdir -p "[^"]*\/runtime\//, { code: 0, stdout: '', stderr: '' }]
const npmReply = () => [/npm i --prefix/, { code: 0, stdout: 'added 1 package in 2s\n', stderr: '' }]
const lockReply = (code = 0) => [/&& mkdir ".*\.lock"/, { code, stdout: '', stderr: '' }]
const testEReply = (code = 1) => [/^test -e/, { code, stdout: '', stderr: '' }]
const pidMarkerReply = () => [/\.lock\/pid"/, { code: 0, stdout: '', stderr: '' }]
const rmReply = () => [/^rm -rf ".*\.lock"/, { code: 0, stdout: '', stderr: '' }]
const tailReply = (text = '') => [/^tail -n 5/, { code: 0, stdout: text === '' ? '' : text + '\n', stderr: '' }]

/** grep reply: tokenFn(path) -> token values in file order (oldest first). */
const grepReply = tokenFn => [/^grep -o "token=/, command => {
  const match = /"([^"]+)" 2>/.exec(command)
  const path = match === null ? '' : match[1]
  const tokens = tokenFn(path) ?? []
  return { code: 0, stdout: tokens.length ? tokens.join('\n') + '\n' : '', stderr: '' }
}]

/** One /proc row as the listing command would print it. */
const row = (pid, started, args) => pid + '|' + started + '|' + args

const OUR_LOG = 'web-18080-20261122T000000000Z-abc123.log'
const OUR_LOG_PATH = BASE + '/logs/' + OUR_LOG
const LIVE_ARGS = 'node /home/u/.local/share/dsh-remote-panel-openssh/runtime/0.3.0/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web web --host 127.0.0.1 --port 18080 --no-open'

/** Attach-path script: a live web with one readable token in our log. */
const attachScript = (token = 'tok') => [
  probeReply('200'),
  pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'),
  portReply('1'),
  lsReply([OUR_LOG]),
  grepReply(path => path === OUR_LOG_PATH ? [token] : []),
]

/** Bridge the tunnel to a real loopback TCP target (the fake "SSH" transport). */
function loopbackForwardOut(targetPort) {
  return (srcHost, srcPort, dstHost, dstPort, cb) => {
    const stream = net.connect(targetPort, '127.0.0.1')
    const onConnect = () => { stream.removeListener('error', onError); cb(null, stream) }
    const onError = error => { stream.removeListener('connect', onConnect); cb(error) }
    stream.once('connect', onConnect)
    stream.once('error', onError)
  }
}

/** Connect a real socket to the tunnel port; resolves once connected. */
function connectTunnel(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    const onConnect = () => {
      socket.removeListener('error', onError)
      socket.on('error', () => { /* asserted through 'close' */ })
      resolve(socket)
    }
    const onError = error => { socket.removeListener('connect', onConnect); reject(error) }
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

/** Resolve once the socket is closed, however it got there. */
function closed(socket) {
  return new Promise(resolve => {
    if (socket.destroyed) { resolve(); return }
    socket.once('close', () => resolve())
  })
}

/** Resolve the next chunk the socket delivers, as text. */
function nextChunk(socket) {
  return new Promise(resolve => {
    const onData = chunk => { socket.removeListener('data', onData); resolve(String(chunk)) }
    socket.on('data', onData)
  })
}

/** Try a loopback connect: 'connected', or the code that refused it. */
function connectOutcome(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('error', error => resolve(error.code))
    socket.once('connect', () => { socket.destroy(); resolve('connected') })
  })
}

/** Poll until check() is true (loopback accept callbacks land a tick later). */
async function waitFor(check, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('timed out waiting for ' + label)
}

/** Listen on an ephemeral loopback port and return it. */
function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

// ---------------------------------------------------------------------------
test('run collects stdout, stderr and exit code', async () => {
  const client = fakeClient([[/^echo/, { code: 3, stdout: 'out\n', stderr: 'err\n' }]])
  const result = await run(client, 'echo hi')
  assert.deepEqual(result, { code: 3, stdout: 'out\n', stderr: 'err\n' })
  assertNoKill(client.commands)
})

test('run reports exec errors as code -1', async () => {
  const client = new EventEmitter()
  client.exec = (command, cb) => cb(new Error('boom'))
  const result = await run(client, 'anything')
  assert.equal(result.code, -1)
  assert.equal(result.stderr, 'boom')
})

test('probeWebPort builds a loopback curl and trims the status', async () => {
  const client = fakeClient([probeReply('303')])
  assert.equal(await probeWebPort(client, 18080), '303')
  assert.match(client.commands[0], /curl .*http:\/\/127\.0\.0\.1:18080\//)
  assertNoKill(client.commands)
})

test('portInUse reads the ss/netstat count', async () => {
  assert.equal(await portInUse(fakeClient([portReply('2')]), 18080), true)
  assert.equal(await portInUse(fakeClient([portReply('0')]), 18080), false)
})

test('webServers parses --profile variants and respects the port boundary', async () => {
  const stdout = [
    row(100, 1700000000, 'node /x/dsh --profile web web --host 127.0.0.1 --port 18080 --no-open'),
    row(200, 1700000001, 'node /x/dsh web --port=18080'),
    row(300, 1700000002, 'node /x/dsh --profile other web --port 19090'),
    row(400, 1700000003, 'node /x/dsh --profile web web --port 180801'),
    row(500, 1700000004, 'sh -c pgrep -f dsh web --port 18080'),
    // rc.3 form: no `web` positional, the web app flags follow --profile.
    row(600, 1700000005, 'node /x/dsh --profile web --host 127.0.0.1 --port 18080 --no-open'),
  ].join('\n') + '\n'
  const client = fakeClient([pgrepReply(stdout)])
  const servers = await webServers(client, 18080)
  assert.deepEqual(servers.map(s => s.pid), [100, 200, 600])
  assert.equal(servers[0].startedAt, 1700000000)
  assertNoKill(client.commands)
})

test('dsh web scan is scoped to the connecting user (no cross-user false conflict)', async () => {
  // On a multi-user server another user's `dsh web` has its own DSH_HOME and
  // must not trigger the same-profile guard. The scan therefore restricts
  // pgrep to the connecting uid; a system-wide scan was the false-positive bug.
  const client = fakeClient([pgrepReply('')])
  await webServers(client, 18080)
  assert.ok(client.commands.some(c => /pgrep -f -u "\$\(id -u\)"/.test(c)), 'process scan must be uid-scoped')
  assertNoKill(client.commands)
})

// ---------------------------------------------------------------------------
test('attach: alive port + valid token builds the gateway with no install/spawn', async () => {
  const client = fakeClient([
    nodeReply(),
    probeReply('200'),
    pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'),
    portReply('1'),
    lsReply([OUR_LOG]),
    grepReply(path => path === OUR_LOG_PATH ? ['attachtok'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { attachtok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })

  assert.equal(state.gatewayOptions.length, 1)
  assert.equal(state.gatewayOptions[0].authority, '127.0.0.1:18080')
  assert.equal(state.gatewayOptions[0].connectHost, '127.0.0.1')
  assert.ok(Number.isInteger(state.gatewayOptions[0].connectPort) && state.gatewayOptions[0].connectPort > 0)
  assert.deepEqual(state.tokensReturned, ['attachtok'])
  assert.deepEqual(state.connectArgs, [{ sshAlias: 'myhost' }])
  assert.match(session.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.ok(session.fs)

  // Attach is read-only: no install, no spawn, no lock, no version probe, no kill.
  for (const command of client.commands) {
    assert.ok(!/npm|nohup|mkdir|rm -rf|test -e|--version|\.lock/i.test(command), 'mutating command in attach: ' + command)
  }
  assertNoKill(client.commands)
  await session.close()
  assert.equal(state.gatewayClosed, 1)
  assert.equal(state.fsClosed, 1)
  assert.ok(client.ended >= 1)
})

test('attach ignores the remote default Node version (running server has its own runtime)', async () => {
  // Real-world case: the remote login shell's `node` is an old system build
  // (v12) while the running dsh web uses nvm's v24. Attaching must not check
  // the default node at all — only install-and-start needs it.
  const client = fakeClient([
    probeReply('200'),
    pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'),
    portReply('1'),
    lsReply([OUR_LOG]),
    grepReply(path => path === OUR_LOG_PATH ? ['attachtok'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { attachtok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  assert.match(session.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  assert.deepEqual(state.tokensReturned, ['attachtok'])
  for (const command of client.commands) {
    assert.ok(!/^node -v/.test(command), 'attach must not probe the default node: ' + command)
    assert.ok(!/npm|nohup|mkdir|rm -rf|test -e|--version|\.lock/i.test(command), 'mutating command in attach: ' + command)
  }
  assertNoKill(client.commands)
  await session.close()
})

test('existing web + no valid token -> ManualActionRequired, never a restart', async () => {
  const client = fakeClient([
    nodeReply(),
    probeReply('200'),
    pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'),
    portReply('1'),
    lsReply([OUR_LOG]),
    grepReply(path => path === OUR_LOG_PATH ? ['badtok'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { badtok: REJECT } })
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.equal(error.code, 'manual-action-required')
    assert.equal(error.message, '无法从日志取得有效启动令牌')
    assert.deepEqual(error.detail.pids, [1234])
    assert.match(error.detail.hint, /本插件不会自动重启实例/)
    return true
  })
  for (const command of client.commands) {
    assert.ok(!/nohup|npm|mkdir|rm -rf/i.test(command), 'restart/install attempted: ' + command)
  }
  assertNoKill(client.commands)
  assert.equal(state.gatewayOptions.length, 1)
  assert.equal(state.gatewayClosed, 0)
  assert.ok(client.ended >= 1)
})

test('port answering non-DSH (404) -> ManualActionRequired', async () => {
  const client = fakeClient([nodeReply(), probeReply('404'), pgrepReply(), portReply('1')])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.equal(error.message, '端口被非 DSH 服务占用')
    return true
  })
  assert.ok(!client.commands.some(c => /nohup|npm|mkdir/i.test(c)))
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('port occupied but silent after retries -> ManualActionRequired', async () => {
  const client = fakeClient([nodeReply(), probeReply('000'), pgrepReply(), portReply('1')])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.equal(error.message, '端口被非 DSH 服务占用')
    return true
  })
  assert.ok(!client.commands.some(c => /nohup|npm/i.test(c)))
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('same-profile instance on another port -> ManualActionRequired, no spawn', async () => {
  const other = row(777, 1700000000, 'node /x/dsh --profile web web --host 127.0.0.1 --port 19090 --no-open')
  const client = fakeClient([nodeReply(), probeReply('000'), pgrepReply(other + '\n'), portReply('0')])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.match(error.message, /profile「web」/)
    assert.deepEqual(error.detail.pids, [777])
    return true
  })
  assert.ok(!client.commands.some(c => /nohup|npm|mkdir|\.lock/i.test(c)), 'spawn/lock attempted despite conflict')
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('fresh start: missing side runtime installs ONLY into our prefix, spawns safely, locks then releases', async () => {
  let spawned = false
  let spawnedLogPath = ''
  let sideCalls = 0
  const client = fakeClient([
    nodeReply(),
    [/^curl /, () => ({ code: 0, stdout: spawned ? '200' : '000', stderr: '' })],
    pgrepReply(),
    portReply('0'),
    [/node_modules\/\.bin\/dsh" --version/, () => { sideCalls++; return { code: 0, stdout: sideCalls === 1 ? '' : '0.3.0\n', stderr: '' } }],
    npmPathReply(),
    installMkdirReply(),
    npmReply(),
    lockReply(0),
    testEReply(1),
    [/nohup env/, command => {
      spawned = true
      const match = /> "([^"]+)" 2>&1/.exec(command)
      spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(),
    rmReply(),
    [/^ls -1t/, () => ({ code: 0, stdout: spawnedLogPath === '' ? '' : spawnedLogPath.split('/').pop() + '\n', stderr: '' })],
    grepReply(path => path === spawnedLogPath ? ['freshtok'] : []),
    tailReply(),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { freshtok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  const commands = client.commands

  // Install targets only the side-runtime prefix; never a global/bin install.
  const npm = commands.find(c => /npm i --prefix/.test(c))
  assert.ok(npm, 'npm install issued')
  assert.ok(npm.includes('--prefix "' + RUNTIME + '"'), 'prefix is our runtime dir: ' + npm)
  assert.ok(npm.includes('@deepseek-ai/dsh@0.3.0'))
  assert.ok(npm.includes('--no-audit --no-fund'))
  assert.ok(!/\.local\/bin/.test(commands.join('\n')), 'wrote ~/.local/bin')
  assert.ok(!/npm i -g|npm install -g|--global/.test(commands.join('\n')), 'global npm install')
  const installMkdir = commands.find(c => /^mkdir -p "[^"]*\/runtime\//.test(c))
  assert.ok(installMkdir.includes('"' + RUNTIME + '"'))

  // Spawn command shape.
  const spawn = commands.find(c => /nohup env/.test(c))
  assert.ok(spawn.includes('DSH_HOME="$HOME/.dsh"'), 'DSH_HOME not pinned')
  assert.ok(spawn.includes('--profile web'))
  // rc.3: no `web` positional after --profile (the app rejects it).
  assert.ok(!/--profile web web/.test(spawn), 'stale web positional in spawn: ' + spawn)
  assert.ok(spawn.includes('--profile web --host 127.0.0.1'), 'web app flags must follow --profile directly')
  assert.ok(spawn.includes('umask 077'))
  assert.ok(spawn.includes('--host 127.0.0.1'))
  assert.ok(spawn.includes('--port 18080'))
  assert.ok(spawn.includes('--no-open'))
  assert.ok(spawn.includes('"' + RUNTIME + '/node_modules/.bin/dsh"'))
  assert.ok(spawn.includes('> "' + spawnedLogPath + '" 2>&1'))
  assert.match(spawnedLogPath, /\/logs\/web-18080-\d{8}T\d{9}Z-[a-z0-9]{6}\.log$/)

  // The log is brand-new: a read-only test -e preceded the spawn and said absent.
  const testIndex = commands.findIndex(c => c === 'test -e "' + spawnedLogPath + '"')
  const spawnIndex = commands.indexOf(spawn)
  assert.ok(testIndex >= 0 && testIndex < spawnIndex, 'log existence not checked before spawn')

  // Lock acquired (atomic mkdir) before spawn, released (exact rm) after.
  const lockIndex = commands.findIndex(c => c.includes('&& mkdir "' + LOCK + '"'))
  const rmIndex = commands.findIndex(c => c === 'rm -rf "' + LOCK + '"')
  assert.ok(lockIndex >= 0 && lockIndex < spawnIndex, 'lock not acquired before spawn')
  assert.ok(rmIndex > spawnIndex, 'lock not released after spawn')
  assert.equal(commands.filter(c => /^rm -rf/.test(c)).length, 1)

  assert.deepEqual(state.tokensReturned, ['freshtok'])
  assertNoKill(commands)
  await session.close()
  assert.ok(client.ended >= 1)
})

test('nodeBin: install/spawn/version commands prepend the configured remote bin dir', async () => {
  let spawned = false
  let spawnedLogPath = ''
  let sideCalls = 0
  const NODEBIN = '$HOME/.nvm/versions/node/v24.22.3/bin'
  const client = fakeClient([
    [/node -v/, { code: 0, stdout: 'v24.22.3\n', stderr: '' }],
    [/^curl /, () => ({ code: 0, stdout: spawned ? '200' : '000', stderr: '' })],
    pgrepReply(),
    portReply('0'),
    [/node_modules\/\.bin\/dsh" --version/, () => { sideCalls++; return { code: 0, stdout: sideCalls === 1 ? '' : '0.3.0\n', stderr: '' } }],
    [/command -v npm/, { code: 0, stdout: NODEBIN + '/npm\n', stderr: '' }],
    installMkdirReply(),
    npmReply(),
    lockReply(0),
    testEReply(1),
    [/nohup env/, command => {
      spawned = true
      const match = /> "([^"]+)" 2>&1/.exec(command)
      spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(),
    rmReply(),
    [/^ls -1t/, () => ({ code: 0, stdout: spawnedLogPath === '' ? '' : spawnedLogPath.split('/').pop() + '\n', stderr: '' })],
    grepReply(path => path === spawnedLogPath ? ['nvtok'] : []),
    tailReply(),
  ])
  const { deps } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const entry = { ...ENTRY, nodeBin: '~/.nvm/versions/node/v24.22.3/bin' }
  const session = await openSession(entry, { version: '0.3.0', deps })
  const commands = client.commands

  // node/npm/version probes carry the explicit PATH prefix.
  const nodeProbe = commands.find(c => /node -v/.test(c))
  assert.ok(nodeProbe.startsWith('env PATH="' + NODEBIN + ':$PATH"'), 'node probe not prefixed: ' + nodeProbe)
  const npm = commands.find(c => /npm i --prefix/.test(c))
  assert.ok(npm.startsWith('env PATH="' + NODEBIN + ':$PATH"'), 'npm install not prefixed: ' + npm)
  const versionProbe = commands.find(c => /node_modules\/\.bin\/dsh" --version/.test(c))
  assert.ok(versionProbe.startsWith('env PATH="' + NODEBIN + ':$PATH"'), 'version probe not prefixed: ' + versionProbe)

  // Spawn PATH puts the side runtime first, then nodeBin, then the login PATH.
  const spawn = commands.find(c => /nohup env/.test(c))
  assert.ok(spawn.includes('PATH="' + RUNTIME + '/node_modules/.bin:' + NODEBIN + ':$PATH"'), 'spawn PATH wrong: ' + spawn)
  assert.ok(spawn.includes('DSH_HOME="$HOME/.dsh"'))
  assertNoKill(commands)
  await session.close()
})

// ---------------------------------------------------------------------------
// Node auto-discovery: nvm/fnm/... only load in interactive shells, so the
// non-interactive PATH node can be an old system one while the user's login
// shell has a supported Node. Discovery rescues the connect.

test('gatewayPortFor: stable in-range port per alias (the iframe origin must survive reconnects)', async () => {
  const a = gatewayPortFor('myhost')
  const b = gatewayPortFor('myhost')
  const other = gatewayPortFor('otherhost')
  assert.equal(a, b, 'same alias must map to the same port')
  assert.ok(Number.isInteger(a) && a >= 41000 && a <= 41899, 'port outside the 41000..41899 range: ' + a)
  assert.ok(Number.isInteger(other) && other >= 41000 && other <= 41899)
})

test('openSession asks the gateway for the stable per-host port', async () => {
  const flow = discoveryFlow({ paths: [], versions: {}, defaultNode: 'v24.22.3' })
  const client = fakeClient(flow.script)
  const { deps, state } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  assert.ok(state.gatewayOptions.length >= 1, 'no gateway created')
  for (const options of state.gatewayOptions) {
    assert.equal(options.preferredPort, gatewayPortFor('myhost'), 'gateway not given the stable port')
  }
  assertNoKill(client.commands)
  await session.close()
})

/**
 * Full install-and-start script where the default PATH node fails the check
 * and discovery must rescue the connect. `paths` are the listed candidates,
 * `versions` map candidate node path -> `node -v` output, `prefixedNode` is
 * what PATH-prefixed probes report once a candidate is chosen.
 */
function discoveryFlow({ defaultNode = 'v18.19.1', home = '/home/u', paths = [], versions = {}, prefixedNode = 'v24.22.3' } = {}) {
  const state = { spawned: false, spawnedLogPath: '', sideCalls: 0 }
  const script = [
    [/^node -v/, { code: 0, stdout: defaultNode === '' ? '' : defaultNode + '\n', stderr: '' }],
    [/-maxdepth/, { code: 0, stdout: [home, ...paths].join('\n') + '\n', stderr: '' }],
    [/bin\/node" -v/, command => {
      const match = /"([^"]+)" -v/.exec(command)
      const version = match === null ? undefined : versions[match[1]]
      return { code: 0, stdout: version === undefined ? '' : version + '\n', stderr: '' }
    }],
    [/node -v/, { code: 0, stdout: prefixedNode + '\n', stderr: '' }],
    [/^curl /, () => ({ code: 0, stdout: state.spawned ? '200' : '000', stderr: '' })],
    pgrepReply(),
    portReply('0'),
    [/node_modules\/\.bin\/dsh" --version/, () => { state.sideCalls++; return { code: 0, stdout: state.sideCalls === 1 ? '' : '0.3.0\n', stderr: '' } }],
    [/command -v npm/, { code: 0, stdout: '/usr/bin/npm\n', stderr: '' }],
    installMkdirReply(),
    npmReply(),
    lockReply(0),
    testEReply(1),
    [/nohup env/, command => {
      state.spawned = true
      const match = /> "([^"]+)" 2>&1/.exec(command)
      state.spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(),
    rmReply(),
    [/^ls -1t/, () => ({ code: 0, stdout: state.spawnedLogPath === '' ? '' : state.spawnedLogPath.split('/').pop() + '\n', stderr: '' })],
    grepReply(path => path === state.spawnedLogPath ? ['nvtok'] : []),
    tailReply(),
  ]
  return { script, state }
}

test('node discovery: unsupported default node falls back to an nvm node end-to-end', async () => {
  const NVM = '/home/u/.nvm/versions/node/v24.22.3/bin'
  const flow = discoveryFlow({ paths: [NVM + '/node'], versions: { [NVM + '/node']: 'v24.22.3' } })
  const client = fakeClient(flow.script)
  const resolved = []
  const { deps } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const session = await openSession(ENTRY, {
    version: '0.3.0', deps,
    onNodeBinResolved: async dir => { resolved.push(dir) },
  })
  const commands = client.commands

  // Bare check first, then the read-only listing and the candidate probe.
  assert.ok(commands.includes('node -v 2>/dev/null'), 'bare default node probe missing')
  const listing = commands.find(c => /-maxdepth/.test(c))
  assert.ok(listing !== undefined && listing.includes('find '), 'discovery listing missing')
  // No unquoted glob: zsh aborts a whole command whose glob has no matches
  // (the remote login shell may be zsh, e.g. the KIAA servers).
  assert.ok(!listing.replace(/'[^']*'/g, '').includes('*'), 'unquoted glob in listing: ' + listing)
  assert.ok(commands.includes('"' + NVM + '/node" -v 2>/dev/null'), 'candidate probe missing')

  // The discovered bin dir is reported to the caller in ~/ form for the store.
  assert.deepEqual(resolved, ['~/.nvm/versions/node/v24.22.3/bin'])

  // Everything downstream carries the discovered PATH prefix.
  const npm = commands.find(c => /npm i --prefix/.test(c))
  assert.ok(npm.startsWith('env PATH="' + NVM + ':$PATH"'), 'npm install not prefixed: ' + npm)
  const versionProbe = commands.find(c => /node_modules\/\.bin\/dsh" --version/.test(c))
  assert.ok(versionProbe.startsWith('env PATH="' + NVM + ':$PATH"'), 'version probe not prefixed: ' + versionProbe)
  const spawn = commands.find(c => /nohup env/.test(c))
  assert.ok(spawn.includes('PATH="' + RUNTIME + '/node_modules/.bin:' + NVM + ':$PATH"'), 'spawn PATH wrong: ' + spawn)
  assertNoKill(commands)
  await session.close()
})

test('node discovery: probes newest-looking candidates first and picks the highest supported', async () => {
  const V20 = '/home/u/.nvm/versions/node/v20.1.0/bin'
  const V22 = '/home/u/.nvm/versions/node/v22.19.0/bin'
  const V23 = '/home/u/.nvm/versions/node/v23.5.0/bin'
  const V25 = '/home/u/.nvm/versions/node/v25.1.0/bin'
  const V24 = '/home/u/.nvm/versions/node/v24.22.3/bin'
  const flow = discoveryFlow({
    // Glob order: oldest-looking first on purpose.
    paths: [V20 + '/node', V22 + '/node', V23 + '/node', V25 + '/node', V24 + '/node'],
    versions: { [V20 + '/node']: 'v20.1.0', [V22 + '/node']: 'v22.19.0', [V23 + '/node']: 'v23.5.0', [V25 + '/node']: 'v25.1.0', [V24 + '/node']: 'v24.22.3' },
  })
  const client = fakeClient(flow.script)
  const resolved = []
  const { deps } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const session = await openSession(ENTRY, {
    version: '0.3.0', deps,
    onNodeBinResolved: async dir => { resolved.push(dir) },
  })
  const commands = client.commands
  // v23 and v25 are outside the supported range (^24.22.3 || >=26.13.1) and
  // must never win, even though they sort above v22 in the listing.
  const npm = commands.find(c => /npm i --prefix/.test(c))
  assert.ok(npm.startsWith('env PATH="' + V24 + ':$PATH"'), 'did not pick the highest supported: ' + npm)
  assert.deepEqual(resolved, ['~/.nvm/versions/node/v24.22.3/bin'])
  assertNoKill(commands)
  await session.close()
})

test('node discovery: nothing usable -> enriched error, no spawn, no callback', async () => {
  const client = fakeClient([
    [/^node -v/, { code: 0, stdout: 'v18.19.1\n', stderr: '' }],
    [/-maxdepth/, { code: 0, stdout: '/home/u\n', stderr: '' }],
    probeReply('000'), pgrepReply(), portReply('0'),
  ])
  const resolved = []
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, {
    version: '0.3.0', deps,
    onNodeBinResolved: async dir => { resolved.push(dir) },
  }), error => {
    assert.match(error.message, /版本不满足要求/)
    assert.match(error.message, /自动搜索/)
    assert.match(error.message, /nodeBin/)
    return true
  })
  assert.deepEqual(resolved, [])
  assert.ok(!client.commands.some(c => /nohup|npm i/.test(c)), 'spawned or installed despite no node')
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('node discovery: missing default node with empty managers -> missing-node error with hint', async () => {
  const client = fakeClient([probeReply('000'), pgrepReply(), portReply('0')])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.match(error.message, /远端没有 Node\.js/)
    assert.match(error.message, /自动搜索/)
    return true
  })
  assertNoKill(client.commands)
})

test('node gate: v24.22.2 and v25 are rejected with the 24.22.3/26.13.1 floors, v24.22.3 passes', async () => {
  // Reject: the default PATH node is 24.22.2 — one patch below the
  // side-installed 0.3.0-rc.4 runtime's engines floor (^24.22.3 || >=26.13.1).
  // Discovery finds nothing usable, so the connect must fail closed before any
  // install.
  const rejectClient = fakeClient([
    nodeReply('v24.22.2'),
    [/-maxdepth/, { code: 0, stdout: '/home/u\n', stderr: '' }],
    probeReply('000'), pgrepReply(), portReply('0'),
  ])
  const { deps: rejectDeps } = makeDeps(rejectClient)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps: rejectDeps }), error => {
    assert.match(error.message, /版本不满足要求/)
    assert.match(error.message, /24\.22\.3/)
    return true
  })
  assert.ok(!rejectClient.commands.some(c => /nohup|npm i/.test(c)), 'spawned or installed despite unsupported node')
  assertNoKill(rejectClient.commands)

  // Reject too: Node 25 is inside no accepted range (^24.22.3 stops below 25,
  // and the 26 line starts at 26.13.1).
  const v25Client = fakeClient([
    nodeReply('v25.0.0'),
    [/-maxdepth/, { code: 0, stdout: '/home/u\n', stderr: '' }],
    probeReply('000'), pgrepReply(), portReply('0'),
  ])
  const { deps: v25Deps } = makeDeps(v25Client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps: v25Deps }), error => {
    assert.match(error.message, /版本不满足要求/)
    return true
  })
  assert.ok(!v25Client.commands.some(c => /nohup|npm i/.test(c)), 'spawned or installed despite Node 25')
  assertNoKill(v25Client.commands)

  // Pass: v24.22.3 is exactly the runtime's floor; install-and-start proceeds.
  let spawned = false
  let sideCalls = 0
  let spawnedLogPath = ''
  const passClient = fakeClient([
    nodeReply('v24.22.3'),
    [/^curl /, () => ({ code: 0, stdout: spawned ? '200' : '000', stderr: '' })],
    pgrepReply(),
    portReply('0'),
    [/node_modules\/\.bin\/dsh" --version/, () => { sideCalls++; return { code: 0, stdout: sideCalls === 1 ? '' : '0.3.0\n', stderr: '' } }],
    npmPathReply(),
    installMkdirReply(),
    npmReply(),
    lockReply(0),
    testEReply(1),
    [/nohup env/, command => {
      spawned = true
      const match = /> "([^"]+)" 2>&1/.exec(command)
      spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(),
    rmReply(),
    [/^ls -1t/, () => ({ code: 0, stdout: spawnedLogPath === '' ? '' : spawnedLogPath.split('/').pop() + '\n', stderr: '' })],
    grepReply(path => path === spawnedLogPath ? ['floortok'] : []),
    tailReply(),
  ])
  const { deps: passDeps, state } = makeDeps(passClient, { verdicts: { floortok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps: passDeps })
  assert.ok(passClient.commands.some(c => /npm i --prefix/.test(c)), 'install not issued for v24.22.3')
  assert.ok(state.gatewayOptions.length >= 1, 'no gateway created for v24.22.3')
  assertNoKill(passClient.commands)
  await session.close()
})

test('node discovery: a failing onNodeBinResolved callback never breaks the connect', async () => {
  const NVM = '/home/u/.nvm/versions/node/v24.22.3/bin'
  const flow = discoveryFlow({ paths: [NVM + '/node'], versions: { [NVM + '/node']: 'v24.22.3' } })
  const client = fakeClient(flow.script)
  const { deps } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const session = await openSession(ENTRY, {
    version: '0.3.0', deps,
    onNodeBinResolved: async () => { throw new Error('store busy') },
  })
  assert.ok(client.commands.some(c => /npm i --prefix/.test(c) && c.startsWith('env PATH="' + NVM + ':$PATH"')))
  assertNoKill(client.commands)
  await session.close()
})

test('probeHost reports the node a connect would use (discovered when the default is old)', async () => {
  const NVM = '/home/u/.nvm/versions/node/v24.22.3/bin'
  const client = fakeClient([
    [/^node -v/, { code: 0, stdout: 'v18.19.1\n', stderr: '' }],
    [/-maxdepth/, { code: 0, stdout: '/home/u\n' + NVM + '/node\n', stderr: '' }],
    [/bin\/node" -v/, { code: 0, stdout: 'v24.22.3\n', stderr: '' }],
    sideReply('0.3.0'), probeReply('200'),
    pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply([OUR_LOG]), grepReply(path => path === OUR_LOG_PATH ? ['tok'] : []),
  ])
  const { deps } = makeDeps(client)
  const result = await probeHost(ENTRY, '0.3.0', deps)
  assert.equal(result.node, 'v24.22.3')
  assert.equal(result.nodeSource, 'discovered')
  assert.equal(result.nodeBin, NVM)
  // The side-runtime version probe used the discovered PATH prefix.
  assert.ok(client.commands.some(c => c.startsWith('env PATH="' + NVM + ':$PATH" ')), 'side probe not prefixed')
  assertReadOnly(client.commands)
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

// ---------------------------------------------------------------------------
// Restart (重启): the single deliberate exception to "never signal a remote
// process" — SIGTERM the port-matching dsh web, then boot it again.

/** Assert every kill command is a plain SIGTERM to one of the given pids. */
function assertOnlySigterm(commands, pids) {
  const kills = commands.filter(c => /^kill\b/.test(c))
  assert.deepEqual(kills, pids.map(pid => 'kill ' + pid), 'unexpected signal commands: ' + kills.join(' | '))
  assert.ok(!commands.some(c => / -9\b|-KILL|SIGKILL/.test(c)), 'escalated to SIGKILL')
}

test('restart: SIGTERMs the port-matching dsh web, drops the stale lock, respawns and reattaches', async () => {
  const PID = 15306
  let killed = false
  let spawned = false
  let spawnedLogPath = ''
  let sideCalls = 0
  const stages = []
  const client = fakeClient([
    // The whole scan is one command; the server vanishes after the SIGTERM.
    [/pgrep -f/, () => ({ code: 0, stdout: killed || spawned ? '' : row(PID, 1700000000, LIVE_ARGS) + '\n', stderr: '' })],
    // dshWebProcesses AND the pre-signal re-verification read /proc/<pid>/cmdline.
    [/tr "\\000" " " < \/proc\//, { code: 0, stdout: LIVE_ARGS + ' ', stderr: '' }],
    [/^kill 15306$/, () => { killed = true; return { code: 0, stdout: '', stderr: '' } }],
    // Our lock pid file points at the terminated pid -> stale lock removed.
    [/^cat "/, { code: 0, stdout: PID + '\n', stderr: '' }],
    [/^curl /, () => ({ code: 0, stdout: spawned ? '200' : '000', stderr: '' })],
    portReply('0'),
    nodeReply(),
    [/node_modules\/\.bin\/dsh" --version/, () => { sideCalls++; return { code: 0, stdout: sideCalls === 1 ? '0.3.0\n' : '0.3.0\n', stderr: '' } }],
    lockReply(0),
    testEReply(1),
    [/nohup env/, command => {
      spawned = true
      const match = /> "([^"]+)" 2>&1/.exec(command)
      spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(),
    rmReply(),
    [/^ls -1t/, () => ({ code: 0, stdout: spawnedLogPath === '' ? '' : spawnedLogPath.split('/').pop() + '\n', stderr: '' })],
    grepReply(path => path === spawnedLogPath ? ['nvtok'] : []),
    tailReply(),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps, restart: true, stage: value => stages.push(value) })
  const commands = client.commands

  // Stopping phase ran before the normal checking/installing stages.
  assert.ok(stages.includes('restarting'), 'restarting stage missing: ' + stages.join(','))
  assert.ok(stages.indexOf('restarting') < stages.indexOf('checking'), 'restart did not stop first')

  // Exactly one plain SIGTERM, after the /proc re-verification, never -9.
  assertOnlySigterm(commands, [PID])
  assert.ok(commands.includes('kill 15306'), 'SIGTERM missing')
  const trIndex = commands.findIndex(c => /\/proc\/15306\/cmdline/.test(c))
  const killIndex = commands.indexOf('kill 15306')
  assert.ok(trIndex >= 0 && trIndex < killIndex, 'cmdline not re-verified before the signal')

  // The stale lock (pid file = terminated pid) was removed BEFORE the respawn
  // re-acquired it, and no npm install ran (runtime already present).
  const rmIndex = commands.findIndex(c => c === 'rm -rf "' + LOCK + '"')
  const lockIndex = commands.findIndex(c => c.includes('&& mkdir "' + LOCK + '"'))
  assert.ok(rmIndex >= 0 && lockIndex >= 0 && rmIndex < lockIndex, 'stale lock not cleared before re-acquire')
  assert.ok(!commands.some(c => /npm i/.test(c)), 'npm install ran during restart')

  assert.deepEqual(state.tokensReturned, ['nvtok'])
  await session.close()
  assert.ok(client.ended >= 1)
})

test('restart: a dsh web that ignores SIGTERM -> ManualActionRequired, never SIGKILL', async () => {
  const PID = 15306
  const client = fakeClient([
    [/pgrep -f/, { code: 0, stdout: row(PID, 1700000000, LIVE_ARGS) + '\n', stderr: '' }],
    [/tr "\\000" " " < \/proc\//, { code: 0, stdout: LIVE_ARGS + ' ', stderr: '' }],
    [/^kill 15306$/, { code: 0, stdout: '', stderr: '' }],
    [/^cat "/, { code: 0, stdout: PID + '\n', stderr: '' }],
  ])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps, restart: true }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.match(error.message, /未在 20 秒内退出/)
    assert.deepEqual(error.detail.pids, [PID])
    assert.match(error.detail.hint, /SIGKILL/)
    return true
  })
  assertOnlySigterm(client.commands, [PID])
  assert.ok(client.ended >= 1)
})

test('restart: nothing running + stale lock whose pid is gone -> lock cleaned, fresh boot, zero signals', async () => {
  let spawned = false
  let spawnedLogPath = ''
  const client = fakeClient([
    pgrepReply(),
    [/^cat "/, { code: 0, stdout: '999\n', stderr: '' }],
    [/^kill -0 999/, { code: 1, stdout: '', stderr: '' }],
    rmReply(),
    nodeReply(),
    [/^curl /, () => ({ code: 0, stdout: spawned ? '200' : '000', stderr: '' })],
    portReply('0'),
    sideReply('0.3.0'),
    lockReply(0),
    testEReply(1),
    [/nohup env/, command => {
      spawned = true
      const match = /> "([^"]+)" 2>&1/.exec(command)
      spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(),
    [/^ls -1t/, () => ({ code: 0, stdout: spawnedLogPath === '' ? '' : spawnedLogPath.split('/').pop() + '\n', stderr: '' })],
    grepReply(path => path === spawnedLogPath ? ['nvtok'] : []),
  ])
  const { deps } = makeDeps(client, { verdicts: { nvtok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps, restart: true })
  // No live process: no signal at all (the kill -0 existence probe is not one).
  assert.ok(!client.commands.some(c => /^kill \d+$/.test(c)), 'signalled something')
  assert.ok(client.commands.some(c => c.startsWith('kill -0 999')), 'existence probe missing')
  assert.ok(client.commands.includes('rm -rf "' + LOCK + '"'), 'stale lock not removed')
  await session.close()
})

test('openSession without restart never signals anything (the rule stands)', async () => {
  const client = fakeClient([
    nodeReply(), probeReply('000'), pgrepReply(), portReply('0'), sideReply('0.3.0'), lockReply(1),
  ])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), /另一连接正在准备/)
  assertNoKill(client.commands)
})

test('lock contention + web now alive -> attach, never removes the lock', async () => {
  let probeCalls = 0
  const client = fakeClient([
    nodeReply(),
    [/^curl /, () => { probeCalls++; return { code: 0, stdout: probeCalls === 1 ? '000' : '200', stderr: '' } }],
    pgrepReply(),
    portReply('0'),
    sideReply('0.3.0'),
    lockReply(1),
    lsReply([OUR_LOG]),
    grepReply(path => path === OUR_LOG_PATH ? ['contok'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { contok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  assert.deepEqual(state.tokensReturned, ['contok'])
  assert.ok(!client.commands.some(c => /^rm -rf/.test(c)), 'auto-removed a contended lock')
  assert.ok(!client.commands.some(c => /nohup|npm/.test(c)))
  assertNoKill(client.commands)
  await session.close()
})

test('lock contention + nothing alive -> ManualActionRequired, no lock removal', async () => {
  const client = fakeClient([
    nodeReply(), probeReply('000'), pgrepReply(), portReply('0'), sideReply('0.3.0'), lockReply(1),
  ])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.equal(error.message, '另一连接正在准备该实例或存在残留锁')
    assert.match(error.detail.hint, /locks\//)
    return true
  })
  assert.ok(!client.commands.some(c => /^rm -rf/.test(c)), 'removed a lock it did not create')
  assert.ok(!client.commands.some(c => /nohup/.test(c)))
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('token validation: first candidate rejected (401), next accepted (303+cookie)', async () => {
  const client = fakeClient([
    nodeReply(), probeReply('200'), pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply([OUR_LOG]),
    grepReply(path => path === '/custom/web.log' ? ['bad'] : path === OUR_LOG_PATH ? ['good'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { bad: REJECT, good: COOKIE } })
  const session = await openSession({ ...ENTRY, webLog: '/custom/web.log' }, { version: '0.3.0', deps })
  assert.equal(state.httpCalls.length, 2)
  assert.equal(new URL('http://l' + state.httpCalls[0].path).searchParams.get('token'), 'bad')
  assert.equal(new URL('http://l' + state.httpCalls[1].path).searchParams.get('token'), 'good')
  assert.equal(state.httpCalls[0].headers.host, '127.0.0.1:18080')
  assert.deepEqual(state.tokensReturned, ['good'])
  assertNoKill(client.commands)
  await session.close()
})

test('token validation: all candidates rejected -> ManualActionRequired, one attempt each', async () => {
  const client = fakeClient([
    nodeReply(), probeReply('200'), pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply([OUR_LOG]),
    grepReply(path => path === OUR_LOG_PATH ? ['t1', 't2'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { t1: REJECT, t2: REJECT } })
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.equal(error.message, '无法从日志取得有效启动令牌')
    assert.deepEqual(error.detail.pids, [1234])
    return true
  })
  assert.equal(state.httpCalls.length, 2, 'must try each candidate exactly once, no loops')
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('token provider caches the last good token and re-reads fresh on refresh', async () => {
  let tokens = ['good']
  const client = fakeClient([
    nodeReply(), probeReply('200'), pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply([OUR_LOG]),
    grepReply(path => path === OUR_LOG_PATH ? tokens : []),
  ])
  const verdicts = { good: COOKIE }
  const { deps, state } = makeDeps(client, { verdicts })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  const provider = state.gatewayOptions[0].tokenProvider
  assert.equal(state.tokensReturned[0], 'good')

  // Simulate a 401 refresh: the old token now fails, a newer one appears.
  verdicts.good = REJECT
  verdicts.fresh = COOKIE
  tokens = ['good', 'fresh']
  const grepCountBefore = client.commands.filter(c => /^grep -o/.test(c)).length
  const again = await provider()
  assert.equal(again, 'fresh')
  const grepCountAfter = client.commands.filter(c => /^grep -o/.test(c)).length
  assert.ok(grepCountAfter > grepCountBefore, 'candidates were not re-read fresh')
  // Cached 'good' tried first, then 'fresh'; one attempt each.
  const lastTwo = state.httpCalls.slice(-2).map(r => new URL('http://l' + r.path).searchParams.get('token'))
  assert.deepEqual(lastTwo, ['good', 'fresh'])
  assertNoKill(client.commands)
  await session.close()
})

test('client error after ready -> onDead fires once, close is idempotent, no throw', async () => {
  const client = fakeClient([
    nodeReply(), probeReply('200'), pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply([OUR_LOG]), grepReply(path => path === OUR_LOG_PATH ? ['tok'] : []),
  ])
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  let deadCount = 0
  session.onDead(() => { deadCount++ })
  client.emit('error', new Error('connection lost'))
  await session.close()
  client.emit('close')
  await session.close()
  assert.equal(deadCount, 1)
  assert.equal(state.gatewayClosed, 1)
  assert.equal(state.fsClosed, 1)
  assert.ok(client.ended >= 1)
  assertNoKill(client.commands)
})

// ---------------------------------------------------------------------------
// Tunnel + startup failure containment: real loopback sockets on the local end,
// fake SSH. Uncaught stream errors and unhandled throws fail the run on their
// own, which is exactly what these regressions guard against.

test('tunnel: a synchronous forwardOut throw (SSH gone) is contained and the tunnel keeps serving', async () => {
  const echoSockets = []
  const echo = net.createServer(socket => { echoSockets.push(socket); socket.pipe(socket) })
  const echoPort = await listen(echo)
  const client = fakeClient(attachScript(), { forwardOut: () => { throw new Error('Not connected') } })
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  try {
    const tunnelPort = state.gatewayOptions[0].connectPort
    const dead = await connectTunnel(tunnelPort)
    await closed(dead)
    assert.equal(client.forwardCalls, 1, 'one forwardOut attempt for the one socket')

    // Per-connection containment: the listener still bridges a later socket.
    client.forwardOut = loopbackForwardOut(echoPort)
    const bridged = await connectTunnel(tunnelPort)
    const echoed = nextChunk(bridged)
    bridged.write('ping')
    assert.equal(await echoed, 'ping')
    bridged.destroy()
  } finally {
    await session.close()
    for (const socket of echoSockets) socket.destroy()
    echo.close()
  }
})

test('tunnel: a reset while the SSH channel opens is contained and the late channel dropped', async () => {
  const pending = []
  const client = fakeClient(attachScript(), { forwardOut: (srcHost, srcPort, dstHost, dstPort, cb) => { pending.push(cb) } })
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  try {
    const socket = await connectTunnel(state.gatewayOptions[0].connectPort)
    await waitFor(() => pending.length === 1, 'the pending forwardOut')
    socket.resetAndDestroy() // ECONNRESET lands with no channel yet
    await closed(socket)
    await new Promise(resolve => setTimeout(resolve, 20))
    const late = new PassThrough()
    pending[0](null, late)
    assert.equal(late.destroyed, true, 'a late channel must not be piped into a dead socket')
  } finally {
    await session.close()
  }
})

test('tunnel: an SSH channel error tears down only its socket', async () => {
  const channels = []
  const client = fakeClient(attachScript(), {
    forwardOut: (srcHost, srcPort, dstHost, dstPort, cb) => {
      const channel = new PassThrough()
      channels.push(channel)
      cb(null, channel)
    },
  })
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  try {
    const socket = await connectTunnel(state.gatewayOptions[0].connectPort)
    await waitFor(() => channels.length === 1, 'the bridged channel')
    channels[0].destroy(new Error('ssh channel reset'))
    await closed(socket)
  } finally {
    await session.close()
  }
})

test('close: the tunnel stops accepting before the awaited gateway close', async () => {
  let tunnelPort = 0
  let releaseGateway
  const client = fakeClient(attachScript(), { forwardOut: () => { throw new Error('Not connected') } })
  const { deps } = makeDeps(client, { verdicts: { tok: COOKIE } })
  deps.createGateway = async options => {
    tunnelPort = options.connectPort
    return { port: 41000, close: () => new Promise(resolve => { releaseGateway = resolve }) }
  }
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  const closing = session.close()
  // close() runs synchronously up to its first await: the port is shut by then,
  // so no socket can reach a forwardOut that would throw on the dead SSH link.
  assert.equal(await connectOutcome(tunnelPort), 'ECONNREFUSED')
  assert.equal(client.forwardCalls, 0, 'forwardOut must not be reached during cleanup')
  releaseGateway()
  await closing
  assert.equal(client.ended, 1)
})

test('a startup error keeps its own message when cleanup ends the client and emits close', async () => {
  const client = fakeClient(attachScript())
  client.end = () => { client.ended++; client.emit('close') } // cleanup itself causes the death
  const { deps } = makeDeps(client, { verdicts: { tok: COOKIE } })
  deps.createGateway = async () => { throw new Error('gateway boom') }
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), /gateway boom/)
  assert.equal(client.ended, 1)
})

test('SSH dies while the gateway is starting -> openSession rejects, closing the late gateway', async () => {
  let enteredStartup
  const startup = new Promise(resolve => { enteredStartup = resolve })
  let releaseStartup
  const gate = new Promise(resolve => { releaseStartup = resolve })
  let tunnelPort = 0
  let gatewayClosed = 0
  const client = fakeClient(attachScript(), { forwardOut: () => { throw new Error('Not connected') } })
  const { deps } = makeDeps(client, { verdicts: { tok: COOKIE } })
  deps.createGateway = async options => {
    tunnelPort = options.connectPort
    enteredStartup()
    await gate
    return { port: 41000, close: async () => { gatewayClosed++ } }
  }
  const opening = openSession(ENTRY, { version: '0.3.0', deps })
  await startup
  client.emit('close') // SSH dies with gateway startup still pending
  releaseStartup()
  await assert.rejects(opening, /SSH 连接已断开/)
  assert.equal(gatewayClosed, 1, 'the gateway created after death must be closed, not leaked')
  assert.equal(await connectOutcome(tunnelPort), 'ECONNREFUSED')
  assert.ok(client.ended >= 1)
})

test('close: a channel that opens after the tunnel closed is dropped, not piped', async () => {
  const pending = []
  const client = fakeClient(attachScript(), { forwardOut: (srcHost, srcPort, dstHost, dstPort, cb) => { pending.push(cb) } })
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  const socket = await connectTunnel(state.gatewayOptions[0].connectPort)
  await waitFor(() => pending.length === 1, 'the pending forwardOut')
  const closing = session.close()
  const late = new PassThrough()
  pending[0](null, late) // opens while close() is still in flight
  assert.equal(late.destroyed, true, 'a late channel must not be piped into a closed tunnel')
  await closing
  await closed(socket)
})

test('SSH dies synchronously from stage(ready) -> openSession rejects instead of returning a dead session', async () => {
  const client = fakeClient(attachScript())
  const { deps } = makeDeps(client, { verdicts: { tok: COOKIE } })
  await assert.rejects(
    openSession(ENTRY, { version: '0.3.0', deps, stage: value => { if (value === 'ready') client.emit('close') } }),
    /SSH 连接已断开/,
  )
  assert.ok(client.ended >= 1)
})

test('close: a client.end that emits close synchronously is not re-entered; late onDead still fires', async () => {
  const client = fakeClient(attachScript())
  client.end = () => { client.ended++; client.emit('close') }
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  const session = await openSession(ENTRY, { version: '0.3.0', deps })
  await session.close()
  assert.equal(client.ended, 1, 'client.end ran exactly once')
  assert.equal(state.gatewayClosed, 1)
  let deadCalls = 0
  session.onDead(() => { deadCalls++ })
  assert.equal(deadCalls, 0, 'onDead must not call back synchronously')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(deadCalls, 1)
  await session.close()
  assert.equal(client.ended, 1)
})

test('default token validation: a truncated body over the real tunnel still validates from headers', async () => {
  const truncated = http.createServer((request, response) => {
    response.writeHead(303, { 'set-cookie': ['dsh_auth=abc; Path=/'], 'content-length': '4096' })
    response.write('partial', () => setTimeout(() => response.socket.destroy(), 10))
  })
  const target = await listen(truncated)
  const client = fakeClient(attachScript(), { forwardOut: loopbackForwardOut(target) })
  const { deps, state } = makeDeps(client, { verdicts: { tok: COOKIE } })
  delete deps.httpRequest // exercise the real default transport through the tunnel
  try {
    const session = await openSession(ENTRY, { version: '0.3.0', deps })
    await new Promise(resolve => setTimeout(resolve, 100)) // let the truncation land
    assert.deepEqual(state.tokensReturned, ['tok'])
    await session.close()
  } finally {
    truncated.close()
    truncated.closeAllConnections()
  }
})

test('spawn dies before serving -> ManualActionRequired with our-log tail, lock released, client ended', async () => {
  let spawnedLogPath = ''
  const client = fakeClient([
    nodeReply(), probeReply('000'), pgrepReply(), portReply('0'), sideReply('0.3.0'),
    lockReply(0), testEReply(1),
    [/nohup env/, command => {
      const match = /> "([^"]+)" 2>&1/.exec(command)
      spawnedLogPath = match === null ? '' : match[1]
      return { code: 0, stdout: '4242\n', stderr: '' }
    }],
    pidMarkerReply(), rmReply(),
    tailReply('Error: listen EADDRINUSE 127.0.0.1:18080'),
    lsReply(), grepReply(() => []),
  ])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), error => {
    assert.ok(error instanceof ManualActionRequired)
    assert.match(error.message, /启动后没有监听端口 18080/)
    assert.deepEqual(error.detail.pids, [4242])
    assert.match(error.detail.hint, /EADDRINUSE/)
    assert.ok(error.detail.hint.includes(spawnedLogPath))
    return true
  })
  assert.ok(client.commands.some(c => c === 'tail -n 5 "' + spawnedLogPath + '" 2>/dev/null'), 'did not tail OUR log')
  assert.equal(client.commands.filter(c => c === 'rm -rf "' + LOCK + '"').length, 1, 'lock not released exactly once')
  assert.ok(!client.commands.some(c => /kill/i.test(c)))
  assert.ok(client.ended >= 1)
})

// ---------------------------------------------------------------------------
test('probeHost is read-only and reports attach when alive with a token', async () => {
  const client = fakeClient([
    nodeReply(), sideReply('0.3.0'), probeReply('200'),
    pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply([OUR_LOG]), grepReply(path => path === OUR_LOG_PATH ? ['tok'] : []),
  ])
  const { deps } = makeDeps(client)
  const result = await probeHost(ENTRY, '0.3.0', deps)
  assert.equal(result.ok, true)
  assert.equal(typeof result.ms, 'number')
  assert.equal(result.node, 'v24.22.3')
  assert.deepEqual(result.sideRuntime, { installed: true, version: '0.3.0' })
  assert.deepEqual(result.web, { alive: true, code: '200', pids: [1234] })
  assert.equal(result.profile, 'web')
  assert.equal(result.action, 'attach')
  assert.equal(result.reason, null)
  assert.equal(result.tokenReadable, true)
  assertReadOnly(client.commands)
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})

test('probeHost reports install-and-start when the port is free (even without the runtime)', async () => {
  const client = fakeClient([
    nodeReply(), sideReply(''), probeReply('000'), pgrepReply(), portReply('0'),
    lsReply(), grepReply(() => []),
  ])
  const { deps } = makeDeps(client)
  const result = await probeHost(ENTRY, '0.3.0', deps)
  assert.equal(result.action, 'install-and-start')
  assert.equal(result.reason, null)
  assert.equal(result.tokenReadable, false)
  assert.deepEqual(result.sideRuntime, { installed: false, version: '' })
  assertReadOnly(client.commands)
  assertNoKill(client.commands)
})

test('probeHost reports manual-action-required for a same-profile conflict', async () => {
  const other = row(777, 1700000000, 'node /x/dsh --profile web web --port 19090')
  const client = fakeClient([
    nodeReply(), sideReply('0.3.0'), probeReply('000'), pgrepReply(other + '\n'), portReply('0'),
    lsReply(), grepReply(() => []),
  ])
  const { deps } = makeDeps(client)
  const result = await probeHost(ENTRY, '0.3.0', deps)
  assert.equal(result.action, 'manual-action-required')
  assert.match(result.reason, /profile「web」/)
  assertReadOnly(client.commands)
  assertNoKill(client.commands)
})

test('probeHost reports manual-action-required when alive but no token is readable', async () => {
  const client = fakeClient([
    nodeReply(), sideReply('0.3.0'), probeReply('200'),
    pgrepReply(row(1234, 1700000000, LIVE_ARGS) + '\n'), portReply('1'),
    lsReply(), grepReply(() => []),
  ])
  const { deps } = makeDeps(client)
  const result = await probeHost(ENTRY, '0.3.0', deps)
  assert.equal(result.action, 'manual-action-required')
  assert.equal(result.reason, '无法从日志取得有效启动令牌')
  assert.equal(result.tokenReadable, false)
  assertReadOnly(client.commands)
  assertNoKill(client.commands)
})

test('probeHost reports manual-action-required for a non-DSH port answer', async () => {
  const client = fakeClient([
    nodeReply(), sideReply('0.3.0'), probeReply('404'), pgrepReply(), portReply('1'),
    lsReply(), grepReply(() => []),
  ])
  const { deps } = makeDeps(client)
  const result = await probeHost(ENTRY, '0.3.0', deps)
  assert.equal(result.action, 'manual-action-required')
  assert.equal(result.reason, '端口被非 DSH 服务占用')
  assertReadOnly(client.commands)
  assertNoKill(client.commands)
})

// ---------------------------------------------------------------------------
test('openSession validates entry shape before connecting', async () => {
  const client = fakeClient([])
  const { deps, state } = makeDeps(client)
  const bad = [
    { ...ENTRY, alias: 'bad alias' },
    { ...ENTRY, alias: '-leading' },
    { ...ENTRY, profile: 'web;rm' },
    { ...ENTRY, webPort: 0 },
    { ...ENTRY, webPort: 70000 },
    { ...ENTRY, webLog: '/tmp/$(evil).log' },
    { ...ENTRY, installProxy: 'ftp://x' },
  ]
  for (const entry of bad) {
    await assert.rejects(openSession(entry, { version: '0.3.0', deps }), /不合法|必须|只支持|安全字符/)
  }
  await assert.rejects(openSession(ENTRY, { version: '0.3.0;evil', deps }), /版本号不合法/)
  assert.equal(state.connectArgs.length, 0, 'connected despite invalid input')
  assert.equal(client.commands.length, 0)
})

test('openSession rejects an unsupported remote node without spawning', async () => {
  const client = fakeClient([nodeReply('v20.10.0'), probeReply('000')])
  const { deps } = makeDeps(client)
  await assert.rejects(openSession(ENTRY, { version: '0.3.0', deps }), /版本不满足要求/)
  assert.ok(!client.commands.some(c => /nohup|npm/i.test(c)))
  assertNoKill(client.commands)
  assert.ok(client.ended >= 1)
})
