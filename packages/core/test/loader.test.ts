import { describe, expect, it } from 'vitest'
import { loadPipeline } from '../src/loader.js'

const yamlText = `
apiVersion: caesarflow/v1
name: feature-dev
description: standard feature flow
targets: [claude-code, opencode]
nodes:
  - id: spec-writer
    type: agent
    template: spec-writer
  - id: human-review
    type: gate
    mode: human
edges:
  - [spec-writer, human-review]
`

// loadPipeline 三阶段（YAML 语法 → schema → 图校验）的集成行为：
// 各阶段失败即短路，warnings 不阻断、随 ok:true 透传
describe('loadPipeline', () => {
  it('loads valid yaml', () => {
    const r = loadPipeline(yamlText)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.pipeline.name).toBe('feature-dev')
  })

  it('fails on invalid yaml syntax with readable message', () => {
    const r = loadPipeline('apiVersion: [unclosed')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('YAML')
  })

  it('fails schema violations listing field paths', () => {
    // name 大写开头违反 ID_PATTERN、nodes 为空违反 min(1)——
    // 错误文本需含字段路径（name/nodes），供用户定位问题字段
    const r = loadPipeline('apiVersion: caesarflow/v1\nname: X1\nnodes: []')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('name')
      expect(r.error).toContain('nodes')
    }
  })

  // 阶段顺序回归防护：图校验在 schema 通过后才执行，
  // 环错误必须走到阶段 3 才暴露（而非被 schema 层拦截或吞掉）
  it('surfaces graph issues (cycle) after schema pass', () => {
    const cyclic = yamlText.replace(
      'edges:\n  - [spec-writer, human-review]',
      'edges:\n  - [spec-writer, human-review]\n  - [human-review, spec-writer]',
    )
    const r = loadPipeline(cyclic)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('cycle')
  })

  // 占位符错误同样在图校验阶段暴露：以 `- [CODE] 消息` 的形式交给调用方
  it('surfaces placeholder errors with the code prefix', () => {
    const withPlaceholder = yamlText.replace(
      '    template: spec-writer',
      '    template: spec-writer\n    instructions: "review ${input.missing}"',
    )
    const r = loadPipeline(withPlaceholder)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('- [UNKNOWN_INPUT]')
  })

  // warning 不阻断：ok:true 且 warnings 非空——ORPHAN_NODE 目前是
  // 唯一的 warning 级 code，loader 必须把它与 error 分流
  it('returns ok with warnings populated for orphan-only graphs', () => {
    const orphanYaml = [
      'apiVersion: caesarflow/v1',
      'name: warn-case',
      'targets: [claude-code]',
      'nodes:',
      '  - id: main',
      '    type: agent',
      '    template: t',
      '  - id: spec',
      '    type: agent',
      '    template: t',
      '  - id: extra',
      '    type: agent',
      '    template: t',
      'edges:',
      '  - [main, spec]',
    ].join('\n')
    const r = loadPipeline(orphanYaml)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.warnings.length).toBe(1)
      expect(r.warnings[0]?.code).toBe('ORPHAN_NODE')
      expect(r.warnings[0]?.node).toBe('extra')
    }
  })
})
