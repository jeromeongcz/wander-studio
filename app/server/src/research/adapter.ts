import { EngineError } from '../engine.ts';
import { requireBudget } from '../ai-budget.ts';
import { parseModelJson } from './topics.ts';
import type { Studio } from '../services.ts';
import type { ScriptContent, ScriptSection } from '../studios/script.ts';
import type { TextLLMProvider } from '../providers/llm/types.ts';

const clean = (x: unknown, max: number) => (typeof x === 'string' ? x.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
// digit runs, ignoring thousands separators, so "1,000" and "1000" are the same figure
const numbers = (t: string) => t.replace(/(\d),(?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) ?? [];

/**
 * Check a model's adaptation against the base script and return its sections. The same ids in the same order, text in every section the
 * base narrates, every figure kept, and not simply the source repeated. Anything else is an error: nothing is padded or filled from the base.
 * These checks cannot judge naturalness or meaning; the person still reviews it.
 */
export function parseAdaptation(answer: string, base: ScriptContent): ScriptSection[] {
  const bad = (m: string, details?: string[]) => new EngineError('VALIDATION', m, details);
  const j = parseModelJson(answer) as { sections?: unknown };
  if (!j || !Array.isArray(j.sections)) throw bad('The adaptation has no "sections" list');
  const got = j.sections as { id?: unknown; text?: unknown; tts_text?: unknown }[];
  if (got.length !== base.sections.length || base.sections.some((s, i) => got[i]?.id !== s.id)) throw bad('The adaptation does not have the same sections, in the same order, as the script');
  const problems: string[] = [];
  const sections = base.sections.map((s, i) => {
    const text = s.text.trim() ? clean(got[i]!.text, 1500) : '';
    const spoken = clean(got[i]!.tts_text, 1500);
    if (s.text.trim() && !text) problems.push(`Section ${i + 1} has no narration`);
    const have = new Set(numbers(text));
    const lost = numbers(s.text).filter((n) => !have.has(n));
    if (text && lost.length) problems.push(`Section ${i + 1} lost or changed the figure ${lost.join(', ')}`);
    return { id: s.id, kind: s.kind, text, ...(spoken && spoken !== text ? { tts_text: spoken } : {}) };
  });
  if (problems.length) throw bad('The adaptation does not match the script', problems.slice(0, 8));
  if (sections.some((s) => s.text) && sections.every((s, i) => s.text === clean(base.sections[i]!.text, 1500))) throw bad('The adaptation came back untranslated');
  return sections;
}

/** Ask the pinned provider to adapt the base script into one language version and save it as an unapproved AI draft. */
export async function adaptLanguage(s: Studio, scriptLangId: string, o: { provider: TextLLMProvider; model?: string; reasoning?: string; notes?: string; reopen?: boolean; signal: AbortSignal; jobId: string }): Promise<void> {
  const a = s.engine.get(scriptLangId);
  const baseArtifact = s.engine.upstreamDirect(scriptLangId).find((u) => u.kind === 'script_base');
  const base = baseArtifact ? (s.engine.getContent(baseArtifact.id) as ScriptContent | null) : null;
  if (!baseArtifact || !base) throw new EngineError('NO_VERSION', 'The base script has no content yet');
  if (a.state === 'approved' && !o.reopen) throw new EngineError('PROTECTED', `${a.label} is approved`); // before spending a request
  const prompt = s.adaptationPrompt(scriptLangId, o.notes);
  requireBudget(s.engine, 'script', a.project_id, s.config.aiBudgets?.script);
  let requestId: string | undefined;
  const answer = await s.meter(o.provider, { stage: 'script', project_id: a.project_id, job_id: o.jobId, model: o.model, reasoning: o.reasoning })
    .generateText({ workflowStage: 'script', onRequest: (id) => { requestId = id; }, prompt, model: o.model, reasoning: o.reasoning, signal: o.signal });
  if (o.signal.aborted) throw new EngineError('CANCELLED', 'Cancelled');
  try {
    // the base may have been edited while the request ran: an adaptation of older words must not pose as one of the new ones
    if (s.engine.get(baseArtifact.id).current_version_id !== baseArtifact.current_version_id) throw new EngineError('STALE', 'The script changed while it was being adapted. Run the languages step again.');
    const sections = parseAdaptation(answer, base);
    const content: ScriptContent = { ...s.copyOfBase(a.lang_code!, baseArtifact, base), sections };
    const saved = s.engine.saveVersion(scriptLangId, content, { actor: 'ai', reopen: o.reopen });
    if (requestId) { s.ai.linkOutput(`artifact:${scriptLangId}:${saved.versionId}`, [requestId]); s.ai.feedback(requestId, 'validated'); }
  } catch (error) {
    if (requestId) s.ai.feedback(requestId, 'validation_failure');
    throw error;
  }
}
