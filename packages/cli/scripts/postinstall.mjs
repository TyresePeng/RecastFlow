import { existsSync } from 'node:fs'

const { env } = process
if (env.npm_config_global === 'true' && env.CAESARFLOW_AUTO_BIND !== '0' &&
    env.npm_config_ignore_scripts !== 'true' &&
    (!env.CI || env.CI === '0' || env.CI === 'false') &&
    (process.stdin.isTTY || process.stdout.isTTY)) {
  const entry = new URL('../dist/postinstall.js', import.meta.url)
  if (existsSync(entry)) await import(entry.href)
  else console.error('caesarflow: build the workspace first, then run caesarflow bind --global')
}
