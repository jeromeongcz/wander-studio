// A ledger of every AI call the app makes (AI-DEF-10): which provider and model ran, for which workflow stage, how long it
// took, whether it worked, and the token counts the provider reported. A count the provider did not report is stored as
// NULL, never as zero, so "unavailable" and "none used" stay different. No prompts or answers are stored, only numbers.
import { ulid } from '../../shared/src/index.ts';
import { Engine } from './engine.ts';
import { loggerFor } from './logger.ts';
import type { LLMTokenUsage, TextLLMProvider } from './providers/llm/types.ts';

export interface UsageInfo { project_id?: string | null; job_id?: string | null; stage: string; model?: string | null; reasoning?: string | null }
export interface UsageRow { id: string; project_id: string | null; job_id: string | null; stage: string; provider: string; model: string | null; reasoning: string | null; input_tokens: number | null; output_tokens: number | null; total_tokens: number | null; cost_usd: number | null; duration_ms: number; ok: number; error_code: string | null; recorded_at: string }

export function recordUsage(engine: Engine, row: Omit<UsageRow, 'id' | 'recorded_at'>): void {
  // Numbers and ids only: never the prompt or the answer.
  loggerFor(engine)[row.ok ? 'info' : 'warn']('ai.call', { stage: row.stage, provider: row.provider, model: row.model, project: row.project_id, job: row.job_id, ms: Math.round(row.duration_ms), ok: Boolean(row.ok), code: row.error_code ?? undefined, input_tokens: row.input_tokens, output_tokens: row.output_tokens });
  engine.db.prepare(`INSERT INTO ai_usage (id, project_id, job_id, stage, provider, model, reasoning, input_tokens, output_tokens, total_tokens, cost_usd, duration_ms, ok, error_code, recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ulid(), row.project_id, row.job_id, row.stage, row.provider, row.model, row.reasoning, row.input_tokens, row.output_tokens, row.total_tokens, row.cost_usd, Math.max(0, Math.round(row.duration_ms)), row.ok, row.error_code, new Date().toISOString());
}

/** The same provider, with every generateText call recorded in the ledger (success or failure) and nothing else changed. */
export function metered<T extends TextLLMProvider>(engine: Engine, provider: T, info: UsageInfo): T {
  return new Proxy(provider, {
    get(target, prop) {
      if (prop === 'generateText') {
        return async (args: Parameters<TextLLMProvider['generateText']>[0]) => {
          const started = Date.now();
          let usage: LLMTokenUsage | undefined;
          const base = { project_id: info.project_id ?? null, job_id: info.job_id ?? null, stage: info.stage, provider: target.id, model: args.model ?? info.model ?? null, reasoning: info.reasoning ?? null, cost_usd: null as number | null };
          const counts = () => ({ input_tokens: usage?.inputTokens ?? null, output_tokens: usage?.outputTokens ?? null, total_tokens: usage?.totalTokens ?? (usage?.inputTokens !== undefined && usage?.outputTokens !== undefined ? usage.inputTokens + usage.outputTokens : null) });
          try {
            const answer = await target.generateText({ ...args, onUsage: (u) => { usage = u; args.onUsage?.(u); } });
            recordUsage(engine, { ...base, ...counts(), duration_ms: Date.now() - started, ok: 1, error_code: null });
            return answer;
          } catch (e) {
            recordUsage(engine, { ...base, ...counts(), duration_ms: Date.now() - started, ok: 0, error_code: String((e as { code?: string })?.code ?? 'ERROR').slice(0, 40) });
            throw e;
          }
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

export interface UsageSummary {
  calls: number; failed: number; duration_ms: number;
  /** sums over the calls that reported the figure, and how many did not, so a missing figure is never read as zero */
  input_tokens: number; output_tokens: number; calls_without_tokens: number;
  by_stage: { stage: string; provider: string; model: string | null; calls: number; failed: number; input_tokens: number; output_tokens: number; calls_without_tokens: number }[];
}

export function summarizeUsage(engine: Engine, filter: { project_id?: string; stage?: string } = {}): { summary: UsageSummary; recent: UsageRow[] } {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.project_id) (where.push('project_id = ?'), args.push(filter.project_id));
  if (filter.stage) (where.push('stage = ?'), args.push(filter.stage));
  const rows = engine.db.prepare(`SELECT * FROM ai_usage ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 5000`).all(...args) as unknown as UsageRow[];
  const groups = new Map<string, UsageSummary['by_stage'][number]>();
  const summary: UsageSummary = { calls: rows.length, failed: 0, duration_ms: 0, input_tokens: 0, output_tokens: 0, calls_without_tokens: 0, by_stage: [] };
  for (const r of rows) {
    const key = `${r.stage}|${r.provider}|${r.model ?? ''}`;
    const g = groups.get(key) ?? { stage: r.stage, provider: r.provider, model: r.model, calls: 0, failed: 0, input_tokens: 0, output_tokens: 0, calls_without_tokens: 0 };
    const reported = r.input_tokens !== null || r.output_tokens !== null;
    g.calls++; if (!r.ok) { g.failed++; summary.failed++; }
    g.input_tokens += r.input_tokens ?? 0; g.output_tokens += r.output_tokens ?? 0;
    summary.input_tokens += r.input_tokens ?? 0; summary.output_tokens += r.output_tokens ?? 0;
    if (!reported) { g.calls_without_tokens++; summary.calls_without_tokens++; }
    summary.duration_ms += r.duration_ms;
    groups.set(key, g);
  }
  summary.by_stage = [...groups.values()].sort((a, b) => b.calls - a.calls);
  return { summary, recent: rows.slice(0, 50).map((r) => ({ ...r })) };
}
