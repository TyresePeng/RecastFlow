import { describe, expect, it } from 'vitest'
import { artifactPath, renderFrontmatter, flowSection, entryCommand, taskSection } from '../src/shared.js'
import type { Pipeline, PipelineNode } from '@recastflow/core'

const p: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'demo', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'human' },
    { id: 'c', type: 'command', command: 'git commit' },
  ],
  edges: [['a', 'g'], ['g', 'c']],
}

describe('artifactPath', () => {
  it('docs/recastflow/<pipeline>/<node>.md', () => {
    expect(artifactPath('demo', 'a')).toBe('docs/recastflow/demo/a.md')
  })
})

const autoP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'auto', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'auto' },
    { id: 'c', type: 'command', command: 'git commit' },
  ],
  edges: [['a', 'g'], ['g', 'c']],
}

const autoFinalP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'autofinal', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'auto' },
  ],
  edges: [['a', 'g']],
}

const skillP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'skillflow', targets: ['claude-code'],
  nodes: [{ id: 's', type: 'skill', template: 'my-skill' }],
  edges: [],
}

const noDescP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'nodesc', targets: ['claude-code'],
  nodes: [{ id: 'a', type: 'agent', template: 'spec-writer' }],
  edges: [],
}

const branchP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'branch', targets: ['claude-code', 'opencode'],
  nodes: [
    { id: 'prepare', type: 'agent', template: 'spec-writer' },
    { id: 'test', type: 'command', command: 'npm test' },
    // 故意让 repair 先于 deploy 声明：拓扑出队顺序应由边声明决定。
    { id: 'repair', type: 'agent', template: 'implementer' },
    { id: 'deploy', type: 'agent', template: 'implementer' },
  ],
  edges: [
    ['prepare', 'test'],
    { from: 'test', to: 'deploy', when: 'on-success', label: 'green' },
    { from: 'test', to: 'repair', when: 'on-failure', label: 'red' },
  ],
}

// P0 运行时字段全覆盖（与 fixtures/runtime.cf.yaml 同一份流水线，内联以便本文件不读盘）
const runtimeP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'runtime-demo', description: '演示输入、验收与重试的编译产物',
  targets: ['claude-code', 'opencode'],
  inputs: [
    { name: 'branch', description: '要发布的分支', default: 'feature/demo' },
    { name: 'services', type: 'list', required: true },
  ],
  env: [{ name: 'GH_HOST', required: true }],
  verify: ['echo pipeline-ok'],
  nodes: [
    { id: 'checkout', type: 'command', command: 'git checkout ${input.branch}', retry: { max: 3, on: 'transient', backoffMs: 5000 } },
    { id: 'audit', type: 'agent', template: 'implementer', provider: 'anthropic', instructions: '审查 ${input.branch} 上的变更',
      verify: ['pnpm test'], outputs: [{ name: 'report', type: 'json' }], retry: { max: 2 }, timeoutMs: 900000 },
    { id: 'approve', type: 'gate', mode: 'human' },
    { id: 'build', type: 'command', command: 'pnpm build', verify: ['pnpm test'], timeoutMs: 600000, continueOnError: true },
  ],
  edges: [['checkout', 'audit'], ['audit', 'approve'], ['approve', 'build']],
}

const controlP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'control-demo', targets: ['claude-code'], inputs: [{ name: 'services', type: 'list' }],
  nodes: [
    { id: 'each', type: 'foreach', over: 'services', as: 'service', body: 'deploy-one' },
    { id: 'again', type: 'loop', max: 3, until: { node: 'compile', verify: 'pass' }, body: 'upgrade-one' },
  ],
  edges: [['each', 'again']],
  groups: [
    { id: 'deploy-one', nodes: [{ id: 'audit-inner', type: 'agent', template: 'implementer' }, { id: 'approve-inner', type: 'gate', mode: 'human' }], edges: [['audit-inner', 'approve-inner']] },
    { id: 'upgrade-one', nodes: [{ id: 'compile', type: 'command', command: 'pnpm build', verify: ['pnpm test'] }] },
  ],
}

describe('renderFrontmatter', () => {
  it('renders --- block, skips empty values', () => {
    const fm = renderFrontmatter({ name: 'a', tools: ['Read', 'Glob'], model: undefined, description: '' })
    expect(fm).toBe("---\nname: 'a'\ntools:\n  - 'Read'\n  - 'Glob'\n---\n")
  })
  it('single-quotes scalars and doubles embedded quotes', () => {
    expect(renderFrontmatter({ description: 'Builds a: thing' })).toContain("description: 'Builds a: thing'")
    expect(renderFrontmatter({ title: 'C# guide' })).toBe("---\ntitle: 'C# guide'\n---\n")
    expect(renderFrontmatter({ name: "it's" })).toBe("---\nname: 'it''s'\n---\n")
  })
})

describe('taskSection', () => {
  it('taskSection returns the Task heading before Flow', () => {
    expect(taskSection({ id: 'a', type: 'agent', instructions: '写规格' })).toBe('## Task\n写规格\n\n')
    expect(taskSection({ id: 'a', type: 'agent' })).toBe('')
    // 只含空白的说明会穿过 schema：原文保留，不做 trim
    expect(taskSection({ id: 'a', type: 'agent', instructions: '   ' })).toBe('## Task\n   \n\n')
  })
})

describe('flowSection', () => {
  it('states upstream artifacts, own artifact, downstream handoff', () => {
    const s = flowSection(p, { id: 'a', type: 'agent', template: 'spec-writer' })
    expect(s).toContain('docs/recastflow/demo/a.md')
    expect(s).toContain('No upstream node')
    expect(s).toContain('g')
  })
  it('gate flow mentions waiting for human approval', () => {
    expect(flowSection(p, { id: 'g', type: 'gate', mode: 'human' })).toMatch(/approval/i)
  })
  it('auto gate hands off downstream without approval ask', () => {
    const s = flowSection(autoP, { id: 'g', type: 'gate', mode: 'auto' })
    expect(s).toContain('Gate (auto)')
    expect(s).toContain('proceed to c')
    expect(s).not.toMatch(/approval/i)
    expect(s).not.toContain('AskUserQuestion')
  })
  it('auto gate as final node closes the pipeline without approval ask', () => {
    const s = flowSection(autoFinalP, { id: 'g', type: 'gate', mode: 'auto' })
    expect(s).toContain('close the pipeline')
    expect(s).not.toMatch(/approval/i)
    expect(s).not.toContain('AskUserQuestion')
  })
  it('command node skips the artifact line', () => {
    const s = flowSection(p, { id: 'c', type: 'command', command: 'git commit' })
    expect(s).not.toContain('Your artifact')
  })
  it('compiles success/failure outgoing branches as explicit soft prompt instructions', () => {
    const s = flowSection(branchP, branchP.nodes[1]!)
    expect(s).toContain('when this step succeeds, hand off to deploy; when it fails, do not hand off to deploy')
    expect(s).toContain('when this step fails, hand off to repair; when it succeeds, do not hand off to repair')
    expect(s).toContain('on-success, label "green"')
    expect(s).toContain('on-failure, label "red"')
    expect(s).toContain('prompt-level soft constraints')
    expect(s).toContain('not server-side scheduling')
  })
  it('compiles each conditional target with its own run/skip incoming rule', () => {
    const success = flowSection(branchP, branchP.nodes.find(n => n.id === 'deploy')!)
    expect(success).toContain('run this step only if test succeeded; skip it if test failed')
    expect(success).not.toContain('run this step only if test failed')
    const failure = flowSection(branchP, branchP.nodes.find(n => n.id === 'repair')!)
    expect(failure).toContain('run this step only if test failed; skip it if test succeeded')
    expect(failure).not.toContain('run this step only if test succeeded')
  })
  it('keeps legacy tuples and explicit always objects byte-for-byte equivalent', () => {
    const alwaysP: Pipeline = {
      ...p,
      edges: [
        { from: 'a', to: 'g', when: 'always' },
        { from: 'g', to: 'c', when: 'always' },
      ],
    }
    expect(entryCommand(alwaysP)).toBe(entryCommand(p))
    for (const node of p.nodes) expect(flowSection(alwaysP, node)).toBe(flowSection(p, node))
  })
  it('flowSection lists outputs and acceptance checks after the artifact line', () => {
    const audit = flowSection(runtimeP, runtimeP.nodes[1]!)
    expect(audit).toContain('- Your artifact: write your result to docs/recastflow/runtime-demo/audit.md.\n- Outputs: report (json). State them explicitly so the next step can pick them up.\n- Acceptance checks: after this step, run "pnpm test"; every command must exit 0.\n')
    const node: PipelineNode = {
      id: 'a', type: 'agent', template: 'spec-writer', outputs: [{ name: 'report', type: 'json' }, { name: 'summary' }], verify: ['pnpm test', 'pnpm lint'],
    }
    const s = flowSection(p, node)
    const artifact = s.indexOf('Your artifact')
    const outputs = s.indexOf('Outputs: report (json), summary (string). State them explicitly so the next step can pick them up.')
    const checks = s.indexOf('Acceptance checks: after this step, run "pnpm test", then "pnpm lint"; every command must exit 0.')
    expect(artifact).toBeGreaterThanOrEqual(0)
    expect(outputs).toBeGreaterThan(artifact)
    expect(checks).toBeGreaterThan(outputs)
    expect(s.indexOf('- Downstream:')).toBeGreaterThan(checks)
  })
  it('flowSection and entryCommand ignore provider and continueOnError: false', () => {
    const agent = p.nodes[0]!
    const silent: Pipeline = { ...p, nodes: [{ ...agent, provider: 'anthropic', continueOnError: false }, ...p.nodes.slice(1)] }
    expect(flowSection(silent, silent.nodes[0]!)).toBe(flowSection(p, agent))
    expect(entryCommand(silent)).toBe(entryCommand(p))
  })
  it('flowSection keeps whitespace-only verify commands as written', () => {
    expect(flowSection(noDescP, { id: 'a', type: 'agent', verify: ['   '] })).toContain('after this step, run "   "; every command must exit 0.')
  })
})

describe('control flow entry text', () => {
  it('describes foreach and loop bodies and nested gates', () => {
    const text = entryCommand(controlP)
    expect(text).toContain('For each item in services, execute group deploy-one')
    expect(text).toContain('audit-inner: agent')
    expect(text).toContain('approve-inner: GATE (wait for human approval)')
    expect(text).toContain('Repeat group upgrade-one until compile acceptance passes, at most 3 rounds')
    expect(text).toContain('At every human gate, stop and wait for the user')
  })
  it('lists group nodes in dependency order, not declaration order', () => {
    const reversed: Pipeline = {
      ...controlP,
      groups: [{
        id: 'deploy-one',
        nodes: [{ id: 'approve-inner', type: 'gate', mode: 'human' }, { id: 'audit-inner', type: 'agent' }],
        edges: [['audit-inner', 'approve-inner']],
      }, controlP.groups![1]!],
    }
    const text = entryCommand(reversed)
    expect(text.indexOf('audit-inner: agent')).toBeLessThan(text.indexOf('approve-inner: GATE'))
  })
  it('describes group runtime policies and conditional branches', () => {
    const pipeline: Pipeline = {
      ...controlP,
      groups: [{
        id: 'deploy-one',
        nodes: [
          {
            id: 'build-inner',
            type: 'command',
            command: 'pnpm build',
            verify: ['pnpm test'],
            outputs: [{ name: 'report', type: 'json' }],
            retry: { max: 2, on: 'transient', backoffMs: 1000 },
            timeoutMs: 600000,
            continueOnError: true,
          },
          { id: 'deploy-inner', type: 'agent', template: 'implementer' },
          { id: 'repair-inner', type: 'skill', template: 'repair' },
        ],
        edges: [
          { from: 'build-inner', to: 'deploy-inner', when: 'on-success', label: 'green' },
          { from: 'build-inner', to: 'repair-inner', when: 'on-failure', label: 'red' },
        ],
      }, controlP.groups![1]!],
    }

    const text = entryCommand(pipeline)
    expect(text).toContain('Verify: run "pnpm test" after this step; every command must exit 0.')
    expect(text).toContain('Outputs: report (json)')
    expect(text).toContain('Retry: up to 2 extra attempts on transient failures, waiting 1000 ms between attempts.')
    expect(text).toContain('Timeout: 600000 ms.')
    expect(text).toContain('On failure: continue with the next step.')
    expect(text).toContain('run this step only if build-inner succeeded; skip it if build-inner failed')
    expect(text).toContain('run this step only if build-inner failed; skip it if build-inner succeeded')
    expect(text).toContain('when this step succeeds, hand off to deploy-inner')
    expect(text).toContain('when this step fails, hand off to repair-inner')
  })
})

describe('entryCommand', () => {
  it('lists ordered steps with gate and command notes', () => {
    const s = entryCommand(p)
    expect(s).toContain('a')
    expect(s).toContain('AskUserQuestion')
    expect(s).toContain('git commit')
    expect(s).toContain('docs/recastflow/demo')
  })
  it('auto gate proceeds automatically without approval prompt', () => {
    const s = entryCommand(autoP)
    expect(s).toContain('GATE (auto')
    expect(s).not.toMatch(/approval/i)
    expect(s).not.toContain('AskUserQuestion')
  })
  it('skill node instructs following the skill, not subagent delegation', () => {
    const s = entryCommand(skillP)
    expect(s).toContain('follow the skill "my-skill"')
    expect(s).not.toContain('delegate via the subagent')
  })
  it('omits blank line when description is absent', () => {
    expect(entryCommand(noDescP)).not.toContain('\n\n\n')
  })
  it('omits the closing wait line for auto-only-gate pipelines', () => {
    expect(entryCommand(autoP)).not.toContain('stop and wait')
  })
  it('keeps the closing wait line for pipelines with human gates', () => {
    expect(entryCommand(p)).toContain('stop and wait')
  })
  it('keeps topological order and compiles both conditional paths in the entry command', () => {
    const s = entryCommand(branchP)
    const prepare = s.indexOf('1. prepare:')
    const test = s.indexOf('2. test:')
    const deploy = s.indexOf('3. deploy:')
    const repair = s.indexOf('4. repair:')
    expect(prepare).toBeGreaterThanOrEqual(0)
    expect(test).toBeGreaterThan(prepare)
    expect(deploy).toBeGreaterThan(test)
    expect(repair).toBeGreaterThan(deploy)
    expect(s).toContain('run this step only if test succeeded; skip it if test failed')
    expect(s).toContain('run this step only if test failed; skip it if test succeeded')
    expect(s).toContain('when this step succeeds, hand off to deploy')
    expect(s).toContain('when this step fails, hand off to repair')
    expect(s).toContain('prompt-level soft constraints')
    expect(s).toContain('not server-side scheduling or execution')
  })
  it('entryCommand lists inputs before the steps and environment variables after them', () => {
    const s = entryCommand(runtimeP)
    const inputs = s.indexOf('Inputs:')
    const env = s.indexOf('Environment variables:')
    expect(s).toContain('Inputs:\n- branch (default "feature/demo"): 要发布的分支\n- services (required, list)\nAsk the user for required inputs before starting. When a step references `${input.<name>}`, pass the collected value along.\n')
    expect(s).toContain('Environment variables:\n- GH_HOST (required)\nTheir values come from the real environment. Never ask the user for them.\n')
    expect(inputs).toBeGreaterThanOrEqual(0)
    expect(env).toBeGreaterThan(inputs)
    expect(s.indexOf('1. checkout:')).toBeGreaterThan(env)
    // 标记：required / default / optional，list 类型追加一项；说明接在右括号之后
    const marked = entryCommand({
      ...runtimeP,
      inputs: [{ name: 'note' }, { name: 'tags', type: 'list' }, { name: 'services', type: 'list', required: true, description: '要部署的服务' }],
      env: [{ name: 'CI', description: '持续集成标志' }, { name: 'GH_HOST', required: true, description: '代码托管地址' }],
    })
    expect(marked).toContain('\n- note (optional)\n')
    expect(marked).toContain('\n- tags (optional, list)\n')
    expect(marked).toContain('\n- services (required, list): 要部署的服务\n')
    expect(marked).toContain('\n- CI: 持续集成标志\n')
    expect(marked).toContain('\n- GH_HOST (required): 代码托管地址\n')
    // 条件分支提示在先，输入与环境变量两块在后
    const branched = entryCommand({ ...branchP, inputs: [{ name: 'note' }] })
    expect(branched.indexOf('Conditional branches are prompt-level soft constraints')).toBeLessThan(branched.indexOf('Inputs:'))
    expect(branched.indexOf('Inputs:')).toBeLessThan(branched.indexOf('1. prepare:'))
  })
  it('entryCommand adds verify, outputs, retry, timeout and failure lines to a step', () => {
    const s = entryCommand(runtimeP)
    expect(s).toContain('\n1. checkout: run command: git checkout ${input.branch}\n   Retry: up to 3 extra attempts on transient failures, waiting 5000 ms between attempts.\n')
    expect(s).toContain('\n2. audit: agent (implementer) — delegate via the subagent named "audit"\n   Verify: run "pnpm test" after this step; every command must exit 0.\n   Outputs: report (json)\n   Retry: up to 2 extra attempts after any failure, without waiting between attempts.\n   Timeout: 900000 ms.\n')
    expect(s).toContain('\n3. approve: GATE (wait for human approval before continuing)\n   Use an AskUserQuestion-style prompt; do NOT proceed without explicit approval.\n4. build: run command: pnpm build\n   Verify: run "pnpm test" after this step; every command must exit 0.\n   Timeout: 600000 ms.\n   On failure: continue with the next step.\n')
    // max 为 1 用单数；backoffMs 为 0 与缺省同样不等待；多条验收命令、多个产出用逗号连接
    const varied = entryCommand({
      ...runtimeP,
      nodes: [
        { id: 'checkout', type: 'command', command: 'git checkout', retry: { max: 1, on: 'always', backoffMs: 0 } },
        { id: 'audit', type: 'skill', template: 'git-workflow', verify: ['pnpm test', 'pnpm lint'], outputs: [{ name: 'report', type: 'json' }, { name: 'summary' }] },
        ...runtimeP.nodes.slice(2),
      ],
    })
    expect(varied).toContain('\n1. checkout: run command: git checkout\n   Retry: up to 1 extra attempt after any failure, without waiting between attempts.\n')
    expect(varied).toContain('\n2. audit: skill (git-workflow) — follow the skill "git-workflow"\n   Verify: run "pnpm test", then "pnpm lint" after this step; every command must exit 0.\n   Outputs: report (json), summary (string)\n')
    // 执行设置行排在条件入边提示之后、条件出边提示之前
    const branched = entryCommand({
      ...branchP,
      nodes: branchP.nodes.map(n => n.id === 'test' ? { ...n, verify: ['npm test'] } : n.id === 'deploy' ? { ...n, timeoutMs: 600000 } : n),
    })
    const verify = branched.indexOf('   Verify: run "npm test" after this step')
    const timeout = branched.indexOf('   Timeout: 600000 ms.')
    expect(verify).toBeGreaterThan(branched.indexOf('2. test:'))
    expect(branched.indexOf('when this step succeeds, hand off to deploy')).toBeGreaterThan(verify)
    expect(timeout).toBeGreaterThan(branched.indexOf('run this step only if test succeeded; skip it if test failed'))
    expect(branched.indexOf('4. repair:')).toBeGreaterThan(timeout)
  })
  it('entryCommand appends pipeline verification before the human-gate reminder', () => {
    const s = entryCommand(runtimeP)
    const verification = s.indexOf('Pipeline verification:')
    expect(s).toContain('Pipeline verification: run every command after the last step; all of them must exit 0.\n- echo pipeline-ok\n\nAt every human gate, stop and wait for the user. Do not skip gates.')
    expect(verification).toBeGreaterThan(s.indexOf('4. build:'))
    expect(verification).toBeLessThan(s.indexOf('At every human gate'))
    // 没有 human gate 时验收段照样输出，并位于正文末尾
    const auto = entryCommand({ ...runtimeP, nodes: runtimeP.nodes.map(n => n.id === 'approve' ? { ...n, mode: 'auto' as const } : n) })
    expect(auto).not.toContain('At every human gate')
    expect(auto.endsWith('\n\nPipeline verification: run every command after the last step; all of them must exit 0.\n- echo pipeline-ok')).toBe(true)
  })
  it('entryCommand keeps whitespace-only verify commands as written', () => {
    const blank: Pipeline = { ...noDescP, nodes: [{ id: 'a', type: 'agent', verify: ['   '] }] }
    expect(entryCommand(blank)).toContain('\n1. a: agent (a) — delegate via the subagent named "a"\n   Verify: run "   " after this step; every command must exit 0.')
  })
})
