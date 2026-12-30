// Throwaway spike (Task 11): verify Claude Agent SDK streaming-input setModel()/interrupt().
// Run live:   bun run dsh-bridge/spikes/claude-streaming-model-switch.mjs
// Run double: bun run dsh-bridge/spikes/claude-streaming-model-switch.mjs --mock
// Requires the DSH profile's @anthropic-ai/claude-agent-sdk installation.

import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const MOCK = process.argv.includes('--mock')
const PROFILE_DIR = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')
const MODEL_A = process.env.CLAUDE_MODEL_A ?? 'claude-haiku-4-5'
const MODEL_B = process.env.CLAUDE_MODEL_B ?? 'claude-sonnet-4-5'

function resolveSdk() {
  if (process.env.CLAUDE_AGENT_SDK_PATH) return process.env.CLAUDE_AGENT_SDK_PATH
  const req = createRequire(join(PROFILE_DIR, 'package.json'))
  return req.resolve('@anthropic-ai/claude-agent-sdk')
}

function log(stage, data) {
  console.log(JSON.stringify({ stage, ...data }))
}

function makeInputStream() {
  const END = Symbol('end')
  const queue = []
  let wake
  let closed = false
  return {
    push(message) {
      if (closed) throw new Error('input stream already closed')
      queue.push(message)
      wake?.()
    },
    close() {
      if (closed) return
      closed = true
      queue.push(END)
      wake?.()
    },
    stream: (async function* () {
      while (true) {
        if (queue.length === 0) {
          await new Promise((resolve) => { wake = resolve })
          wake = undefined
        }
        const item = queue.shift()
        if (item === END) return
        yield item
      }
    })(),
  }
}

function userMessage(text) {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = check()
    if (value !== undefined && value !== false) return value
    await sleep(50)
  }
  throw new Error(`timeout waiting for ${label} after ${timeoutMs}ms`)
}

// Protocol-level test double: speaks the SDK's stream-json control protocol
// without calling Anthropic. It proves what Query sends over stdin and whether
// interrupt()/setModel() keep the process alive, not what a real model answers.
class FakeClaudeCli extends EventEmitter {
  constructor(modelA, modelB) {
    super()
    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.modelA = modelA
    this.modelB = modelB
    this.model = modelA
    this.killed = false
    this.exitCode = null
    this.signalCode = null
    this.turnTimer = undefined
    this.interruptCount = 0
    this.setModelRequests = []
    this.buffer = ''
    this.stdin.on('data', (chunk) => {
      this.buffer += chunk.toString()
      let index
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (line.trim().length === 0) continue
        this.handle(JSON.parse(line))
      }
    })
  }

  emitLine(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`)
  }

  respond(requestId, response) {
    this.emitLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })
  }

  sendResult(text) {
    this.emitLine({
      type: 'result',
      subtype: 'success',
      duration_ms: 1,
      duration_api_ms: 1,
      is_error: false,
      num_turns: 1,
      result: text,
      stop_reason: null,
      total_cost_usd: 0,
      usage: {},
      modelUsage: { [this.model]: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 1000, maxOutputTokens: 1000 } },
      permission_denials: [],
      uuid: '00000000-0000-4000-8000-000000000001',
      session_id: '00000000-0000-4000-8000-000000000002',
    })
  }

  sendAssistant(text, extraBlocks = []) {
    this.emitLine({
      type: 'assistant',
      message: {
        id: 'msg_fake',
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [{ type: 'text', text }, ...extraBlocks],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      parent_tool_use_id: null,
      uuid: '00000000-0000-4000-8000-000000000003',
      session_id: '00000000-0000-4000-8000-000000000002',
    })
  }

  handle(message) {
    if (message.type === 'control_request') {
      const request = message.request
      if (request.subtype === 'initialize') {
        this.respond(message.request_id, {
          commands: [],
          agents: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [
            { value: this.modelA, displayName: this.modelA, description: 'fake A' },
            { value: this.modelB, displayName: this.modelB, description: 'fake B' },
          ],
          account: {},
        })
        this.emitLine({
          type: 'system',
          subtype: 'init',
          apiKeySource: 'none',
          claude_code_version: 'spike-fake',
          cwd: '/tmp',
          tools: ['Bash'],
          mcp_servers: [],
          model: this.model,
          permissionMode: 'bypassPermissions',
          slash_commands: [],
          output_style: 'default',
          skills: [],
          plugins: [],
          capabilities: ['interrupt_receipt_v1'],
          uuid: '00000000-0000-4000-8000-000000000004',
          session_id: '00000000-0000-4000-8000-000000000002',
        })
        return
      }
      if (request.subtype === 'set_model') {
        this.setModelRequests.push(request.model)
        this.model = request.model ?? this.modelA
        this.respond(message.request_id, {})
        return
      }
      if (request.subtype === 'interrupt') {
        this.interruptCount += 1
        clearTimeout(this.turnTimer)
        this.respond(message.request_id, { still_queued: [] })
        this.sendResult('interrupted')
        return
      }
      this.respond(message.request_id, {})
      return
    }
    if (message.type !== 'user') return
    const content = message.message?.content
    const text = Array.isArray(content)
      ? content.filter((block) => block.type === 'text').map((block) => block.text).join('')
      : String(content ?? '')
    if (text.includes('sleep 30')) {
      this.sendAssistant('', [{ type: 'tool_use', id: 'toolu_fake_sleep', name: 'Bash', input: { command: 'sleep 30' } }])
      this.turnTimer = setTimeout(() => this.sendResult('slow-done'), 30_000)
      return
    }
    this.sendAssistant(`ok:${text}`)
    this.sendResult(`ok:${text}`)
  }

  kill() {
    this.killed = true
    this.emit('exit', null, 'SIGTERM')
    return true
  }
}

const sdkPath = resolveSdk()
const { query } = await import(pathToFileURL(sdkPath).href)
const cwd = mkdtempSync(join(tmpdir(), 'claude-streaming-spike-'))
const input = makeInputStream()
let fake
const events = []
const results = []
let assistantModels = []
let consumerDone = false
let consumerError

const options = {
  cwd,
  persistSession: false,
  model: MODEL_A,
  settingSources: [],
  permissionMode: 'bypassPermissions',
  allowDangerouslySkipPermissions: true,
  disallowedTools: ['AskUserQuestion'],
  ...(MOCK ? { spawnClaudeCodeProcess: () => { fake = new FakeClaudeCli(MODEL_A, MODEL_B); return fake } } : {}),
}

log('start', { mode: MOCK ? 'protocol-double' : 'live', sdk: sdkPath, cwd, modelA: MODEL_A, modelB: MODEL_B })

const q = query({ prompt: input.stream, options })
const consumer = (async () => {
  try {
    for await (const message of q) {
      events.push(message)
      if (message.type === 'assistant') {
        const model = message.message?.model
        if (model && model !== '<synthetic>') assistantModels.push(model)
      }
      if (message.type === 'system' && message.subtype === 'init') {
        log('system/init', { model: message.model, capabilities: message.capabilities, tools: message.tools?.length })
      }
      if (message.type === 'result') {
        const entry = {
          subtype: message.subtype,
          is_error: message.is_error,
          result: message.result,
          duration_ms: message.duration_ms,
          assistantModels: [...assistantModels],
          modelUsageKeys: Object.keys(message.modelUsage ?? {}),
        }
        assistantModels = []
        results.push(entry)
        log('result', { index: results.length - 1, ...entry })
      }
    }
  } catch (error) {
    consumerError = error
    log('consumer/error', { message: error instanceof Error ? error.message : String(error) })
  } finally {
    consumerDone = true
  }
})()

function waitForResult(index, timeoutMs, label) {
  return waitFor(() => {
    if (results.length > index) return results[index]
    if (consumerError) throw consumerError
    if (consumerDone) throw new Error(`query stream ended before ${label}`)
    return undefined
  }, timeoutMs, label)
}

function waitForToolUse(timeoutMs) {
  return waitFor(() => {
    for (const message of events) {
      if (message.type !== 'assistant') continue
      const blocks = message.message?.content
      if (Array.isArray(blocks) && blocks.some((block) => block.type === 'tool_use')) return true
    }
    if (consumerDone) throw new Error('query stream ended before tool_use')
    return undefined
  }, timeoutMs, 'tool_use')
}

let exitCode = 0
try {
  input.push(userMessage('Reply with exactly the single word ALPHA and nothing else.'))
  const first = await waitForResult(0, 120_000, 'turn 1 result')
  if (first.is_error) {
    log('blocker', { reason: 'Claude Agent SDK returned an error result for turn 1', result: first.result })
    exitCode = 2
    throw new Error(`turn 1 error result: ${first.result}`)
  }

  await q.setModel(MODEL_B)
  log('setModel/resolved', { model: MODEL_B, mockSetModelRequests: fake?.setModelRequests })
  input.push(userMessage('Reply with exactly the single word BETA and nothing else.'))
  const second = await waitForResult(1, 120_000, 'turn 2 result')
  if (second.is_error) throw new Error(`turn 2 error result: ${second.result}`)
  const switched = second.assistantModels.length > 0 && first.assistantModels.length > 0
    && second.assistantModels.some((model) => !first.assistantModels.includes(model))
  log('model-switch', {
    turn1AssistantModels: first.assistantModels,
    turn2AssistantModels: second.assistantModels,
    modelUsageKeys: second.modelUsageKeys,
    visibleModelChange: switched,
  })

  input.push(userMessage('Use the Bash tool to run the shell command `sleep 30`, wait for it to finish, then reply with exactly SLOW_DONE. Do not do anything else.'))
  await waitForToolUse(60_000)
  log('tool_use/observed', { resultCount: results.length })
  const interruptReceipt = await q.interrupt()
  log('interrupt/resolved', { receipt: interruptReceipt ?? null, mockKilled: fake?.killed, mockInterruptCount: fake?.interruptCount })
  const interrupted = await waitForResult(2, 30_000, 'interrupted turn result')
  log('interrupt/turn-result', { result: interrupted, mockKilled: fake?.killed })

  input.push(userMessage('Reply with exactly the single word RECOVERED and nothing else.'))
  const recovered = await waitForResult(3, 120_000, 'recovery turn result')
  if (recovered.is_error) throw new Error(`recovery error result: ${recovered.result}`)
  log('recovery', {
    result: recovered.result,
    assistantModels: recovered.assistantModels,
    mockKilled: fake?.killed,
    mockInterruptCount: fake?.interruptCount,
  })
  log('verdict', {
    setModelSwitched: switched,
    processSurvivedInterrupt: !consumerDone && !fake?.killed,
    subsequentMessageWorked: recovered.assistantModels.length > 0,
  })
} catch (error) {
  log('error', { message: error instanceof Error ? error.message : String(error) })
  if (exitCode === 0) exitCode = 1
} finally {
  input.close()
  await Promise.race([consumer, sleep(2_000)])
  try { q.close() } catch {}
  await Promise.race([sleep(200), consumer])
  rmSync(cwd, { recursive: true, force: true })
  process.exit(exitCode)
}
