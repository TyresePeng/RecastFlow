import { createHash } from 'node:crypto'
import { addTokenUsage, emptyTokenTotals, tokenUsageEventSchema } from '@recastflow/core'
import type { CliId, TokenUsageEvent, TokenUsageReport } from '@recastflow/core'
import type { ProjectSession } from './central.js'

const DAY = 86_400_000

function utcDate(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
  const timestamp = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value ? timestamp : NaN
}

export function usageRange(query: { days?: string; from?: string; to?: string }, now = Date.now()) {
  if (query.from !== undefined || query.to !== undefined) {
    if (query.days !== undefined || typeof query.from !== 'string' || typeof query.to !== 'string') return undefined
    const start = utcDate(query.from)
    const end = utcDate(query.to) + DAY
    return start < end && end - start <= 366 * DAY ? { start, end } : undefined
  }
  if (query.days !== undefined && query.days !== '7' && query.days !== '30') return undefined
  const end = Math.floor(now / DAY) * DAY + DAY
  return { start: end - (query.days === '30' ? 30 : 7) * DAY, end }
}

export function summarizeTokenUsage(
  sessions: ProjectSession[],
  options: { start: number; end: number; projectId?: string; cli?: CliId; model?: string },
): TokenUsageReport {
  const totals = emptyTokenTotals()
  const models = new Set<string>()
  const byModel = new Map<string | null, ReturnType<typeof emptyTokenTotals>>()
  const ranked: TokenUsageReport['sessions'] = []
  const daily = Array.from({ length: (options.end - options.start) / DAY }, (_, index) => ({
    date: new Date(options.start + index * DAY).toISOString().slice(0, 10), ...emptyTokenTotals(),
  }))
  for (const { project, run } of sessions) {
    if ((options.projectId && options.projectId !== project.id) || (options.cli && options.cli !== run.cli)) continue
    const seen = new Map<string, TokenUsageEvent>()
    const session = emptyTokenTotals()
    for (const event of run.events) {
      if (event.event !== 'token_usage') continue
      const first = seen.get(event.usageId)
      if (!first) seen.set(event.usageId, event)
      else if (first.model === null && event.model !== null) seen.set(event.usageId, { ...first, model: event.model })
    }
    for (const event of seen.values()) {
      if (event.ts < options.start || event.ts >= options.end) continue
      if (event.model !== null) models.add(event.model)
      if (options.model && event.model !== options.model) continue
      const day = daily[Math.floor((event.ts - options.start) / DAY)]!
      addTokenUsage(totals, event)
      addTokenUsage(day, event)
      addTokenUsage(session, event)
      const model = byModel.get(event.model) ?? emptyTokenTotals()
      addTokenUsage(model, event)
      byModel.set(event.model, model)
    }
    const { input, output, total, requests } = session
    if (requests) ranked.push({ id: run.id, projectId: project.id, projectName: project.name, cli: run.cli, input, output, total, requests })
  }
  ranked.sort((a, b) => b.total - a.total || a.projectId.localeCompare(b.projectId) || a.id.localeCompare(b.id))
  const modelTotals = [...byModel].map(([model, { total, requests }]) => ({ model, total, requests }))
    .sort((a, b) => b.total - a.total || (a.model ?? '').localeCompare(b.model ?? ''))
  return { totals, daily, models: [...models].sort(), modelTotals, sessions: ranked.slice(0, 50) }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function integer(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

function attributes(value: unknown) {
  const fields = new Map<string, unknown>()
  for (const item of array(value)) {
    const entry = object(item)
    const key = text(entry?.key)
    const raw = object(entry?.value)
    if (key && raw) fields.set(key, raw.stringValue ?? raw.intValue ?? raw.doubleValue)
  }
  return fields
}

export function readClaudeOtlp(body: unknown): Array<{ sessionId: string; usage: TokenUsageEvent }> {
  const result: Array<{ sessionId: string; usage: TokenUsageEvent }> = []
  for (const resource of array(object(body)?.resourceLogs)) {
    for (const scope of array(object(resource)?.scopeLogs)) {
      for (const log of array(object(scope)?.logRecords)) {
        const record = object(log)
        const fields = attributes(record?.attributes)
        if (fields.get('event.name') !== 'api_request') continue
        const sessionId = text(fields.get('session.id'))
        if (!sessionId || !/^[\w-]{1,256}$/.test(sessionId)) continue
        const timestamp = text(fields.get('event.timestamp'))
        const nanos = text(record?.timeUnixNano)
        const ts = timestamp ? Date.parse(timestamp) : nanos && /^\d{7,22}$/.test(nanos) ? Number(nanos.slice(0, -6)) : NaN
        const input = integer(fields.get('input_tokens'))
        const output = integer(fields.get('output_tokens'))
        if (input === undefined || output === undefined) continue
        const requestId = text(fields.get('request_id')) ?? text(fields.get('client_request_id'))
        const sequence = integer(fields.get('event.sequence'))
        // Export retries preserve the request ID or the original log timestamp and sequence.
        if (!requestId && !nanos && sequence === undefined) continue
        const usageId = 'claude-' + createHash('sha256').update(JSON.stringify(requestId ?? [nanos ?? ts, sequence])).digest('hex')
        const parsed = tokenUsageEventSchema.safeParse({ ts, event: 'token_usage', usageId,
          model: text(fields.get('model'))?.slice(0, 256) ?? null,
          tokens: { input, output, cacheRead: integer(fields.get('cache_read_tokens')) ?? 0,
            cacheWrite: integer(fields.get('cache_creation_tokens')) ?? 0 },
        })
        if (parsed.success) result.push({ sessionId, usage: parsed.data })
      }
    }
  }
  return result
}
