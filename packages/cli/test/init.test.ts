import { describe, expect, it } from 'vitest'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import { BUILTIN_PIPELINES } from '@tyrese_guo_peng/recastflow-adapters'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPipelineYaml, nextAvailablePath } from '../src/init.js'

describe('buildPipelineYaml', () => {
  // 四套内置模板逐一生成 YAML：产物必须能被 loadPipeline 原样吃回去
  // （roundtrip 是 init 的核心契约——写盘的文件必须立即能被 validate/deploy 消费）
  it('buildPipelineYaml output passes loadPipeline', () => {
    for (const name of Object.keys(BUILTIN_PIPELINES)) {
      const text = buildPipelineYaml(name, ['claude-code'])
      const result = loadPipeline(text)
      expect(result.ok, `${name}: ${result.ok ? '' : result.error}`).toBe(true)
      if (!result.ok) continue
      expect(result.pipeline.name).toBe(name)
      expect(result.pipeline.targets).toEqual(['claude-code'])
    }
  })

  it('targets override is respected', () => {
    const text = buildPipelineYaml('feature-dev', ['claude-code', 'opencode'])
    const result = loadPipeline(text)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pipeline.targets).toHaveLength(2)
    expect(result.pipeline.targets).toEqual(['claude-code', 'opencode'])
  })

  // 内置表 deep-freeze（templates.ts 运行期硬化）：生成是纯函数——同输入
  // 两次输出逐字节一致，且共享常量的 targets 不被覆盖污染
  it('frozen source is not mutated', () => {
    const first = buildPipelineYaml('feature-dev', ['claude-code'])
    const second = buildPipelineYaml('feature-dev', ['claude-code'])
    expect(second).toBe(first)
    expect(BUILTIN_PIPELINES['feature-dev'].targets).toEqual(['claude-code', 'opencode'])
  })
})

describe('nextAvailablePath', () => {
  // init 在用户项目根的 pipelines/ 下落盘；同名文件已存在时不覆盖——
  // 追加 -2、-3 序号后缀找空位
  it('nextAvailablePath skips existing', () => {
    const root = mkdtempSync(join(tmpdir(), 'recastflow-init-path-'))
    try {
      mkdirSync(join(root, 'pipelines'), { recursive: true })
      writeFileSync(join(root, 'pipelines/feature-dev.cf.yaml'), '')
      expect(nextAvailablePath(root, 'feature-dev.cf.yaml')).toBe(join(root, 'pipelines/feature-dev-2.cf.yaml'))
      writeFileSync(join(root, 'pipelines/feature-dev-2.cf.yaml'), '')
      expect(nextAvailablePath(root, 'feature-dev.cf.yaml')).toBe(join(root, 'pipelines/feature-dev-3.cf.yaml'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('nextAvailablePath returns base when free', () => {
    const root = mkdtempSync(join(tmpdir(), 'recastflow-init-path-'))
    try {
      mkdirSync(join(root, 'pipelines'), { recursive: true })
      expect(nextAvailablePath(root, 'feature-dev.cf.yaml')).toBe(join(root, 'pipelines/feature-dev.cf.yaml'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
