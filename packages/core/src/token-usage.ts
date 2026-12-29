import { z } from 'zod'

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

export const tokenUsageEventSchema = z.object({
  ts: z.number().int().nonnegative().max(8.64e15),
  event: z.literal('token_usage'),
  usageId: z.string().min(1).max(256),
  model: z.string().min(1).max(256).nullable(),
  tokens: z.object({
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
    reasoning: count.optional(),
    total: count.optional(),
  }),
})

export type TokenUsageEvent = z.infer<typeof tokenUsageEventSchema>
export type TokenTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number | null; total: number; requests: number }

export function emptyTokenTotals(): TokenTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null, total: 0, requests: 0 }
}

export function tokenTotal({ tokens }: TokenUsageEvent): number {
  return tokens.total ?? (tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite + (tokens.reasoning ?? 0))
}

export function addTokenUsage(totals: TokenTotals, event: TokenUsageEvent): void {
  const { tokens } = event
  totals.input += tokens.input
  totals.output += tokens.output
  totals.cacheRead += tokens.cacheRead
  totals.cacheWrite += tokens.cacheWrite
  if (tokens.reasoning !== undefined) totals.reasoning = (totals.reasoning ?? 0) + tokens.reasoning
  totals.total += tokenTotal(event)
  totals.requests++
}

export type TokenUsageReport = {
  totals: TokenTotals
  daily: Array<TokenTotals & { date: string }>
  models: string[]
  modelTotals?: Array<{ model: string | null; total: number; requests: number }>
  sessions: Array<{ id: string; projectId: string; projectName: string; cli: string | null; input: number; output: number; total: number; requests: number }>
}
