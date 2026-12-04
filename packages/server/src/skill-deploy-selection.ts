import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BUILTIN_SKILLS, LOCAL_SKILLS_DIR } from '@tyrese_guo_peng/recastflow-adapters'
import { ID_PATTERN } from '@tyrese_guo_peng/recastflow-core'

type Selection = { names: string[] } | { status: 400 | 404; error: string }

export function validateSkillDeploySelection(root: string, raw: unknown, disabled?: ReadonlySet<string>): Selection {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((name): name is string => typeof name === 'string' && ID_PATTERN.test(name))) {
    return { status: 400, error: 'skills must be a non-empty array of valid skill names' }
  }
  const names = [...new Set(raw)]
  for (const name of names) {
    if (!existsSync(join(root, LOCAL_SKILLS_DIR, name, 'SKILL.md'))) {
      if (Object.hasOwn(BUILTIN_SKILLS, name)) return { status: 400, error: `builtin skills are not deployable: ${name}` }
      return { status: 404, error: `skill not found: ${name}` }
    }
    if (disabled?.has(name)) return { status: 400, error: `skill is disabled; enable it before deploying: ${name}` }
  }
  return { names }
}
