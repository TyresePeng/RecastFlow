/**
 * @file 观察流（Plan 6 Task 6）的纯转换层：把观察会话（session_start 携带
 * pipeline: ''，无 pipeline 归属）的事件流转成画布图与展示摘要——观察流
 * 画布、时间线工具徽标分类、文件面板、「正在做什么」的共同数据源。本模块
 * 不 import Vue、不触碰网络/组件层，vitest 单测覆盖，组件层保持薄。
 *
 * 与 core/capture.ts 的关系：capture 从同样的「main + node_start 首现序」
 * 规则生成**可部署的 DSL 草稿**（节点名 sanitize 成合法 id）；本模块生成
 * **只读视图图**——保留观察到的原始节点名、不产出 yaml，两者不可互替。
 *
 * 已知边界（与 capture 同构）：图只从 node_start 生长——gate_wait 若没有
 * 前置 node_start（gate 无前置 agent 的罕见形态），blocked 状态存在于
 * nodeStates 但不在图上（列表/详情摘要仍计数）。
 */
import type { SessionEvent } from '@tyrese_guo_peng/recastflow-core'
import type { GraphData } from './graph'

/** 工具徽标分类：file 类（Write/Edit/Read）/ shell（Bash）/ 其余中性。 */
export type ToolKind = 'file' | 'shell' | 'other'

/** 观察流画布链头节点的摘要行：main 是主对话占位，说明节点语义。 */
const MAIN_SUMMARY = '主对话'

/** 线性链布局：原点与横向间距对齐 yamlToGraph 的网格布局（220），观察链横排。 */
const CHAIN_ORIGIN_X = 80
const CHAIN_ORIGIN_Y = 80
const CHAIN_GAP_X = 220

/**
 * 工具事件的徽标分类。优先按元数据判（hooks v2 契约：file 类带 path、
 * Bash 带 command——第三方事件源可能只带元数据、工具名不受控）；无元数据
 * 时回退按已知工具名；两者皆无 → 中性。非工具事件返回 null（无专属配色）。
 */
export function toolEventKind(e: SessionEvent): ToolKind | null {
  if (e.event !== 'tool_start' && e.event !== 'tool_done') return null
  if (e.event === 'tool_start') {
    if (e.path !== undefined) return 'file'
    if (e.command !== undefined) return 'shell'
  }
  if (e.tool === 'Write' || e.tool === 'Edit' || e.tool === 'Read') return 'file'
  if (e.tool === 'Bash') return 'shell'
  return 'other'
}

/**
 * 观察流画布图：main（主对话占位，command 型）+ node_start 首现序 agent
 * 节点，edges 为首现链。输出与 yamlToGraph 相同的 GraphData 形状以便复用
 * FlowNode/VueFlow 渲染；name/targets 是形状占位（观察画布只读，不走
 * graphToYaml 的 DSL 回写链路）。
 */
export function observeToGraph(events: SessionEvent[]): GraphData {
  // seen 记录已提取的节点名：同一节点的重复 node_start（正常事件——节点可
  // 被多次派发）直接跳过，顺序按首现保留
  const agentNames: string[] = []
  const seen = new Set<string>()
  for (const e of events) {
    if (e.event !== 'node_start') continue
    // 已知边界：子代理名与 main 占位撞名时合并进主对话节点——VueFlow 重复
    // id 会渲染异常，合并语义比改名更贴近"就是同一个名字"
    if (e.node === 'main' || seen.has(e.node)) continue
    seen.add(e.node)
    agentNames.push(e.node)
  }
  const chain = ['main', ...agentNames]
  return {
    name: 'observed',
    targets: [],
    nodes: [
      { id: 'main', type: 'command', command: MAIN_SUMMARY, position: { x: CHAIN_ORIGIN_X, y: CHAIN_ORIGIN_Y } },
      ...agentNames.map((id, i) => ({
        id,
        type: 'agent' as const,
        position: { x: CHAIN_ORIGIN_X + (i + 1) * CHAIN_GAP_X, y: CHAIN_ORIGIN_Y },
      })),
    ],
    edges: chain.slice(1).map((to, i) => ({ from: chain[i], to })),
  }
}

/**
 * 本次会话动过的文件：tool_start 的 path 去重收集（保首现序）。tool_done
 * 无 path 字段天然忽略；Bash 等非 file 类工具不带 path，同样被排除。
 */
export function collectTouchedFiles(events: SessionEvent[]): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  for (const e of events) {
    if (e.event !== 'tool_start' || e.path === undefined) continue
    if (seen.has(e.path)) continue
    seen.add(e.path)
    files.push(e.path)
  }
  return files
}

/** 「正在做什么」摘要：工具名 + path/command 元数据（无元数据为空串）。 */
export type CurrentActivity = { tool: string; detail: string }

/**
 * 进行中的工具活动：最新事件是 tool_start 即视为进行中。简化判定与"最后
 * 一个未配对 start"语义等价——流式快照下任何后续 tool_done/节点事件都会
 * 把更早的 start 挤出最新位，逐对扫描只在乱序（hook 丢失 done）时才有差异，
 * 观察台宁可误报进行中也不漏报。
 */
export function currentActivity(events: SessionEvent[]): CurrentActivity | null {
  const last = events.at(-1)
  if (last === undefined || last.event !== 'tool_start') return null
  return { tool: last.tool, detail: last.path ?? last.command ?? '' }
}

/**
 * 时间线工具事件的摘要行内容：tool_start 的 path（file 类）或 command
 * （Bash，截断由写入方保证）；tool_done 只显示工具名（徽标），无摘要行。
 */
export function eventMeta(e: SessionEvent): string | null {
  if (e.event !== 'tool_start') return null
  return e.skill ?? e.path ?? e.command ?? null
}
