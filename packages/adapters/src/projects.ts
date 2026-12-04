/**
 * @file 多项目扫描纯逻辑（工作区候选项目根发现）。canonical 实现放在
 * adapters 共享层：cli（ui --projects 启动日志）与 server（GET /api/projects
 * 免重启重扫）都要消费同一份注册语义——server 不能反向依赖 cli（依赖方向
 * cli→server），放这里让两侧引用同一实现，注册语义零漂移。cli 的
 * src/projects.ts 保留同位 re-export（index.ts 与既有测试的导入面不变）。
 */
import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * 判定 path 是否以**目录**形态存在。stat 失败（不存在/权限不足/同名文件
 * 竞态）一律按不存在处理——existsSync 无法区分目录与同名文件，文件占位
 * 的"标记"会让项目带着 valid:true 注册，激活后 watchSessions 对
 * sessions/ 的 mkdir 直接 500（ENOTDIR/EEXIST），必须在注册判定处挡住。
 */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 双标记判定（扫描注册与 server valid 共用同一份语义）：root 下
 * pipelines/ 或 .caesarflow/ 任一以**目录**形态存在即真——同名文件占位
 * 不算标记（见 {@link isDirectory}）。pipelines/ 是编排语义标记（deploy
 * 落下的编译产物目录），.caesarflow/ 是监控语义标记（observe 安装的
 * 运行时目录），覆盖「编排-only」与「监控-only」两种项目形态。
 */
export function hasProjectMarker(root: string): boolean {
  return isDirectory(join(root, 'pipelines')) || isDirectory(join(root, '.caesarflow'))
}

/**
 * 扫描 dir 下一层：子目录且含 pipelines/ **或** .caesarflow/ 标记（目录
 * 形态，见 {@link hasProjectMarker}）者视为候选项目根，返回绝对路径数组
 * （保持 readdir 顺序，不排序——展示排序与去重是 server 注册表的职责）。
 * dir 先 resolve：返回值恒为绝对路径，不随调用方 cwd 漂移。任何 fs 异常
 * （目录不存在/权限等）返回 []——扫描失败不该拦住 ui 启动，单项目模式
 * 始终可用。
 */
export function scanProjectRoots(dir: string): string[] {
  try {
    const base = resolve(dir)
    return readdirSync(base, { withFileTypes: true })
      .filter((e) => {
        if (!e.isDirectory()) return false
        return hasProjectMarker(join(base, e.name))
      })
      .map((e) => join(base, e.name))
  } catch {
    return []
  }
}
