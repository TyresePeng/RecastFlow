import type { ProjectSession } from './central.js'

export function summarizeSkillUsage(sessions: ProjectSession[], since: number) {
  const skills = new Map<string, { name: string; calls: number; confirmedLoads: number; daily: Record<string, number>; sessions: Array<{ id: string; projectId: string; projectName: string; calls: number }> }>()
  const daily: Record<string, number> = Object.create(null)
  for (const { project, run } of sessions) {
    const seen = new Set<string>()
    const confirmedTool = run.cli === 'claude-code' ? 'Skill' : run.cli === 'opencode' ? 'skill' : null
    const confirmed = new Set<string>()
    for (const event of run.events) {
      if (event.event === 'tool_done' && event.tool === confirmedTool && event.callId &&
          event.status !== 'failed' && (run.cli === 'claude-code' || event.status === 'completed')) confirmed.add(event.callId)
    }
    const counts = new Map<string, { calls: number; confirmedLoads: number }>()
    for (const event of run.events) {
      if (event.event !== 'tool_start' || (event.tool !== 'skill' && event.tool !== 'Skill') || !event.skill || event.ts < since || !Number.isFinite(event.ts) || event.ts > 8.64e15) continue
      if (event.callId) {
        if (seen.has(event.callId)) continue
        seen.add(event.callId)
      }
      const count = counts.get(event.skill) ?? { calls: 0, confirmedLoads: 0 }
      count.calls++
      if (event.tool === confirmedTool && event.callId && confirmed.has(event.callId)) count.confirmedLoads++
      counts.set(event.skill, count)
      const day = new Date(event.ts).toISOString().slice(0, 10)
      daily[day] = (daily[day] ?? 0) + 1
      let skill = skills.get(event.skill)
      if (skill === undefined) {
        skill = { name: event.skill, calls: 0, confirmedLoads: 0, daily: {}, sessions: [] }
        skills.set(event.skill, skill)
      }
      skill.daily[day] = (skill.daily[day] ?? 0) + 1
    }
    for (const [name, { calls, confirmedLoads }] of counts) {
      const skill = skills.get(name)!
      skill.calls += calls
      skill.confirmedLoads += confirmedLoads
      skill.sessions.push({ id: run.id, projectId: project.id, projectName: project.name, calls })
    }
  }
  return { skills: [...skills.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)), daily }
}
