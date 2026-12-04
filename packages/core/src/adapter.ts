import type { Pipeline, Target } from './schema.js'

export type CompiledFile = {
  /**
   * 相对用户项目根目录的路径，如 .claude/agents/spec-writer.md。
   * 之所以相对项目根：产物写入的是"用户当前项目"而非本工具安装目录
   * （设计文档 §2 数据流），相对路径让同一份编译结果与具体安装位置解耦，
   * diff 预览、deploy 写盘、备份/rollback 都能统一以 projectRoot 拼接定位。
   */
  path: string
  /** 文件的完整文本内容；diff 预览与 deploy 写盘均以此为准。 */
  content: string
}

export type DetectResult = {
  target: Target
  /** 该 CLI 是否已在用户项目中安装/配置；细节看 details，不在此字段编码 */
  installed: boolean
  /**
   * 人类可读的检测详情（如"检测到 .claude/ 目录"或缺失原因），供 CLI/UI
   * 直接展示；不应被程序化解析——程序判断只依赖 installed。
   */
  details: string
}

/**
 * 适配器只读能力元数据（扩展点）：由 adapters 注册表经 server 透传给
 * 前端，收敛 UI 对 CLI 值域的硬编码（显示名/节点类型/条件模式/观察能力）。
 * 纯静态描述——新增 CLI 时注册表补一份 capabilities，页面无需改值域代码。
 */
export type AdapterCapabilities = {
  /** UI 展示名（中文界面下仍可用英文产品名，如 "Claude Code"）。 */
  displayName: string
  /** 支持的节点类型（NodeType 字面量）。 */
  nodeTypes: string[]
  /** 支持的边条件模式（EDGE_CONDITIONS 子集）。 */
  edgeConditions: string[]
  /** 是否支持自动观察（hook/插件上报会话事件）。 */
  observe: boolean
}

/**
 * 各 CLI 适配器的统一契约。Plan 2 实现 claude-code / opencode 两个实例。
 * observe(session) 在 Plan 2 hooks spike 定稿后加入；diff()/deploy() 的签名
 * （是否接收 projectRoot、备份路径归属等）同样依赖 Plan 2 的部署设计决策，
 * 均为延迟加入——实现方在本仓内同步更新，消费方不受影响。
 */
export interface CliAdapter {
  readonly target: Target
  /**
   * 检测用户项目中该 CLI 的安装/配置状态。
   * async：需要真实的文件系统探测（读目录/配置文件），耗时与失败模式
   * 都不可忽略，故与纯函数 compile 区分开。
   */
  detect(projectRoot: string): Promise<DetectResult>
  /**
   * 编译：DSL → 目标文件集合（不写盘）。
   * 刻意 sync、确定性优先：同 (pipeline, projectRoot) 输入必同输出——设计文档
   * §8 的编译器 golden 快照测试与 diff 计算都依赖这一确定性。
   * projectRoot（Plan 6 起）用于解析项目本地技能（skills/<name>/SKILL.md，
   * 解析顺序 本地 > 内置）——这是一次**只读** IO：读盘内容是编译输入的一部分，
   * 与"不写盘、无副作用"的纯函数约定不冲突；golden 测试传空临时根即可保持
   * 与机器本地技能无关的稳定基线。
   */
  compile(pipeline: Pipeline, projectRoot: string): CompiledFile[]
  /** 只读能力元数据（可选——旧实现缺席时 UI 回退硬编码值域）。 */
  readonly capabilities?: AdapterCapabilities
}
