// Per-stage AI budgets (V3-AI-01). A budget limits how many provider calls and how many seconds of provider time one project
// may use in one workflow stage. It is checked from the usage ledger before every request, so it holds across retries and
// restarts. Hitting a budget stops the work with a clear message; it never switches to another provider or model.
import { EngineError } from './engine.ts';
import type { Engine } from './engine.ts';

export interface AIBudget { max_calls?: number; max_seconds?: number }

export interface BudgetStatus { stage: string; budget: AIBudget | null; calls: number; seconds: number; calls_left: number | null; seconds_left: number | null }

export function budgetStatus(engine: Engine, stage: string, projectId: string, budget: AIBudget | undefined): BudgetStatus {
  const row = engine.db.prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(duration_ms), 0) AS ms FROM ai_usage WHERE project_id = ? AND stage = ?').get(projectId, stage) as { calls: number; ms: number };
  const seconds = Math.round(row.ms / 1000);
  return {
    stage, budget: budget ?? null, calls: row.calls, seconds,
    calls_left: budget?.max_calls === undefined ? null : Math.max(0, budget.max_calls - row.calls),
    seconds_left: budget?.max_seconds === undefined ? null : Math.max(0, budget.max_seconds - seconds),
  };
}

/** Throws BUDGET_EXCEEDED when the next call (or `calls` more calls) would pass the stage budget. */
export function requireBudget(engine: Engine, stage: string, projectId: string, budget: AIBudget | undefined, calls = 1): BudgetStatus {
  const s = budgetStatus(engine, stage, projectId, budget);
  if (s.calls_left !== null && s.calls_left < calls) throw new EngineError('BUDGET_EXCEEDED', `The ${stage} AI budget allows ${budget!.max_calls} call(s) for this project and ${s.calls} were used${calls > 1 ? `; this needs ${calls}` : ''}. Raise the budget in Settings to continue. Saved work is kept.`, { ...s });
  if (s.seconds_left !== null && s.seconds_left <= 0) throw new EngineError('BUDGET_EXCEEDED', `The ${stage} AI budget of ${budget!.max_seconds} seconds for this project is used up. Raise the budget in Settings to continue. Saved work is kept.`, { ...s });
  return s;
}
