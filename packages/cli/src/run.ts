import { CLI_IDS, compilePipelineIR, topoOrder, type CliId, type Pipeline, type PipelineNode } from '@recastflow/core'

export type RunPlanTask = {
  id: string
  executor: PipelineNode['type']
  verify: string[]
  command?: string
  mode?: 'human' | 'auto'
  template?: string
  provider?: string
  model?: string
  tools?: string[]
  over?: string
  as?: string
  maxParallel?: number
  max?: number
  until?: { node: string; verify: 'pass' }
  body?: { group: string; tasks: RunPlanTask[] }
}

export type RunPlan = {
  pipeline: string
  target: CliId
  irHash: string
  maxParallel: number
  tasks: RunPlanTask[]
  verify: string[]
  warnings: string[]
}

function orderedNodes(pipeline: Pipeline, nodes: PipelineNode[], edges: Pipeline['edges']): PipelineNode[] {
  const scope = { ...pipeline, nodes, edges }
  const byId = new Map(nodes.map(node => [node.id, node]))
  return topoOrder(scope).map(id => byId.get(id)).filter((node): node is PipelineNode => node !== undefined)
}

function taskFor(pipeline: Pipeline, node: PipelineNode): RunPlanTask {
  const task: RunPlanTask = { id: node.id, executor: node.type, verify: [...(node.verify ?? [])] }
  if (node.type === 'command') task.command = node.command
  if (node.type === 'gate') task.mode = node.mode
  if (node.type === 'agent' || node.type === 'skill') {
    if (node.template !== undefined) task.template = node.template
    if (node.provider !== undefined) task.provider = node.provider
    if (node.model !== undefined) task.model = node.model
    task.tools = [...(node.tools ?? [])]
  }
  if (node.type === 'foreach' || node.type === 'loop') {
    const group = pipeline.groups?.find(item => item.id === node.body)
    task.body = {
      group: node.body!,
      tasks: group === undefined ? [] : orderedNodes(pipeline, group.nodes, group.edges ?? []).map(item => taskFor(pipeline, item)),
    }
  }
  if (node.type === 'foreach') {
    task.over = node.over
    task.as = node.as ?? 'item'
    task.maxParallel = node.maxParallel ?? 1
  }
  if (node.type === 'loop') {
    task.max = node.max
    if (node.until !== undefined) task.until = { ...node.until }
  }
  return task
}

function flattenTasks(tasks: RunPlanTask[]): RunPlanTask[] {
  return tasks.flatMap(task => [task, ...(task.body === undefined ? [] : flattenTasks(task.body.tasks))])
}

export function buildRunPlan(pipeline: Pipeline, target?: CliId): RunPlan {
  const selected = target ?? pipeline.targets[0]
  if (!(CLI_IDS as readonly string[]).includes(selected)) {
    throw new Error(`unknown target "${selected}" (expected one of [${CLI_IDS.join(', ')}])`)
  }
  if (!pipeline.targets.includes(selected)) {
    throw new Error(`target "${selected}" is not in pipeline targets [${pipeline.targets.join(', ')}]`)
  }
  const tasks = orderedNodes(pipeline, pipeline.nodes, pipeline.edges).map(node => taskFor(pipeline, node))
  const warnings = selected === 'opencode'
    ? flattenTasks(tasks)
        .filter(task => task.executor === 'agent' && task.provider === undefined)
        .map(task => `agent "${task.id}" has no provider for target "opencode"`)
    : []
  return {
    pipeline: pipeline.name,
    target: selected,
    irHash: compilePipelineIR(pipeline).irHash,
    maxParallel: pipeline.maxParallel ?? 1,
    tasks,
    verify: [...(pipeline.verify ?? [])],
    warnings,
  }
}

function taskLines(task: RunPlanTask, index: number, indent: string): string[] {
  const lines = [`${indent}${index + 1}. ${task.id} [${task.executor}]`]
  const detail = `${indent}   `
  if (task.command !== undefined) lines.push(`${detail}Command: ${task.command}`)
  if (task.mode !== undefined) lines.push(`${detail}Mode: ${task.mode}`)
  if (task.executor === 'agent' || task.executor === 'skill') {
    lines.push(`${detail}Template: ${task.template ?? task.id}`)
    lines.push(`${detail}Provider: ${task.provider ?? 'default'}`)
    lines.push(`${detail}Model: ${task.model ?? 'default'}`)
    lines.push(`${detail}Tools: ${task.tools?.length ? task.tools.join(', ') : 'default'}`)
  }
  if (task.executor === 'foreach') {
    lines.push(`${detail}Over: ${task.over} as ${task.as}`)
    lines.push(`${detail}Max parallel: ${task.maxParallel}`)
  }
  if (task.executor === 'loop') {
    lines.push(`${detail}Max rounds: ${task.max}`)
    if (task.until !== undefined) lines.push(`${detail}Until: ${task.until.node} verification passes`)
  }
  lines.push(`${detail}Verify: ${task.verify.length === 0 ? 'none' : task.verify.join(', ')}`)
  if (task.body !== undefined) {
    lines.push(`${detail}Body: ${task.body.group}`)
    task.body.tasks.forEach((bodyTask, bodyIndex) => lines.push(...taskLines(bodyTask, bodyIndex, `${detail}`)))
  }
  return lines
}

export function formatRunPlan(plan: RunPlan, json = false): string {
  if (json) return JSON.stringify(plan, null, 2)
  const lines = [
    `Pipeline: ${plan.pipeline}`,
    `Target: ${plan.target}`,
    `IR hash: ${plan.irHash}`,
    `Max parallel: ${plan.maxParallel}`,
    '',
    'Tasks:',
  ]
  plan.tasks.forEach((task, index) => lines.push(...taskLines(task, index, '')))
  lines.push('', plan.verify.length === 0 ? 'Pipeline verify: none' : 'Pipeline verify:', ...plan.verify.map(command => `- ${command}`))
  return lines.join('\n')
}
