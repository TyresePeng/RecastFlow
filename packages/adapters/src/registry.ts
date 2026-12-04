import type { CliAdapter, Target } from '@tyrese_guo_peng/recastflow-core'
import { claudeCodeAdapter } from './claude-code.js'
import { opencodeAdapter } from './opencode.js'

/** target → adapter 注册表（编译调度用）。 */
export const ADAPTERS: Record<Target, CliAdapter> = {
  'claude-code': claudeCodeAdapter,
  opencode: opencodeAdapter,
}
