import { randomBytes } from 'node:crypto'
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** 同目录临时文件 + rename，避免 reader 看到半截 JSON。 */
export function writeJsonAtomic(file: string, value: unknown): void {
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx' })
    renameSync(temp, file)
  } catch (error) {
    if (existsSync(temp)) rmSync(temp, { force: true })
    throw error
  }
}
