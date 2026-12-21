/** Display helpers for observed session events. */
import type { SessionEvent } from '@recastflow/core'

/** 工具徽标分类：file 类（Write/Edit/Read）/ shell（Bash）/ 其余中性。 */
export type ToolKind = 'file' | 'shell' | 'other'

const TOOL_LABELS: Readonly<Record<string, string>> = {
  bash: '执行命令',
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  multiedit: '编辑文件',
  apply_patch: '应用补丁',
  notebookedit: '编辑笔记本',
  grep: '搜索内容',
  glob: '查找文件',
  glob_tool: '查找文件',
  skill: '调用技能',
}

type TimelineEvent = Exclude<SessionEvent, { event: 'token_usage' | 'session_parent' }>

const EVENT_LABELS: Record<TimelineEvent['event'], string> = {
  session_start: '会话开始',
  session_active: '恢复活动',
  session_end: '会话结束',
  session_done: '会话完成',
  session_failed: '会话失败',
  node_start: '节点开始',
  node_done: '节点完成',
  node_failed: '节点失败',
  gate_wait: '等待审批',
  gate_pass: '审批通过',
  tool_start: '开始',
  tool_done: '结束',
}

export function eventLabel(e: TimelineEvent): string {
  return e.event === 'session_end' && e.status === 'failed' ? '会话失败' : EVENT_LABELS[e.event]
}

export function eventTitle(e: SessionEvent): string | null {
  if ('node' in e) return e.node
  if (e.event !== 'tool_start' && e.event !== 'tool_done') return null
  if (e.description) return e.description
  const tool = e.tool.toLowerCase()
  if (Object.hasOwn(TOOL_LABELS, tool)) return TOOL_LABELS[tool]!
  return toolEventKind(e) === 'shell' ? '执行命令' : `调用 ${e.tool}`
}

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
  const tool = e.tool.toLowerCase()
  if (['read', 'write', 'edit', 'multiedit', 'apply_patch', 'notebookedit'].includes(tool)) return 'file'
  if (tool === 'bash') return 'shell'
  return 'other'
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

/** 「正在做什么」与时间线使用同一份可读说明。 */
export type CurrentActivity = { title: string; detail: string }

type ToolDone = Extract<SessionEvent, { event: 'tool_done' }>
type ToolStart = Extract<SessionEvent, { event: 'tool_start' }>

export type TimelineRow = {
  e: TimelineEvent
  i: number
  finished?: { events: ToolDone[]; i: number; status?: ToolDone['status']; exitCode?: number; description?: string }
}

/** Projects/sessions are already isolated by the stream. Require an exact call ID within it. */
export function timelineRows(events: SessionEvent[]): TimelineRow[] {
  const rows: TimelineRow[] = []
  const calls = new Map<string, TimelineRow>()
  const toolKey = (e: ToolStart | ToolDone) => `${e.tool}\0${e.callId}`
  for (const [i, e] of events.entries()) {
    if (e.event === 'token_usage' || e.event === 'session_parent') continue
    if (e.event === 'tool_done' && e.callId) {
      const start = calls.get(toolKey(e))
      if (start !== undefined) {
        const previous = start.finished
        if (previous === undefined) {
          start.finished = { events: [e], i, status: e.status, exitCode: e.exitCode, description: e.description }
        } else {
          // OpenCode can send a generic after hook and an explicit terminal event.
          previous.events.push(e)
          previous.i = i
          if (previous.status !== 'failed') previous.status = e.status ?? previous.status
          previous.exitCode = e.exitCode ?? previous.exitCode
          previous.description = e.description ?? previous.description
        }
        continue
      }
    }
    const row = { e, i }
    rows.push(row)
    if (e.event === 'tool_start' && e.callId) calls.set(toolKey(e), row)
  }
  return rows
}

export function currentActivity(events: SessionEvent[], rows = timelineRows(events), projectRoot?: string): CurrentActivity | null {
  let latestActivity = events.length - 1
  while (events[latestActivity]?.event === 'token_usage' || events[latestActivity]?.event === 'session_parent') latestActivity--
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (row.e.event === 'session_end' || row.e.event === 'session_done' || row.e.event === 'session_failed') break
    if (row.e.event === 'tool_start' && row.finished === undefined && (row.e.callId || row.i === latestActivity)) {
      return { title: eventTitle(row.e) ?? row.e.tool, detail: eventMeta(row.e, projectRoot) ?? '' }
    }
  }
  return null
}

function displayPath(path: string, projectRoot?: string): string {
  if (!projectRoot) return path
  const normalized = path.replaceAll('\\', '/')
  const root = projectRoot.replaceAll('\\', '/').replace(/\/+$/, '')
  const windows = /^[a-z]:/i.test(root) || projectRoot.startsWith('\\\\')
  const compare = (value: string) => windows ? value.toLowerCase() : value
  if (compare(normalized) === compare(root)) return '.'
  return compare(normalized).startsWith(`${compare(root)}/`) ? normalized.slice(root.length + 1) : path
}

export function eventMeta(e: SessionEvent, projectRoot?: string, description = false): string | null {
  if (e.event !== 'tool_start') return null
  if (e.path) return displayPath(e.path, projectRoot)
  if (e.skill) return e.skill
  if (e.pattern || e.scope) {
    return [e.pattern && `「${e.pattern}」`, e.scope && `范围 ${displayPath(e.scope, projectRoot)}`].filter(Boolean).join(' · ')
  }
  if (e.description || description || !e.command) return null
  const preview = e.command.replace(/\s+/g, ' ').trim()
  return preview.length > 100 ? `${preview.slice(0, 100)}…` : preview
}
