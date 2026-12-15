import { describe, expect, it } from 'vitest'
import * as core from '../src/index.js'
import * as browser from '../src/browser.js'
import type { CliAdapter, CompiledFile } from '../src/adapter.js'
import type { Pipeline } from '../src/schema.js'

// CliAdapter 接口契约：用 fake 实现验证"任何适配器（Plan 2 的两家实例）
// 都能以该最小形态满足接口"，接口演进时此处先行暴露破坏性变更
describe('adapter contract', () => {
  it('a fake adapter satisfies the interface', async () => {
    const fake: CliAdapter = {
      target: 'claude-code',
      async detect() {
        return { target: 'claude-code', installed: false, details: '' }
      },
      compile(pipeline: Pipeline, _projectRoot: string): CompiledFile[] {
        return pipeline.nodes.map(n => ({ path: `x/${n.id}.md`, content: '' }))
      },
    }
    expect((await fake.detect('.')).installed).toBe(false)
  })
})

// 公共 barrel 完整性：核心 API 必须从 index.ts 导出，
// 防止重构时误删/漏导公共面
describe('barrel exports', () => {
  it('exposes the public API surface', () => {
    for (const name of [
      'TARGETS', 'NODE_TYPES', 'CONTROL_NODE_TYPES', 'ID_PATTERN', 'NODE_FIELD_TYPES', 'pipelineSchema',
      'validateGraph', 'findCycle', 'loadPipeline',
      'sessionEventSchema', 'applyEvent', 'emptyRun', 'parseSessionFile',
      'CLI_IDS', 'findInputPlaceholders', 'hasMalformedInputPlaceholder',
      'compilePipelineIR', 'canonicalJson',
    ]) {
      expect(core, `missing export: ${name}`).toHaveProperty(name)
    }
  })

  // 浏览器入口与主 barrel 的导出面必须保持一致
  it('exposes the placeholder helpers from the browser barrel too', () => {
    for (const name of [
      'pipelineSchema', 'validateGraph', 'findInputPlaceholders', 'hasMalformedInputPlaceholder',
    ]) {
      expect(browser, `missing export: ${name}`).toHaveProperty(name)
    }
    expect(browser).not.toHaveProperty('compilePipelineIR')
  })
})
