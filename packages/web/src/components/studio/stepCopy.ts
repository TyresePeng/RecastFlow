export const stepCopy = {
  agent: ['委托角色', '让一个角色负责这一步，例如让审查员检查改动。'],
  skill: ['复用技能', '让 CLI 使用一套已有方法，例如按测试驱动开发技能完成任务。'],
  command: ['执行命令', '在流程指令里告诉 CLI 要运行什么，例如 pnpm test。'],
  gate: ['确认点', '在流程指令中要求等待人工确认，或直接放行。'],
  foreach: ['逐项执行', '对列表中的每一项执行一个步骤组。'],
  loop: ['循环执行', '重复执行一个步骤组，直到验收通过或达到上限。'],
} as const

export const stepAction = {
  agent: '让角色处理任务', skill: '使用已有技能', command: '运行一条命令', gate: '等待我确认',
} as const

const templateNames: Record<string, string> = {
  'spec-writer': '梳理需求', planner: '拟定计划', reviewer: '审查改动',
}

const roleTemplateNames: Record<string, string> = {
  ...templateNames,
  'task-splitter': '拆分任务',
  implementer: '实施任务',
  verifier: '核对验收标准',
  'bug-reproducer': '复现问题',
  fixer: '修复问题',
  analyzer: '分析现有代码',
  refactorer: '重构代码',
  pm: '定义产品需求',
  architect: '设计技术方案',
  qa: '设计并执行验收测试',
}

export function roleTemplateLabel(name: string): string {
  return Object.hasOwn(roleTemplateNames, name) ? roleTemplateNames[name]! : name
}

export function stepTitle(node: { id: string; type: keyof typeof stepCopy; template?: string }): string {
  if (node.type === 'command' && node.id === 'run-tests') return '运行测试'
  if (node.type === 'agent' && node.template && Object.hasOwn(templateNames, node.template)) return templateNames[node.template]!
  return node.id === node.type ? stepCopy[node.type][0] : node.id
}

export const transitionCopy = { always: '无条件进入', 'on-success': '成功后进入', 'on-failure': '失败后进入' } as const
export const transitionOptions = (['always', 'on-success', 'on-failure'] as const).map(value => ({ value, label: transitionCopy[value] }))
