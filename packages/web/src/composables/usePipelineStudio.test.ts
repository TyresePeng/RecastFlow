import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { ApiError, type PipelineSaveResult, type SkillSummary, type Templates, type ValidateResult } from '../lib/api'
import { loadStoredDraft, storeDraft } from './pipelineDraftStore'
import { usePipelineStudio, type PipelineStudioOptions } from './usePipelineStudio'

const BASE = [
  'apiVersion: caesarflow/v1',
  'name: demo',
  'targets: [claude-code, opencode]',
  'nodes:',
  '  - id: specify',
  '    type: agent',
  '    template: spec-writer',
  '  - id: review',
  '    type: gate',
  '    mode: human',
  'edges:',
  '  - [specify, review]',
  '',
].join('\n')

const OBSERVED = BASE.replace('name: demo', 'name: observed')
const DRAFT = BASE.replace('template: spec-writer', 'template: planner')
const REMOTE = BASE.replace('mode: human', 'mode: auto')
const templates: Templates = { pipelines: [], agents: [], skills: [] }

function makeApi() {
  return {
    getPipeline: vi.fn(async (_name: string, _options?: { projectId?: string }) => ({
      yaml: BASE,
      name: 'demo',
      revision: 'r1',
      projectId: 'p1',
    })),
    putPipeline: vi.fn(async (
      _name: string,
      _yaml: string,
      _options?: { projectId?: string; baseRevision?: string },
    ): Promise<PipelineSaveResult> => ({ ok: true, revision: 'r2' })),
    createPipeline: vi.fn(async (input: { name: string; yaml?: string; template?: string; projectId?: string }) => ({
      file: `pipelines/${input.name}.cf.yaml`,
      name: input.name,
      revision: 'r3',
    })),
    validatePipeline: vi.fn(async (
      _name: string,
      _yaml?: string,
      _options?: { projectId?: string },
    ): Promise<ValidateResult> => ({ ok: true, warnings: [] })),
    getTemplates: vi.fn(async () => templates),
    listSkills: vi.fn(async (): Promise<SkillSummary[]> => []),
  }
}

const running: Array<ReturnType<typeof usePipelineStudio>> = []

function start(options: Partial<PipelineStudioOptions> = {}) {
  const api = makeApi()
  const studio = usePipelineStudio({
    name: 'demo',
    projectId: 'p1',
    api,
    validateDelay: 10,
    yamlDelay: 10,
    ...options,
  })
  running.push(studio)
  return { studio, api }
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(700)
  await flushPromises()
}

function document(text: string): Record<string, unknown> {
  return parse(text) as Record<string, unknown>
}

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
})

afterEach(() => {
  for (const studio of running.splice(0)) studio.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('usePipelineStudio YAML 与画布同步', () => {
  it('setInputs adds, updates and removes top-level inputs', async () => {
    const { studio } = start()
    await studio.load()

    studio.setInputs([{ name: 'branch', default: 'feature/dev' }])
    expect(studio.yamlText.value).toContain('inputs:')
    expect(document(studio.yamlText.value).inputs).toEqual([{ name: 'branch', default: 'feature/dev' }])

    studio.undo()
    expect(studio.yamlText.value).not.toContain('inputs:')
  })

  it('uses enabled library skills and keeps the built-in role templates', async () => {
    const { studio, api } = start()
    api.getTemplates.mockResolvedValueOnce({ ...templates, agents: [{ name: 'reviewer' }], skills: [{ name: 'git-workflow' }] })
    api.listSkills.mockResolvedValueOnce([
      { name: 'git-workflow', source: 'builtin', description: 'Default', enabled: false },
      { name: 'library-skill', source: 'local', description: 'Current library skill' },
    ])
    await studio.load()
    await flushPromises()
    expect(studio.templates.value).toEqual({ ...templates, agents: [{ name: 'reviewer' }], skills: [{ name: 'library-skill', description: 'Current library skill' }] })
  })

  it('keeps built-in skill suggestions when the library is unavailable', async () => {
    const { studio, api } = start()
    api.getTemplates.mockResolvedValueOnce({ ...templates, skills: [{ name: 'git-workflow' }] })
    api.listSkills.mockRejectedValueOnce(new ApiError(0, 'network error'))
    await studio.load()
    await flushPromises()
    expect(studio.templates.value?.skills).toEqual([{ name: 'git-workflow' }])
  })

  it('keeps pending YAML edits on immediate graph actions and protects invalid input', async () => {
    const { studio } = start()
    await studio.load()
    studio.onYamlChange(DRAFT)
    studio.addNode('gate')
    expect(studio.graph.value?.nodes[0]?.template).toBe('planner')
    expect(studio.graph.value?.nodes).toHaveLength(3)
    studio.onYamlChange('name: [broken')
    studio.addNode('agent')
    expect(studio.yamlText.value).toBe('name: [broken')
    expect(studio.graph.value?.nodes).toHaveLength(3)
  })

  it('removes its own recovery draft after undo returns to the saved baseline', async () => {
    const { studio } = start()
    await studio.load()
    studio.onYamlChange(DRAFT)
    expect(loadStoredDraft(localStorage, 'p1', 'demo')?.yaml).toBe(DRAFT)
    studio.undo()
    expect(studio.yamlText.value).toBe(BASE)
    expect(loadStoredDraft(localStorage, 'p1', 'demo')).toBeNull()
  })

  it('does not delete a newer recovery draft written by another tab on undo', async () => {
    const { studio } = start()
    await studio.load()
    studio.onYamlChange(DRAFT)
    storeDraft(localStorage, 'p1', 'demo', REMOTE, 'r1', false)
    studio.undo()
    expect(loadStoredDraft(localStorage, 'p1', 'demo')?.yaml).toBe(REMOTE)
  })

  it('keeps the same edge selected through YAML reordering and immediate edits', async () => {
    const { studio } = start()
    await studio.load()
    studio.addNode('gate', undefined, undefined, { from: 'review', when: 'always' })
    studio.selectEdge('e-0')
    studio.onYamlChange(BASE.replace('edges:', '  - id: gate\n    type: gate\n    mode: human\nedges:\n  - [review, gate]'))
    studio.updateEdge(0, { label: 'keep-this-edge' })
    expect(studio.selectedEdge.value).toMatchObject({ from: 'specify', to: 'review', label: 'keep-this-edge' })
    expect(studio.graph.value?.edges[0]).toMatchObject({ from: 'review', to: 'gate' })
  })

  it('合法 YAML 防抖后更新图，非法输入保留最后可用图并可恢复', async () => {
    const { studio } = start()
    await studio.load()
    expect(studio.graph.value?.nodes[0]?.template).toBe('spec-writer')

    const valid = BASE.replace('template: spec-writer', 'template: planner')
    studio.onYamlChange(valid)
    expect(studio.graph.value?.nodes[0]?.template).toBe('spec-writer')
    expect(studio.yamlPending.value).toBe(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(studio.graph.value?.nodes[0]?.template).toBe('planner')
    expect(studio.localError.value).toBeNull()

    studio.onYamlChange('name: [broken')
    await vi.advanceTimersByTimeAsync(10)
    expect(studio.yamlText.value).toBe('name: [broken')
    expect(studio.localError.value).toContain('YAML parse error')
    expect(studio.graph.value?.nodes[0]?.template).toBe('planner')
    expect(studio.saveEnabled.value).toBe(false)

    studio.onYamlChange(valid)
    await vi.advanceTimersByTimeAsync(10)
    expect(studio.localError.value).toBeNull()
    expect(studio.yamlText.value).toBe(valid)
    expect(studio.graph.value?.nodes[0]?.template).toBe('planner')
  })

  it('画布操作生成可解析 YAML，撤销和重做恢复图与文本', async () => {
    const { studio } = start()
    await studio.load()
    studio.addNode('command')
    expect(studio.graph.value?.nodes).toHaveLength(3)
    expect(document(studio.yamlText.value).nodes).toHaveLength(3)
    expect(studio.canUndo.value).toBe(true)

    studio.undo()
    expect(studio.graph.value?.nodes).toHaveLength(2)
    expect(studio.yamlText.value).toBe(BASE)
    expect(studio.canRedo.value).toBe(true)
    studio.redo()
    expect(studio.graph.value?.nodes).toHaveLength(3)
    expect(document(studio.yamlText.value).nodes).toHaveLength(3)
  })

  it('连续 YAML 输入合并为一个历史步骤', async () => {
    const { studio } = start()
    await studio.load()
    const first = BASE.replace('spec-writer', 'plan')
    const second = first.replace('plan', 'planner')
    studio.onYamlChange(first)
    studio.onYamlChange(second)
    await settle()
    expect(studio.graph.value?.nodes[0]?.template).toBe('planner')

    studio.undo()
    expect(studio.yamlText.value).toBe(BASE)
    expect(studio.graph.value?.nodes[0]?.template).toBe('spec-writer')
    studio.redo()
    expect(studio.yamlText.value).toBe(second)
    expect(studio.graph.value?.nodes[0]?.template).toBe('planner')
  })

  it('条件边 when 和 label 经 graph.ts 完整写入并参与历史', async () => {
    const { studio } = start()
    await studio.load()
    studio.selectEdge('e-0')
    studio.updateEdge(0, { when: 'on-failure', label: 'retry' })
    expect(document(studio.yamlText.value).edges).toEqual([
      { from: 'specify', to: 'review', when: 'on-failure', label: 'retry' },
    ])
    expect(studio.selectedEdge.value).toMatchObject({ when: 'on-failure', label: 'retry' })

    studio.undo()
    expect(document(studio.yamlText.value).edges).toEqual([['specify', 'review']])
    studio.redo()
    expect(studio.graph.value?.edges[0]).toMatchObject({ when: 'on-failure', label: 'retry' })
  })
})

describe('usePipelineStudio 草稿与保存', () => {
  it('按 projectId 隔离恢复草稿，并沿用草稿自己的 baseRevision 保存', async () => {
    storeDraft(localStorage, 'p2', 'demo', REMOTE, 'other-revision', false)
    storeDraft(localStorage, 'p1', 'demo', DRAFT, 'r0', false)
    const { studio, api } = start()
    await studio.load()
    expect(studio.yamlText.value).toBe(BASE)
    expect(studio.restorableDraft.value?.yaml).toBe(DRAFT)
    expect(studio.restorableDraft.value?.projectId).toBe('p1')

    studio.restoreDraft()
    expect(studio.yamlText.value).toBe(DRAFT)
    expect(studio.baseRevision.value).toBe('r0')
    expect(studio.dirty.value).toBe(true)
    await settle()
    await studio.save()
    expect(api.putPipeline).toHaveBeenCalledWith('demo', DRAFT, { projectId: 'p1', baseRevision: 'r0' })
    expect(loadStoredDraft(localStorage, 'p1', 'demo')).toBeNull()
    expect(loadStoredDraft(localStorage, 'p2', 'demo')?.yaml).toBe(REMOTE)
  })

  it('409 保留本地与服务端版本；加载最新后仍可恢复冲突前草稿', async () => {
    const { studio, api } = start()
    await studio.load()
    studio.updateNode('specify', { template: 'planner' })
    const localYaml = studio.yamlText.value
    await settle()
    api.putPipeline.mockRejectedValueOnce(new ApiError(409, 'revision conflict', {
      error: 'revision conflict',
      yaml: REMOTE,
      revision: 'r2',
    }))
    expect(await studio.save()).toBeNull()
    expect(api.putPipeline).toHaveBeenCalledWith('demo', localYaml, { projectId: 'p1', baseRevision: 'r1' })
    expect(studio.conflict.value).toEqual({ localYaml, remoteYaml: REMOTE, remoteRevision: 'r2' })
    expect(studio.yamlText.value).toBe(localYaml)

    studio.loadLatest()
    expect(studio.yamlText.value).toBe(REMOTE)
    expect(studio.baseRevision.value).toBe('r2')
    expect(studio.dirty.value).toBe(false)
    expect(studio.restorableDraft.value?.yaml).toBe(localYaml)

    studio.restoreDraft()
    expect(studio.yamlText.value).toBe(localYaml)
    expect(studio.baseRevision.value).toBe('r1')
    expect(studio.dirty.value).toBe(true)
  })

  it('冲突时另存副本走 create，不会绕过 revision 静默 PUT 覆盖', async () => {
    const { studio, api } = start()
    await studio.load()
    studio.updateNode('specify', { template: 'planner' })
    await settle()
    api.putPipeline.mockRejectedValueOnce(new ApiError(409, 'revision conflict', {
      latest: { yaml: REMOTE, revision: 'r2' },
    }))
    await studio.save()
    const outcome = await studio.saveAsCopy('demo-copy')

    expect(outcome).toEqual({ kind: 'copy', name: 'demo-copy' })
    expect(api.putPipeline).toHaveBeenCalledTimes(1)
    expect(api.createPipeline).toHaveBeenCalledTimes(1)
    const input = api.createPipeline.mock.calls[0]?.[0]
    expect(input?.name).toBe('demo-copy')
    expect(input?.projectId).toBe('p1')
    expect(document(input?.yaml ?? '').name).toBe('demo-copy')
    expect(document(input?.yaml ?? '').nodes).toContainEqual({ id: 'specify', type: 'agent', template: 'planner' })
  })

  it('观察草稿默认分栏、保留清洗告警，并可改名称 targets 节点边后创建', async () => {
    const { studio, api } = start({
      name: 'observed',
      observation: true,
      captureWarnings: ['node "A" sanitized to "a"'],
      initialDraft: {
        yaml: OBSERVED,
        observation: true,
        warnings: ['node "A" sanitized to "a"'],
      },
    })
    await studio.load()
    expect(api.getPipeline).not.toHaveBeenCalled()
    expect(studio.mode.value).toBe('split')
    expect(studio.observation).toBe(true)
    expect(studio.captureWarnings.value).toEqual(['node "A" sanitized to "a"'])
    expect(studio.isNewDraft.value).toBe(true)
    expect(studio.dirty.value).toBe(true)

    studio.updateName('renamed')
    studio.toggleTarget('opencode')
    studio.updateNode('specify', { model: 'sonnet' })
    studio.updateEdge(0, { when: 'on-success', label: 'done' })
    await settle()
    const outcome = await studio.save()

    expect(outcome).toEqual({ kind: 'created', name: 'renamed' })
    const input = api.createPipeline.mock.calls[0]?.[0]
    const saved = document(input?.yaml ?? '')
    expect(input?.name).toBe('renamed')
    expect(saved.name).toBe('renamed')
    expect(saved.targets).toEqual(['claude-code'])
    expect(saved.nodes).toContainEqual({ id: 'specify', type: 'agent', template: 'spec-writer', model: 'sonnet' })
    expect(saved.edges).toEqual([{ from: 'specify', to: 'review', when: 'on-success', label: 'done' }])
  })

  it('新建观察草稿刷新后提供恢复，不被初始 YAML 覆盖', async () => {
    const initial = {
      yaml: OBSERVED,
      observation: true,
      warnings: [],
    }
    const first = start({ name: 'observed', initialDraft: initial })
    await first.studio.load()
    first.studio.updateName('locally-renamed')
    const stored = loadStoredDraft(localStorage, 'p1', 'observed')
    expect(document(stored?.yaml ?? '').name).toBe('locally-renamed')
    first.studio.dispose()

    const second = start({ name: 'observed', initialDraft: initial })
    await second.studio.load()
    expect(document(second.studio.yamlText.value).name).toBe('observed')
    expect(document(second.studio.restorableDraft.value?.yaml ?? '').name).toBe('locally-renamed')
    second.studio.restoreDraft()
    expect(second.studio.graph.value?.name).toBe('locally-renamed')
    expect(second.studio.isNewDraft.value).toBe(true)
    expect(second.studio.dirty.value).toBe(true)
  })

  it('保存回包不会删除请求在途时产生的新编辑，并更新草稿 revision', async () => {
    const { studio, api } = start()
    await studio.load()
    studio.updateNode('specify', { template: 'planner' })
    await settle()
    let resolvePut!: (result: PipelineSaveResult) => void
    api.putPipeline.mockImplementationOnce(() => new Promise(resolve => { resolvePut = resolve }))
    const pending = studio.save()
    await flushPromises()
    studio.updateNode('review', { mode: 'auto' })
    resolvePut({ ok: true, revision: 'r2' })
    expect(await pending).toEqual({ kind: 'saved', name: 'demo' })

    const stored = loadStoredDraft(localStorage, 'p1', 'demo')
    expect(stored?.baseRevision).toBe('r2')
    expect(stored?.isNew).toBe(false)
    expect(document(stored?.yaml ?? '').nodes).toContainEqual({ id: 'specify', type: 'agent', template: 'planner' })
    expect(document(stored?.yaml ?? '').nodes).toContainEqual({ id: 'review', type: 'gate', mode: 'auto' })
    expect(studio.dirty.value).toBe(true)
  })

  it('新建请求在途改名时，最新草稿转移到实际创建的文件身份', async () => {
    const { studio, api } = start({
      name: 'observed',
      initialDraft: { yaml: OBSERVED, observation: true },
    })
    await studio.load()
    studio.updateName('first-created')
    await settle()
    let resolveCreate!: (result: { file: string; name: string; revision: string }) => void
    api.createPipeline.mockImplementationOnce(() => new Promise<{ file: string; name: string; revision: string }>(resolve => {
      resolveCreate = resolve
    }))
    const pending = studio.save()
    await flushPromises()
    studio.updateName('edited-after-create')
    resolveCreate({ file: 'pipelines/first-created.cf.yaml', name: 'first-created', revision: 'r3' })
    expect(await pending).toEqual({ kind: 'created', name: 'first-created' })

    expect(loadStoredDraft(localStorage, 'p1', 'observed')).toBeNull()
    const stored = loadStoredDraft(localStorage, 'p1', 'first-created')
    expect(stored?.baseRevision).toBe('r3')
    expect(stored?.isNew).toBe(false)
    expect(document(stored?.yaml ?? '').name).toBe('edited-after-create')
  })
})
