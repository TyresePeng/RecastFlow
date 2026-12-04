import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/index.js'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { Pipeline, Target } from '@tyrese_guo_peng/recastflow-core'

const yaml = readFileSync(new URL('../../../pipelines/example.cf.yaml', import.meta.url), 'utf8')
const loaded = loadPipeline(yaml)
if (!loaded.ok) throw new Error('example pipeline must be valid')
const examplePipeline = loaded.pipeline as Pipeline

/** target → 项目内 marker 目录（detect 契约测试用）。 */
const MARKER: Record<Target, string> = { 'claude-code': '.claude', opencode: '.opencode' }

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-contract-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

for (const adapter of Object.values(ADAPTERS)) {
  describe(`contract: ${adapter.target}`, () => {
    it('detect on empty project reports correct target and non-empty details', async () => {
      // 机器相关性说明：installed 的取值取决于本机 PATH 上是否恰好装有
      // claude/opencode 二进制（开发机通常已装）——空项目的 installed 因机器
      // 而异，不能作为跨机器契约断言。机器无关的契约只承诺：target 正确、
      // details 非空（detect 永不抛错，四种探测结果都有人类可读文案）。
      const r = await adapter.detect(root)
      expect(r.target).toBe(adapter.target)
      expect(r.details.length).toBeGreaterThan(0)
    })
    it('detect in project with marker dir → installed with config-dir details', async () => {
      mkdirSync(join(root, MARKER[adapter.target]))
      const r = await adapter.detect(root)
      // marker 目录存在 ⇒ installed 必为 true，且 details 必须提及 config dir
      //（无论 PATH 上有没有二进制：'config dir found in project' / 'config dir + binary found'）。
      expect(r.installed).toBe(true)
      expect(r.details).toContain('config dir')
    })
    it('compile → entry command present, no traversal', () => {
      const files = adapter.compile(examplePipeline, root)
      expect(files.some(f => f.path.includes(`pipeline-${examplePipeline.name}`))).toBe(true)
      for (const f of files) {
        expect(f.path.startsWith('/')).toBe(false)
        expect(f.path.includes('..')).toBe(false)
      }
    })
    it('compile is deterministic (pure)', () => {
      expect(adapter.compile(examplePipeline, root)).toEqual(adapter.compile(examplePipeline, root))
    })
  })
}
