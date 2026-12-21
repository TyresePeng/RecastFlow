import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { BUILTIN_AGENT_TEMPLATES } from '@recastflow/adapters'
import type { Executor, TaskExecution } from './index.js'

const windows = process.platform === 'win32'

function agentExecutable(target: TaskExecution['target']): [string, ...string[]] {
  const name = target === 'claude-code' ? 'claude' : 'opencode'
  if (!windows) return [name]
  for (const folder of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const native = join(folder, `${name}.exe`)
    if (existsSync(native)) return [native]
    const pkg = target === 'claude-code' ? '@anthropic-ai/claude-code' : 'opencode-ai'
    const bin = join(folder, 'node_modules', pkg, 'bin', `${name}.exe`)
    if (existsSync(bin)) return [bin]
    const script = target === 'claude-code' ? join(folder, 'node_modules', pkg, 'cli.js')
      : join(folder, 'node_modules', pkg, 'bin', name)
    if (existsSync(script)) return [process.execPath, script]
  }
  throw new Error(`${name} executable not found on PATH`)
}

function agentInvocation(task: TaskExecution) {
  const { node, target, inputs } = task
  const [file, ...prefix] = agentExecutable(target)
  const template = node.template && Object.hasOwn(BUILTIN_AGENT_TEMPLATES, node.template)
    ? BUILTIN_AGENT_TEMPLATES[node.template].prompt : undefined
  const instructions = node.instructions?.replace(/\$\{input\.([a-z][a-z0-9-]*)\}/g, (_, name: string) => {
    const value = Object.hasOwn(inputs, name) ? inputs[name] : ''
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
  const prompt = [template, instructions, `Complete only the current task (${node.id}).`, `Run inputs (JSON): ${JSON.stringify(inputs)}`].filter(Boolean).join('\n\n')
  const args = target === 'claude-code' ? ['--print', '--output-format', 'json'] : ['run', '--format', 'json', '--title', node.id]
  if (node.template && !template) args.push('--agent', node.template)
  if (node.model) args.push('--model', target === 'opencode' && node.provider && !node.model.includes('/')
    ? `${node.provider}/${node.model}` : node.model)
  if (node.tools && target === 'claude-code') args.push('--tools', node.tools.join(','))
  if (node.tools && target === 'opencode') throw new Error('managed OpenCode tasks do not support a node-level tools list')
  return { file, args: [...prefix, ...args], prompt }
}

export const executeTask: Executor = async task => {
  const agent = task.node.type === 'agent' ? agentInvocation(task) : undefined
  const shell = windows ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh'
  const file = agent?.file ?? shell
  // cmd.exe /s strips the first and last quotes; keep authored quoting inside that pair.
  const args = agent?.args ?? (windows ? ['/d', '/s', '/c', `"${task.node.command!}"`] : ['-c', task.node.command!])
  const env = { ...process.env, RECASTFLOW_INPUTS_JSON: JSON.stringify(task.inputs) }
  const child = spawn(file, args, { cwd: task.cwd, env, detached: !windows, windowsHide: true,
    windowsVerbatimArguments: windows && !agent, stdio: ['pipe', 'pipe', 'pipe'] })
  let sessionId: string | undefined
  let failed = false
  let timedOut = false
  let partial = ''
  let stopped = false
  let termination: Promise<void> | undefined
  let escalation: ReturnType<typeof setTimeout> | undefined
  const stdout = new StringDecoder('utf8')
  const stderr = new StringDecoder('utf8')
  function inspect(line: string) {
    if (!agent) return
    try {
      const entry = JSON.parse(line) as Record<string, unknown>
      const session = entry.session_id ?? entry.sessionID
      if (typeof session === 'string') sessionId = session
      if (entry.is_error === true || entry.type === 'error') failed = true
    } catch { /* unstructured host output remains available in logs */ }
  }
  function stop() {
    if (stopped || !child.pid) return
    stopped = true
    const pid = child.pid
    if (windows) {
      const killer = spawn('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
      termination = new Promise(resolve => {
        killer.once('error', () => { child.kill(); resolve() })
        killer.once('close', code => { if (code !== 0) child.kill(); resolve() })
      })
    } else {
      try { process.kill(-pid, 'SIGTERM') } catch { return }
      termination = new Promise(resolve => {
        escalation = setTimeout(() => {
          try { process.kill(-pid, 'SIGKILL') } catch { /* group already exited */ }
          resolve()
        }, 500)
      })
    }
  }
  child.stdout.on('data', (buffer: Buffer) => {
    const text = stdout.write(buffer)
    task.log('stdout', text)
    if (!agent) return
    const lines = (partial + text).split('\n')
    partial = (lines.pop() ?? '').slice(0, 1_000_000)
    lines.forEach(inspect)
  })
  child.stderr.on('data', (buffer: Buffer) => task.log('stderr', stderr.write(buffer)))
  child.stdin.on('error', () => {})
  const result = new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve(code ?? 1))
  })
  task.signal.addEventListener('abort', stop, { once: true })
  if (task.signal.aborted) stop()
  const timer = setTimeout(() => { timedOut = true; stop() }, task.node.timeoutMs ?? 300_000)
  child.stdin.end(agent?.prompt)
  try {
    const code = await result
    await termination
    const final = stdout.end()
    task.log('stdout', final)
    task.log('stderr', stderr.end())
    inspect(partial + final)
    if (timedOut) throw new Error('task timed out')
    return { exitCode: failed && code === 0 ? 1 : code, sessionId }
  } finally {
    clearTimeout(timer)
    clearTimeout(escalation)
    task.signal.removeEventListener('abort', stop)
  }
}
