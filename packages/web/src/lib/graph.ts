/**
 * @file DSL ⇄ 图数据的纯转换层：画布屏（Task 4）的图状态与 loadPipeline 的
 * Pipeline 对象之间的桥。本模块不 import Vue、不触碰网络/文件系统——
 * vitest 单测覆盖，组件层保持薄。
 *
 * 约定：
 * - PipelineNode 的可选字段（包括运行时字段）在
 *   graphToPipeline 中按"有值才产出键"构造——schema .strict() 拒绝未知键，
 *   undefined 值的字段绝不能出现在产物对象里。
 * - apiVersion 是 schema 的字面量常量（core 未导出常量），graphToPipeline
 *   恒定补 'caesarflow/v1'——graphToYaml 的产物必须能被 loadPipeline 完整
 *   接受（roundtrip 是本模块的核心质量约束）。
 * - 图坐标不入 DSL（schema 无位置字段）：yamlToGraph 的位置来自调用方传入
 *   的持久化坐标（localStorage），缺省按网格布局（每行 4 个，间距
 *   220×140，从 (80, 80) 起）。
 */
import type {
  EdgeCondition,
  NodeOutput,
  NodeRetry,
  NodeType,
  Pipeline,
  PipelineEdge,
  PipelineEnv,
  PipelineInput,
  PipelineGroup,
  PipelineNode,
  Target,
} from '@recastflow/core'
import { stringify as yamlStringify } from 'yaml'

/** DSL 的 apiVersion 字面量（schema z.literal 的运行期对应物）。 */
export const API_VERSION = 'caesarflow/v1'

/** 图层节点：PipelineNode 全量字段 + 画布坐标（坐标不回写 DSL）。 */
export type GraphNode = {
  id: string
  type: NodeType
  template?: string
  model?: string
  tools?: string[]
  mode?: 'human' | 'auto'
  command?: string
  instructions?: string
  verify?: string[]
  outputs?: NodeOutput[]
  retry?: NodeRetry
  timeoutMs?: number
  continueOnError?: boolean
  provider?: string
  over?: string
  as?: string
  maxParallel?: number
  body?: string
  max?: number
  until?: { node: string; verify: 'pass' }
  position: { x: number; y: number }
}

/**
 * 图层边：统一使用具名对象供 Vue Flow 消费；旧 DSL 二元组展开后没有
 * when/label 键，语义等价于 always。写回时无 when/label 的边仍产出旧
 * 二元组，含任一元数据的边产出新对象，从而保留原 DSL 形状与全部字段。
 */
export type GraphEdge = { from: string; to: string; when?: EdgeCondition; label?: string }

/** 图层 pipeline：DSL 顶层字段去掉 apiVersion（转换层恒定补常量）+ 图节点。 */
export type GraphData = {
  name: string
  description?: string
  targets: Target[]
  inputs?: PipelineInput[]
  env?: PipelineEnv[]
  verify?: string[]
  maxParallel?: number
  groups?: PipelineGroup[]
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** 网格布局参数：每行 4 个，横向间距 220、纵向间距 140，原点 (80, 80)。 */
const GRID_COLS = 4
const GRID_GAP_X = 220
const GRID_GAP_Y = 140
const GRID_ORIGIN_X = 80
const GRID_ORIGIN_Y = 80

function copyPipelineEdge(edge: PipelineEdge): PipelineEdge {
  return Array.isArray(edge) ? [edge[0], edge[1]] : { ...edge }
}

/**
 * Pipeline → GraphData：节点保留全量 DSL 字段并附加画布坐标——优先取
 * positions[node.id]（localStorage 持久化），缺省按声明顺序网格布局。
 */
export function yamlToGraph(pipeline: Pipeline, positions?: Record<string, { x: number; y: number }>): GraphData {
  return {
    name: pipeline.name,
    ...(pipeline.description === undefined ? {} : { description: pipeline.description }),
    targets: [...pipeline.targets],
    ...(pipeline.inputs === undefined ? {} : { inputs: pipeline.inputs.map(input => ({ ...input })) }),
    ...(pipeline.env === undefined ? {} : { env: pipeline.env.map(item => ({ ...item })) }),
    ...(pipeline.verify === undefined ? {} : { verify: [...pipeline.verify] }),
    ...(pipeline.maxParallel === undefined ? {} : { maxParallel: pipeline.maxParallel }),
    ...(pipeline.groups === undefined ? {} : {
      groups: pipeline.groups.map(group => ({
        ...group,
        nodes: group.nodes.map(node => ({
          ...node,
          ...(node.tools === undefined ? {} : { tools: [...node.tools] }),
          ...(node.verify === undefined ? {} : { verify: [...node.verify] }),
          ...(node.outputs === undefined ? {} : { outputs: node.outputs.map(output => ({ ...output })) }),
          ...(node.retry === undefined ? {} : { retry: { ...node.retry } }),
          ...(node.until === undefined ? {} : { until: { ...node.until } }),
        })),
        ...(group.edges === undefined ? {} : { edges: group.edges.map(copyPipelineEdge) }),
      })),
    }),
    nodes: pipeline.nodes.map((node, i) => {
      const saved = positions?.[node.id]
      return {
        ...node,
        ...(node.tools === undefined ? {} : { tools: [...node.tools] }),
        ...(node.verify === undefined ? {} : { verify: [...node.verify] }),
        ...(node.outputs === undefined ? {} : { outputs: node.outputs.map(output => ({ ...output })) }),
        ...(node.retry === undefined ? {} : { retry: { ...node.retry } }),
        ...(node.until === undefined ? {} : { until: { ...node.until } }),
        position: saved !== undefined
          ? { x: saved.x, y: saved.y }
          : {
              x: GRID_ORIGIN_X + (i % GRID_COLS) * GRID_GAP_X,
              y: GRID_ORIGIN_Y + Math.floor(i / GRID_COLS) * GRID_GAP_Y,
            },
      }
    }),
    edges: pipeline.edges.map((edge): GraphEdge => {
      if (Array.isArray(edge)) return { from: edge[0], to: edge[1] }
      return {
        from: edge.from,
        to: edge.to,
        ...(edge.when === undefined ? {} : { when: edge.when }),
        ...(edge.label === undefined ? {} : { label: edge.label }),
      }
    }),
  }
}

/**
 * GraphData → Pipeline（构造 DSL 对象，不做校验——校验交给
 * loadPipeline/validate 的链路）。可选字段有值才产出键；tools 拷贝副本，
 * 避免图层与 DSL 对象共享可变数组。
 */
export function graphToPipeline(data: GraphData): Pipeline {
  return {
    apiVersion: API_VERSION,
    name: data.name,
    ...(data.description === undefined ? {} : { description: data.description }),
    targets: [...data.targets],
    ...(data.inputs === undefined ? {} : { inputs: data.inputs.map(input => ({ ...input })) }),
    ...(data.env === undefined ? {} : { env: data.env.map(item => ({ ...item })) }),
    ...(data.verify === undefined ? {} : { verify: [...data.verify] }),
    ...(data.maxParallel === undefined ? {} : { maxParallel: data.maxParallel }),
    ...(data.groups === undefined ? {} : {
      groups: data.groups.map(group => ({
        ...group,
        nodes: group.nodes.map(node => ({
          ...node,
          ...(node.tools === undefined ? {} : { tools: [...node.tools] }),
          ...(node.verify === undefined ? {} : { verify: [...node.verify] }),
          ...(node.outputs === undefined ? {} : { outputs: node.outputs.map(output => ({ ...output })) }),
          ...(node.retry === undefined ? {} : { retry: { ...node.retry } }),
          ...(node.until === undefined ? {} : { until: { ...node.until } }),
        })),
        ...(group.edges === undefined ? {} : { edges: group.edges.map(copyPipelineEdge) }),
      })),
    }),
    nodes: data.nodes.map((node): PipelineNode => {
      const out: PipelineNode = { id: node.id, type: node.type }
      if (node.template !== undefined) out.template = node.template
      if (node.model !== undefined) out.model = node.model
      if (node.tools !== undefined) out.tools = [...node.tools]
      if (node.mode !== undefined) out.mode = node.mode
      if (node.command !== undefined) out.command = node.command
      if (node.instructions !== undefined) out.instructions = node.instructions
      if (node.verify !== undefined) out.verify = [...node.verify]
      if (node.outputs !== undefined) out.outputs = node.outputs.map(output => ({ ...output }))
      if (node.retry !== undefined) out.retry = { ...node.retry }
      if (node.timeoutMs !== undefined) out.timeoutMs = node.timeoutMs
      if (node.continueOnError !== undefined) out.continueOnError = node.continueOnError
      if (node.provider !== undefined) out.provider = node.provider
      if (node.over !== undefined) out.over = node.over
      if (node.as !== undefined) out.as = node.as
      if (node.maxParallel !== undefined) out.maxParallel = node.maxParallel
      if (node.body !== undefined) out.body = node.body
      if (node.max !== undefined) out.max = node.max
      if (node.until !== undefined) out.until = { ...node.until }
      return out
    }),
    edges: data.edges.map((edge): PipelineEdge => {
      if (edge.when === undefined && edge.label === undefined) return [edge.from, edge.to]
      return {
        from: edge.from,
        to: edge.to,
        ...(edge.when === undefined ? {} : { when: edge.when }),
        ...(edge.label === undefined ? {} : { label: edge.label }),
      }
    }),
  }
}

/** GraphData → YAML 文本：graphToPipeline → yaml.stringify，产物可被 loadPipeline 消费。 */
export function graphToYaml(data: GraphData): string {
  return yamlStringify(graphToPipeline(data))
}

/**
 * 新节点 id 生成：base 直接可用则原样返回；冲突则追加 -2、-3……返回第一个
 * 不在 existing 中的候选（跳号不回填——agent-3 存在时仍优先 agent-2）。
 */
export function slugifyNewId(existing: string[], base: string): string {
  if (!existing.includes(base)) return base
  let n = 2
  while (existing.includes(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/**
 * 节点改名（画布属性表单的 id 编辑）：改写命中节点的 id 并级联所有关联边
 * （入边 to 与出边 from）。同 id 或 oldId 不存在 → 原样返回（同一引用，调用方
 * 可借此跳过 dirty 标记）；否则返回新的 GraphData（纯函数，不改输入）。
 * 新 id 的合法性（ID_PATTERN / 唯一性）由调用方先行校验，本函数不做把关。
 */
export function renameNodeId(data: GraphData, oldId: string, newId: string): GraphData {
  if (oldId === newId || !data.nodes.some(n => n.id === oldId)) return data
  return {
    ...data,
    nodes: data.nodes.map(n => (n.id === oldId ? { ...n, id: newId } : n)),
    edges: data.edges.map(e => ({
      ...e,
      from: e.from === oldId ? newId : e.from,
      to: e.to === oldId ? newId : e.to,
    })),
  }
}
