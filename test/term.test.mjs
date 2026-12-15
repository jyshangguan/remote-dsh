/**
 * Unit tests for lib/term.js — terminal sessions over a fake ssh2 client.
 *
 * The fake client/shell mimic the pieces openTerminal uses: shell(opts, cb),
 * stream write/setWindow/end/pause/resume, 'data'/'exit'/'close'/'error'
 * events, a `stderr` Readable (ssh2 sessions keep stderr off the channel) and
 * client 'close'/'error'. No ssh2 is loaded.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { openTerminal } from '../lib/term.js'

const waitFor = async (fn, label, timeoutMs = 3000) => {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Fake ssh2 shell: a duplex with setWindow + exit/close/error events. */
const makeShell = () => {
  const shell = new PassThrough()
  shell.windows = []
  shell.setWindow = (rows, cols, height, width) => { shell.windows.push([rows, cols, height, width]) }
  // ssh2 puts a session's stderr on a separate Readable, never on the channel.
  shell.stderr = new PassThrough()
  return shell
}

/** Fake ssh2 Client with the surface openTerminal touches. */
const makeClient = shell => {
  const client = new EventEmitter()
  client.shellOpts = null
  client.ended = false
  client.shell = (opts, callback) => { client.shellOpts = opts; callback(null, shell) }
  client.end = () => { if (!client.ended) { client.ended = true; client.emit('close') } }
  return client
}

const makeHarness = (entry = { alias: 'alpha' }) => {
  const shell = makeShell()
  const client = makeClient(shell)
  const opens = []
  const terminalPromise = openTerminal(entry, {}, {
    connectClient: async connectEntry => { opens.push(connectEntry); return client },
  })
  return { shell, client, opens, terminalPromise }
}

test('openTerminal connects with the alias and opens an xterm PTY channel', async () => {
  const { shell, client, opens, terminalPromise } = makeHarness({ alias: 'kiaa206' })
  const terminal = await terminalPromise
  assert.deepEqual(opens, [{ sshAlias: 'kiaa206' }])
  assert.equal(client.shellOpts.term, 'xterm-256color')
  assert.equal(client.shellOpts.cols, 80)
  assert.equal(client.shellOpts.rows, 24)
  assert.equal(terminal.alias, 'kiaa206')
  assert.equal(terminal.exited, false)
})

test('openTerminal clamps absurd PTY dimensions', async () => {
  const shell = makeShell()
  const client = makeClient(shell)
  const terminal = await openTerminal({ alias: 'a' }, { cols: 99999, rows: 0 }, {
    connectClient: async () => client,
  })
  assert.equal(client.shellOpts.cols, 500)
  assert.equal(client.shellOpts.rows, 1)
})

test('shell output fans out to attached senders and lands in the replay buffer', async () => {
  const { shell, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const sent = []
  const sender = { sendBinary: buffer => sent.push(Buffer.from(buffer)), sendText: () => {} }
  terminal.attach(sender)
  shell.write('hello ')
  shell.write('world')
  const replay = terminal.replay()
  assert.equal(replay.buffer.toString('utf8'), 'hello world')
  assert.equal(sent.map(frame => frame.toString('utf8')).join(''), 'hello world')
})

test('attach after the fact replays buffered output in <=16 KiB chunks, then live frames', async () => {
  const { shell, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const live = []
  const first = { sendBinary: () => {}, sendText: () => {} }
  terminal.attach(first)
  const filler = 'x'.repeat(40 * 1024)
  shell.write(filler)
  shell.write('tail')
  const replayed = []
  const second = { sendBinary: buffer => replayed.push(Buffer.from(buffer)), sendText: () => {} }
  terminal.attach(second)
  // Replay must arrive chunked; live output continues to the first sender only.
  assert.ok(replayed.length >= 3, 'replay split into chunks')
  for (const chunk of replayed) assert.ok(chunk.length <= 16384, 'chunk within 16 KiB')
  assert.equal(Buffer.concat(replayed).toString('utf8'), filler + 'tail')
  const third = { sendBinary: buffer => live.push(Buffer.from(buffer)), sendText: () => {} }
  terminal.attach(third)
  shell.write('more')
  assert.equal(live.map(frame => frame.toString('utf8')).join(''), filler + 'tailmore')
})

test('the replay ring trims the front past the cap and reports trimmedBytes', async () => {
  const shell = makeShell()
  const client = makeClient(shell)
  const terminal = await openTerminal({ alias: 'a' }, { replayCapBytes: 1024 }, {
    connectClient: async () => client,
  })
  shell.write('0123456789'.repeat(200)) // 2000 bytes total
  const replay = terminal.replay()
  assert.equal(replay.buffer.length, 1024)
  assert.equal(replay.trimmedBytes, 2000 - 1024)
  assert.equal(replay.buffer.toString('utf8'), '0123456789'.repeat(200).slice(976))
})

test('write and resize reach the shell; clamped, and no-ops after exit', async () => {
  const shell = makeShell()
  const client = makeClient(shell)
  const writes = []
  const originalWrite = shell.write.bind(shell)
  shell.write = (data, callback) => { writes.push(String(data)); return originalWrite(data, callback) }
  const terminal = await openTerminal({ alias: 'a' }, {}, { connectClient: async () => client })
  terminal.write('ls\n')
  terminal.resize(120, 40)
  assert.deepEqual(shell.windows, [[40, 120, 0, 0]])
  assert.deepEqual(writes, ['ls\n'])
  terminal.resize(9999, 0) // clamped
  assert.deepEqual(shell.windows[1], [1, 500, 0, 0])
  shell.emit('exit', 3)
  shell.emit('close')
  await waitFor(() => terminal.exited, 'terminal dead')
  terminal.write('ignored')
  terminal.resize(100, 30)
  assert.deepEqual(writes, ['ls\n'])
  assert.equal(shell.windows.length, 2)
})

test('shell exit is reported with its code; input stops afterwards', async () => {
  const { shell, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const exits = []
  terminal.onExit(info => exits.push(info))
  shell.emit('exit', 7)
  shell.emit('close')
  await waitFor(() => exits.length === 1, 'onExit fired')
  assert.deepEqual(exits[0], { code: 7, signal: null })
  assert.equal(terminal.exited, true)
})

test('client death finalizes the terminal with a null code', async () => {
  const { client, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const exits = []
  terminal.onExit(info => exits.push(info))
  client.emit('close')
  await waitFor(() => exits.length === 1, 'onExit after client close')
  assert.deepEqual(exits[0], { code: null })
})

test('a shell channel error kills the terminal instead of crashing the process', async () => {
  const { shell, client, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const exits = []
  terminal.onExit(info => exits.push(info))

  // ssh2 surfaces a broken channel as an 'error' event on the channel stream.
  // An EventEmitter 'error' with no listener is thrown by Node, which would
  // take down the host process and every other panel — not just this terminal.
  assert.doesNotThrow(() => shell.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })))
  await waitFor(() => terminal.exited, 'terminal dead after channel error')

  assert.deepEqual(exits, [{ code: null }])
  assert.equal(client.ended, true, 'the SSH connection is closed with the terminal')

  // The terminal is a dead no-op from here on, and a repeat error cannot throw.
  const writes = []
  shell.write = data => { writes.push(String(data)) }
  terminal.write('after\n')
  terminal.resize(100, 30)
  assert.deepEqual(writes, [])
  assert.equal(shell.windows.length, 0)
  assert.doesNotThrow(() => shell.emit('error', new Error('second error')))
  assert.equal(exits.length, 1, 'onExit fires once')
})

test('a shell stderr error is unhandled-free too, and stderr output routing is unchanged', async () => {
  const { shell, client, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const sent = []
  terminal.attach({ sendBinary: buffer => sent.push(Buffer.from(buffer)), sendText: () => {} })
  shell.write('out')
  shell.stderr.write('err')
  // stderr keeps its own routing: it is NOT mirrored into the terminal output.
  assert.equal(terminal.replay().buffer.toString('utf8'), 'out')
  assert.equal(sent.map(frame => frame.toString('utf8')).join(''), 'out')

  assert.doesNotThrow(() => shell.stderr.emit('error', new Error('stderr stream broken')))
  await waitFor(() => terminal.exited, 'terminal dead after stderr error')
  assert.equal(client.ended, true)
})

test('onExit fires immediately for an already-dead terminal', async () => {
  const { shell, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  shell.emit('exit', 1)
  shell.emit('close')
  await waitFor(() => terminal.exited, 'terminal dead')
  const exits = []
  terminal.onExit(info => exits.push(info))
  assert.deepEqual(exits[0], { code: 1, signal: null })
})

test('close(): ends shell and client, idempotent, onExit fires', async () => {
  const { shell, client, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  const exits = []
  terminal.onExit(info => exits.push(info))
  await terminal.close()
  assert.equal(client.ended, true)
  assert.equal(terminal.exited, true)
  assert.deepEqual(exits[0], { code: null })
  await terminal.close() // idempotent: resolves without re-firing
  assert.equal(exits.length, 1)
})

test('pause/resume forward to the shell stream', async () => {
  const { shell, terminalPromise } = makeHarness()
  const terminal = await terminalPromise
  let paused = false
  let resumed = false
  shell.pause = () => { paused = true }
  shell.resume = () => { resumed = true }
  terminal.pause()
  terminal.resume()
  assert.ok(paused)
  assert.ok(resumed)
})

test('connectClient failures propagate (the route answers ok:false)', async () => {
  await assert.rejects(
    openTerminal({ alias: 'bad' }, {}, {
      connectClient: async () => { throw Object.assign(new Error('SSH 认证失败'), { code: 'ssh-auth-failed' }) },
    }),
    /SSH 认证失败/,
  )
})

test('a shell channel that fails to open ends the connection (startup cleanup)', async () => {
  const shell = makeShell()
  const client = makeClient(shell)
  client.shell = (opts, callback) => {
    callback(Object.assign(new Error('(SSH) Channel open failure: resource shortage'), { reason: 4 }))
  }
  await assert.rejects(
    openTerminal({ alias: 'a' }, {}, { connectClient: async () => client }),
    /Channel open failure/,
  )
  assert.equal(client.ended, true, 'a failed open leaves no live SSH connection behind')
})

test('a synchronous shell() throw also ends the connection', async () => {
  const shell = makeShell()
  const client = makeClient(shell)
  client.shell = () => { throw new Error('Channel is not open') }
  await assert.rejects(
    openTerminal({ alias: 'a' }, {}, { connectClient: async () => client }),
    /Channel is not open/,
  )
  assert.equal(client.ended, true, 'a thrown open leaves no live SSH connection behind')
})
