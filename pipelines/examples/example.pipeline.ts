import { definePipeline } from '@recastflow/core'

export default definePipeline({
  apiVersion: 'caesarflow/v1',
  name: 'feature-dev',
  description: '标准特性开发流程（spec-kit 式阶段门禁）',
  targets: ['claude-code', 'opencode'],
  inputs: [{ name: 'branch', description: '本次特性所在的分支', default: 'main' }],
  verify: ['pnpm lint'],
  nodes: [
    {
      id: 'specify',
      type: 'agent',
      template: 'spec-writer',
      tools: ['Read', 'Glob', 'Grep'],
      instructions: '基于 ${input.branch} 分支编写规格说明',
    },
    { id: 'plan', type: 'agent', template: 'planner' },
    { id: 'human-review', type: 'gate', mode: 'human' },
    {
      id: 'implement',
      type: 'agent',
      template: 'implementer',
      instructions: '按已批准的计划在 ${input.branch} 分支上实现',
      verify: ['pnpm test'],
    },
  ],
  edges: [
    ['specify', 'plan'],
    ['plan', 'human-review'],
    ['human-review', 'implement'],
  ],
})
