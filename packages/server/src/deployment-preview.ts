import { createHash } from 'node:crypto'
import type { DeployPlan } from '@recastflow/adapters'

/** Bind confirmation to the target, compiled output, and destination contents seen in preview. */
export function deploymentFingerprint(projectRoot: string, destination: string, manifestHash: string, plans: DeployPlan[]): string {
  return createHash('sha256').update(JSON.stringify([projectRoot, destination, manifestHash, plans])).digest('hex')
}
