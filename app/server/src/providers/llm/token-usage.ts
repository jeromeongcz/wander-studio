import type { LLMTokenUsage } from './types.ts';

/** Expose provider-reported counts only. Missing and estimated counts stay distinct from zero. */
export function readTokenUsage(value: unknown): LLMTokenUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const usage: LLMTokenUsage = {};
  const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  const input = count(raw.prompt_tokens ?? raw.prompt_eval_count);
  const output = count(raw.completion_tokens ?? raw.eval_count);
  const total = count(raw.total_tokens);
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (total !== undefined) usage.totalTokens = total;
  return Object.keys(usage).length ? usage : undefined;
}
