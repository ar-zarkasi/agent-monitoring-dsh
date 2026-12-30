// Throwaway spike (Task 11): verify Codex app-server per-turn model override on one thread.
// Run: node dsh-bridge/spikes/codex-thread-model-switch.mjs
// Uses the DSH profile's installed @openai/codex app-server and its local login.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const PROFILE_DIR = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')

function log(stage, data) {
  console.log(JSON.stringify({ stage, ...data }))
}

function resolveCodexBin() {
  if (process.env.CODEX_PACKAGE_BIN) return process.env.CODEX_PACKAGE_BIN
  const req = createRequire(join(PROFILE_DIR, 'package.json'))
  const manifestPath = req.resolve('@openai/codex/package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return resolve(dirname(manifestPath), manifest.bin.codex)
}

// Minimal line-delimited JSON-RPC client mirroring JsonRpcLineTransport's
// request correlation, plus the three app-server methods the spike drives.
class AppServerClient {
  constructor(argv, cwd) {
    this.child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } })
    this.nextId = 1
    this.pending = new Map()
    this.notifications = []
    this.turnWaiters = new Map()
    this.buffer = ''
    this.stderr = ''
    this.exited = new Promise((resolveExit) => {
      this.child.on('exit', (code, signal) => resolveExit({ code, signal }))
    })
    this.child.stdout.on('data', (chunk) => this.onData(chunk))
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString() })
  }

  onData(chunk) {
    this.buffer += chunk.toString()
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line.trim().length === 0) continue
      this.handle(JSON.parse(line))
    }
  }

  handle(message) {
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)))
      else pending.resolve(message.result)
      return
    }
    if (message.id !== undefined && message.method !== undefined) {
      // Unattended safety policy matching the shipped provider: never ask a human.
      const decision = message.method.includes('Approval') ? { decision: 'decline' }
        : message.method === 'item/tool/requestUserInput' ? { answers: {} }
          : message.method === 'mcpServer/elicitation/request' ? { action: 'decline', content: null, _meta: null }
            : {}
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: decision })}\n`)
      return
    }
    if (message.method === undefined) return
    this.notifications.push({ method: message.method, params: message.params })
    if (message.method === 'turn/completed') {
      const key = `${message.params?.threadId}:${message.params?.turn?.id}`
      const waiter = this.turnWaiters.get(key)
      if (waiter) {
        this.turnWaiters.delete(key)
        waiter(message.params)
      }
    }
  }

  request(method, params) {
    const id = this.nextId++
    return new Promise((resolveRequest, reject) => {
      this.pending.set(id, { resolve: resolveRequest, reject })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async dispose() {
    this.child.stdin.end()
    this.child.kill('SIGTERM')
    const timer = setTimeout(() => { this.child.kill('SIGKILL') }, 3_000)
    await this.exited
    clearTimeout(timer)
  }
}

const cwd = mkdtempSync(join(tmpdir(), 'codex-thread-spike-'))
const codexBin = resolveCodexBin()
const argv = [process.execPath, codexBin, 'app-server', '--stdio']
const client = new AppServerClient(argv, cwd)
let exitCode = 0

try {
  await client.request('initialize', {
    clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.0.1' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  })
  client.notify('initialized')

  const models = await client.request('model/list', {})
  const visible = models.data.filter((model) => model.hidden !== true && typeof model.id === 'string')
  const modelA = process.env.CODEX_MODEL_A ?? visible.find((model) => model.isDefault)?.id ?? visible[0]?.id
  const modelB = process.env.CODEX_MODEL_B ?? visible.find((model) => model.id !== modelA)?.id
  if (!modelA || !modelB) throw new Error(`need two visible models, got ${visible.map((model) => model.id).join(', ')}`)
  log('models', { available: visible.map((model) => model.id), modelA, modelB })

  const started = await client.request('thread/start', {
    cwd,
    ephemeral: true,
    model: modelA,
    approvalPolicy: 'never',
  })
  const threadId = started.thread.id
  log('thread/start', { threadId, threadModel: started.thread.model, responseModel: started.model, ephemeral: started.thread.ephemeral })

  async function readThreadModel() {
    const read = await client.request('thread/read', { threadId, includeTurns: false })
    return read.thread.model
  }

  async function runTurn(label, model, text) {
    const before = await readThreadModel()
    const params = { threadId, input: [{ type: 'text', text, text_elements: [] }] }
    if (model !== undefined) params.model = model
    const startedTurn = await client.request('turn/start', params)
    const turnId = startedTurn.turn.id
    const completed = await new Promise((resolveTurn, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for turn/completed ${turnId}`)), 120_000)
      client.turnWaiters.set(`${threadId}:${turnId}`, (value) => {
        clearTimeout(timer)
        resolveTurn(value)
      })
    })
    const after = await readThreadModel()
    const answer = completed.turn.items
      ?.filter((item) => item.type === 'agentMessage')
      .map((item) => item.text)
      .join('')
    const settingsNotifications = client.notifications
      .filter((item) => item.method === 'thread/settings/updated' || item.method === 'thread/updated')
      .slice(-3)
    log(label, {
      requestedModel: model ?? null,
      turnId,
      status: completed.turn.status,
      answer,
      threadModelBefore: before,
      threadModelAfter: after,
      settingsNotifications,
    })
    return { before, after, answer, status: completed.turn.status }
  }

  const turn1 = await runTurn('turn1', undefined, 'Reply with exactly the word ALPHA and nothing else.')
  const turn2 = await runTurn('turn2', modelB, 'Reply with exactly the word BETA and nothing else.')
  const turn3 = await runTurn('turn3', undefined, 'Reply with exactly the word GAMMA and nothing else.')

  const verdict = {
    turnStartAcceptedModelField: turn2.status === 'completed',
    threadModelChangedToOverride: turn2.after === modelB,
    overridePersistedOnNextTurn: turn3.after === modelB,
    turn1Model: turn1.after,
    turn2Model: turn2.after,
    turn3Model: turn3.after,
  }
  log('verdict', verdict)
  if (!verdict.turnStartAcceptedModelField || !verdict.threadModelChangedToOverride) exitCode = 1
} catch (error) {
  log('error', { message: error instanceof Error ? error.message : String(error), stderr: client.stderr.slice(-1000) })
  exitCode = 1
} finally {
  await client.dispose()
  rmSync(cwd, { recursive: true, force: true })
  process.exit(exitCode)
}
