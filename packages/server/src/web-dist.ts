import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Locate the workbench in the installed server package or the source workspace. */
export function findWebDist(): string | undefined {
  for (const relative of ['../dist/web/', '../../web/dist/']) {
    const dir = new URL(relative, import.meta.url)
    if (existsSync(new URL('index.html', dir))) return fileURLToPath(dir)
  }
  return undefined
}
