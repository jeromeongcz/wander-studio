// Measured AI performance per workflow stage, provider, model and reasoning effort (BEN-01). Everything here is read from the usage
// ledger and the job list; nothing is estimated. A figure a provider does not report is "unavailable", never zero. A controlled
// comparison runs the SAME small, built-in planning request through each chosen setting, only when the person explicitly asks, and
// reports what actually happened (time, tokens if reported, whether the answer was usable first time).
import type { Studio } from './services.ts';
import { buildDirectionPrompt, parseDirectionAnswer } from './research/direction-writer.ts';
import { EngineError } from './engine.ts';
import { requireBudget } from './ai-budget.ts';

export interface BenchmarkRow {
  stage: string; provider: string; model: string | null; reasoning: string | null;
  calls: number; failed: number; success_rate: number; error_codes: Record<string, number>;
  duration_ms: { mean: number; median: number; max: number };
  tokens: { reported_calls: number; unavailable_calls: number; input: number | null; output: number | null };
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };

export function benchmarkReport(studio: Studio, filter: { project_id?: string } = {}) {
  const rows = studio.engine.db.prepare(`SELECT stage, provider, model, reasoning, input_tokens, output_tokens, duration_ms, ok, error_code FROM ai_usage ${filter.project_id ? 'WHERE project_id = ?' : ''}`).all(...(filter.project_id ? [filter.project_id] : [])) as { stage: string; provider: string; model: string | null; reasoning: string | null; input_tokens: number | null; output_tokens: number | null; duration_ms: number; ok: number; error_code: string | null }[];
  const groups = new Map<string, typeof rows>();
  for (const r of rows) { const k = [r.stage, r.provider, r.model ?? '', r.reasoning ?? ''].join('|'); groups.set(k, [...(groups.get(k) ?? []), r]); }
  const table: BenchmarkRow[] = [...groups.values()].map((g) => {
    const reported = g.filter((r) => r.input_tokens !== null || r.output_tokens !== null);
    const codes: Record<string, number> = {};
    for (const r of g) if (!r.ok) codes[r.error_code ?? 'ERROR'] = (codes[r.error_code ?? 'ERROR'] ?? 0) + 1;
    const d = g.map((r) => r.duration_ms);
    return { stage: g[0].stage, provider: g[0].provider, model: g[0].model, reasoning: g[0].reasoning, calls: g.length, failed: g.filter((r) => !r.ok).length,
      success_rate: Number((g.filter((r) => r.ok).length / g.length).toFixed(3)), error_codes: codes,
      duration_ms: { mean: Math.round(d.reduce((a, b) => a + b, 0) / d.length), median: Math.round(median(d)), max: Math.max(...d) },
      tokens: { reported_calls: reported.length, unavailable_calls: g.length - reported.length, input: reported.length ? reported.reduce((n, r) => n + (r.input_tokens ?? 0), 0) : null, output: reported.length ? reported.reduce((n, r) => n + (r.output_tokens ?? 0), 0) : null } };
  }).sort((a, b) => b.calls - a.calls);
  // retries and approvals come from the jobs and artifacts themselves, per job kind
  const jobs = studio.engine.db.prepare(`SELECT kind, state, retry_of FROM jobs ${filter.project_id ? 'WHERE project_id = ?' : ''}`).all(...(filter.project_id ? [filter.project_id] : [])) as { kind: string; state: string; retry_of: string | null }[];
  const byKind: Record<string, { jobs: number; failed: number; cancelled: number; retries: number }> = {};
  for (const j of jobs) { const k = (byKind[j.kind] ??= { jobs: 0, failed: 0, cancelled: 0, retries: 0 }); k.jobs++; if (j.state === 'failed') k.failed++; if (j.state === 'cancelled') k.cancelled++; if (j.retry_of) k.retries++; }
  return {
    measured: table, jobs_by_kind: byKind,
    notes: ['Every number is measured from this installation; nothing is estimated.', 'Tokens and cost appear only when a provider reports them; "unavailable" is not zero. No provider here reports cost.', 'Whether an answer was good is judged by you when you approve; approval is not attributed to a model here.'],
  };
}

export const COMPARISON_SCENES = [
  { scene_id: 'S1', n: 1, title: 'A traveler crosses a river', description: 'A traveler in a red cape walks along a river bank at dawn, carrying a lantern; leaves fall.', segment: 'He walks the river path at dawn.', seconds: 6 },
  { scene_id: 'S2', n: 2, title: 'The old stone', description: 'He stops at an old stone, raises the lantern and smiles.', segment: 'At the old stone he stops.', seconds: 4 },
];

/**
 * Run the same built-in planning request through each chosen setting, sequentially, with the active provider. Explicit only: the caller
 * must pass confirm. Each request counts against the direction budget and is recorded in the ledger under the stage "benchmark".
 */
export async function compareSettings(studio: Studio, o: { candidates: { model?: string; reasoning?: string }[]; confirm: unknown; project_id?: string; signal?: AbortSignal }) {
  if (o.confirm !== true) throw new EngineError('VALIDATION', 'A comparison sends the same small request to the provider once per setting. Confirm to run it.');
  if (!Array.isArray(o.candidates) || o.candidates.length < 1 || o.candidates.length > 4) throw new EngineError('VALIDATION', 'Compare 1 to 4 settings.');
  const provider = studio.llm.active();
  if (!provider || !('generateText' in provider)) throw new EngineError('PROVIDER_ERROR', 'Choose an AI provider that can write text in Settings first.');
  const prompt = buildDirectionPrompt(COMPARISON_SCENES, { category: 'Folklore', style: 'storybook' });
  const asked = new Map(COMPARISON_SCENES.map((s) => [s.scene_id, s.seconds]));
  const results: { model: string | null; reasoning: string | null; ms: number; ok: boolean; usable_scenes: number; repairs: number; first_pass: boolean; tokens: { input?: number; output?: number } | null; error: string | null }[] = [];
  for (const c of o.candidates) {
    const pin = studio.pinAI('direction', c);
    if (o.project_id) requireBudget(studio.engine, 'direction', o.project_id, studio.config.aiBudgets?.direction, 1);
    const metered = studio.meter(provider as import('./providers/llm/types.ts').TextLLMProvider, { stage: 'benchmark', project_id: o.project_id ?? null, model: pin.model ?? undefined, reasoning: pin.reasoning ?? null });
    const t0 = Date.now();
    let usage: { input?: number; output?: number } | null = null;
    try {
      const answer = await metered.generateText({ prompt, model: pin.model ?? undefined, ...(pin.reasoning ? { reasoning: pin.reasoning } : {}), signal: o.signal, onUsage: (u) => { usage = { input: u.inputTokens, output: u.outputTokens }; } });
      let usable = 0, repairs = 0, error: string | null = null;
      try { const r = parseDirectionAnswer(String(answer), asked); usable = r.scenes.length; repairs = r.repairs.length; } catch (e) { error = (e as Error).message; }
      results.push({ model: pin.model, reasoning: pin.reasoning ?? null, ms: Date.now() - t0, ok: usable > 0, usable_scenes: usable, repairs, first_pass: usable === COMPARISON_SCENES.length && repairs === 0, tokens: usage, error });
    } catch (e) {
      if ((e as { code?: string }).code === 'CANCELLED') throw e;
      results.push({ model: pin.model, reasoning: pin.reasoning ?? null, ms: Date.now() - t0, ok: false, usable_scenes: 0, repairs: 0, first_pass: false, tokens: usage, error: (e as Error).message });
    }
  }
  return { provider: provider.id, request: { scenes: COMPARISON_SCENES.length, prompt_characters: prompt.length }, results, note: 'Measured from these runs only. One run per setting is a sample, not a ranking.' };
}
