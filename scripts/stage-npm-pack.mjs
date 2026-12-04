/** Copy release assets into a workspace package before pnpm creates its tarball. */
import { copyFileSync, cpSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
if (manifest.private || !manifest.main || !existsSync(manifest.main)) {
  throw new Error('Build the public packages with pnpm build before packing')
}

if (manifest.name === '@tyrese_guo_peng/recastflow-server') {
  const webDist = new URL('../packages/web/dist/', import.meta.url)
  if (!existsSync(new URL('index.html', webDist))) {
    throw new Error('Build the Web workbench with pnpm build before packing the server')
  }
  rmSync('dist/web', { recursive: true, force: true })
  cpSync(webDist, 'dist/web', { recursive: true })
}

for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  copyFileSync(new URL(`../${file}`, import.meta.url), join(process.cwd(), file))
}
