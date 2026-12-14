import { describe, expect, it } from 'vitest'
import type { Pipeline } from '@recastflow/core'
import { compilePipelineIR } from '@recastflow/core'
import { buildRunPlan, formatRunPlan } from '../src/run.js'

const pipeline: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'runtime-plan', targets: ['claude-code', 'opencode'], maxParallel: 4,
  nodes: [
    { id: 'upgrade', type: 'loop', max: 3, until: { node: 'compile', verify: 'pass' }, body: 'upgrade-one' },
    { id: 'checkout', type: 'command', command: 'git checkout main' },
    { id: 'deploy', type: 'foreach', over: 'services', as: 'service', maxParallel: 2, body: 'deploy-one' },
  ],
  edges: [['checkout', 'deploy'], ['deploy', 'upgrade']],
  groups: [
    { id: 'deploy-one', nodes: [
      { id: 'approve', type: 'gate', mode: 'human' },
      { id: 'build', type: 'agent', template: 'implementer', model: 'sonnet', tools: ['Read'], verify: ['pnpm test'] },
    ], edges: [['build', 'approve']] },
    { id: 'upgrade-one', nodes: [{ id: 'compile', type: 'command', command: 'pnpm build', verify: ['pnpm test'] }], edges: [] },
  ],
  verify: ['echo pipeline-ok'],
}

describe('buildRunPlan', () => {
  it('normalizes target, hash and topological task order', () => {
    const plan = buildRunPlan(pipeline)
    expect(plan.target).toBe('claude-code')
    expect(plan.irHash).toBe(compilePipelineIR(pipeline).irHash)
    expect(plan.tasks.map(task => task.id)).toEqual(['checkout', 'deploy', 'upgrade'])
    expect(plan.maxParallel).toBe(4)
    expect(plan.verify).toEqual(['echo pipeline-ok'])
  })

  it('includes agent settings and topologically ordered control bodies', () => {
    const plan = buildRunPlan(pipeline, 'opencode')
    const each = plan.tasks[1]
    expect(each).toMatchObject({ executor: 'foreach', over: 'services', as: 'service', maxParallel: 2, body: { group: 'deploy-one' } })
    if (each?.executor !== 'foreach') throw new Error('expected foreach')
    expect(each.body.tasks.map(task => task.id)).toEqual(['build', 'approve'])
    expect(each.body.tasks[0]).toMatchObject({ executor: 'agent', template: 'implementer', model: 'sonnet', tools: ['Read'], verify: ['pnpm test'] })
    expect(plan.tasks[2]).toMatchObject({ executor: 'loop', max: 3, until: { node: 'compile', verify: 'pass' }, body: { group: 'upgrade-one' } })
    expect(plan.warnings).toContain('agent "build" has no provider for target "opencode"')
  })

  it('rejects unknown and undeclared targets', () => {
    expect(() => buildRunPlan(pipeline, 'cursor' as never)).toThrow(/unknown target "cursor"/)
    expect(() => buildRunPlan({ ...pipeline, targets: ['claude-code'] }, 'opencode')).toThrow(/not in pipeline targets/)
  })
})

describe('formatRunPlan', () => {
  it('formats deterministic text with control body details', () => {
    const text = formatRunPlan(buildRunPlan(pipeline))
    expect(text).toContain('Pipeline: runtime-plan')
    expect(text.indexOf('1. checkout [command]')).toBeLessThan(text.indexOf('2. deploy [foreach]'))
    expect(text).toContain('Body: deploy-one')
    expect(text).toContain('1. build [agent]')
    expect(text).toContain('Until: compile verification passes')
    expect(text).toContain('Pipeline verify:\n- echo pipeline-ok')
  })

  it('formats JSON without extra text', () => {
    const plan = buildRunPlan(pipeline)
    expect(JSON.parse(formatRunPlan(plan, true))).toEqual(plan)
  })
})
