/**
 * Playwright globalSetup（Plan 4 Task 6）：自管真实 server 生命周期——
 * 计划锁定决策「不用 playwright webServer 选项」。
 *
 * 流程：
 * 1. 断言 web 构建产物存在（缺失时报错并指向 `pnpm build`——e2e 依赖
 *    dist 托管，fastifyStatic 只在目录存在时注册）。
 * 2. mkdtemp 临时项目夹具：pipelines/demo.cf.yaml（3 节点链，能过
 *    loadPipeline）+ .caesarflow/sessions 目录。demo 是后续画布编辑、
 *    deploy 落盘、sessions 状态色各步骤的共享输入。另注册第二项目根
 *    project-b（嵌套子目录 + 单节点 beta pipeline）供项目切换冒烟。
 * 3. buildServer({ projectRoot, projects, webDist }) 起**真实** server——
 *    与生产 `recastflow ui` 完全同一条链路（含 chokidar 会话聚合），listen
 *    127.0.0.1 随机端口（不与常用端口冲突）。
 * 4. base URL 与项目根经 process.env 传给 worker 进程（worker 在
 *    globalSetup 完成后才 spawn，环境变量自然继承）。
 *
 * 返回的函数由 playwright 作为 globalTeardown 调用：关闭 server（含
 * chokidar watcher 与 SSE 连接的优雅排空）并删除临时项目。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildServer } from '@recastflow/server/server'
import { compilePipelineManifest, formatPipelineManifest, loadPipeline } from '@recastflow/core'

/** web 构建产物目录（相对本文件定位，与 vite.config 的 webDist 判据一致）。 */
const webDist = fileURLToPath(new URL('../dist', import.meta.url))

/**
 * 冒烟夹具 pipeline：command 'start' → gate 'review' → command 'finish'，
 * 两类特有必填字段（mode/command）齐全，图全连通无孤儿——直接过 loadPipeline。
 */
const DEMO_YAML = [
  'apiVersion: caesarflow/v1',
  'name: demo',
  'targets: [claude-code]',
  'inputs: [{name: subject, type: string, required: true}]',
  'nodes:',
  '  - id: start',
  '    type: command',
  '    command: echo start',
  '  - id: review',
  '    type: gate',
  '    mode: human',
  '  - id: finish',
  '    type: command',
  '    command: echo finish',
  'edges:',
  '  - [start, review]',
  '  - [review, finish]',
  '',
].join('\n')

function seedPipeline(root: string, yaml: string) {
  const loaded = loadPipeline(yaml)
  if (!loaded.ok) throw new Error(loaded.error)
  const manifest = compilePipelineManifest(loaded.pipeline)
  const generated = join(root, 'pipelines', 'generated')
  mkdirSync(generated, { recursive: true })
  writeFileSync(join(generated, `${manifest.pipeline.name}.manifest.json`), formatPipelineManifest(manifest))
}

/** 第二项目夹具：单节点 command pipeline——多根注册 + 切换冒烟的最小输入。 */
const BETA_YAML = [
  'apiVersion: caesarflow/v1',
  'name: beta',
  'targets: [claude-code]',
  'nodes:',
  '  - id: solo',
  '    type: command',
  '    command: echo beta',
  '',
].join('\n')

export default async function globalSetup(): Promise<() => Promise<void>> {
  if (!existsSync(join(webDist, 'index.html'))) {
    throw new Error(
      `web dist not found at ${webDist}\n` +
      'e2e serves the built SPA — run `pnpm build` (vite build) first.',
    )
  }

  const projectRoot = mkdtempSync(join(tmpdir(), 'recastflow-e2e-'))
  mkdirSync(join(projectRoot, 'pipelines'), { recursive: true })
  mkdirSync(join(projectRoot, '.caesarflow', 'sessions'), { recursive: true })
  writeFileSync(join(projectRoot, 'pipelines', 'demo.cf.yaml'), DEMO_YAML)
  seedPipeline(projectRoot, DEMO_YAML)

  // 第二项目根（Plan 5 Task 5）：嵌套在主根下随主根 teardown 一起清理，经
  // buildServer 的 projects 选项注册为可切换多根（id = 目录名 project-b）。
  // 仅进注册表——不在主根的 pipelines/ 扫描与会话监听范围内。
  const projectB = join(projectRoot, 'project-b')
  mkdirSync(join(projectB, 'pipelines'), { recursive: true })
  writeFileSync(join(projectB, 'pipelines', 'beta.cf.yaml'), BETA_YAML)
  seedPipeline(projectB, BETA_YAML)

  const app = buildServer({ projectRoot, webDist, projects: [projectB] })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') {
    throw new Error(`unexpected server address: ${String(address)}`)
  }
  const base = `http://127.0.0.1:${(address as AddressInfo).port}`
  process.env.CAESARFLOW_E2E_BASE = base
  process.env.CAESARFLOW_E2E_PROJECT = projectRoot
  // eslint 不感知 playwright 的 process.env 注入，此处显式打印便于本地调试
  console.log(`[e2e] server ready at ${base}, project ${projectRoot}`)

  return async () => {
    await app.close()
    rmSync(projectRoot, { recursive: true, force: true })
  }
}
