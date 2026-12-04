import { createHash } from 'node:crypto'
import type { DeployPlan } from '@tyrese_guo_peng/recastflow-adapters'

/** Bind confirmation to the target, compiled output, and destination contents seen in preview. */
export function deploymentFingerprint(root: string, name: string, plans: DeployPlan[]): string {
  return createHash('sha256').update(JSON.stringify([root, name, plans])).digest('hex')
}
