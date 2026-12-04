/**
 * @file npm 全局安装钩子。局部依赖安装、CI 与非交互安装绝不修改用户配置。
 */
import { bindGlobal, shouldAutoBind } from './global-install.js'

if (shouldAutoBind(process.env, process.stdin.isTTY === true || process.stdout.isTTY === true)) {
  try {
    const result = bindGlobal({ preserveConfig: true, version: process.env.npm_package_version })
    console.log(`caesarflow: global monitoring enabled for ${result.targets.join(', ')}`)
    console.log('caesarflow: open Claude Code or opencode in any project; monitoring starts automatically')
    console.log('caesarflow: run "caesarflow ui --global" to discover and open the local workbench')
  } catch (error: unknown) {
    // 安装失败必须可见，但不留下半初始化配置：bindGlobal 会先完整预检再写盘。
    console.error(`caesarflow: automatic global binding failed: ${error instanceof Error ? error.message : String(error)}`)
    console.error('caesarflow: fix the reported configuration, then run "caesarflow bind --global"')
    process.exitCode = 1
  }
}
