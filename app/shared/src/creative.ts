/**
 * Creative Studio completion, as a pure function of artifact states and project settings, so the server's approval gate and the web's nested
 * stepper cannot disagree. It adds no state of its own: every step's state comes from the existing artifact states.
 *
 * Three things are kept apart on purpose: navigation (always allowed, so drafts can be read and edited), generation eligibility (what upstream
 * content must exist) and approval eligibility (what must already be approved).
 */
export type CreativeStepId = 'plan' | 'script' | 'localize' | 'storyboard' | 'direction';
export type CreativeStepState = 'locked' | 'not_started' | 'in_progress' | 'awaiting_review' | 'approved' | 'needs_revision' | 'failed' | 'not_applicable' | 'completed';

export interface CreativeArtifact { kind: string; state: string; lang_code?: string | null; current_version_id?: string | null }
export interface CreativeSettings { seconds?: number; scenes?: number | null; notes?: string; optionalLanguages?: string[] }
export interface CreativeInput {
  artifacts: CreativeArtifact[];
  languages: string[];
  settings?: { creative?: CreativeSettings };
  /** problems with the saved or default configuration (from the server's validation); empty when valid */
  configIssues?: string[];
}
export interface CreativeStep {
  id: CreativeStepId;
  label: string;
  state: CreativeStepState;
  done: boolean;
  /** always true: a step can be opened to read and edit what exists */
  navigable: true;
  generation: { eligible: boolean; reason?: string };
  approval: { eligible: boolean; reason?: string };
  /** the first thing keeping this step from being complete (shown to the person) */
  blocker?: string;
}
export interface CreativeStatus { steps: CreativeStep[]; completed: number; total: number; complete: boolean; blockers: string[]; optionalLanguages: string[] }

const BAD = ['needs_revision', 'rejected', 'failed'];
const label: Record<CreativeStepId, string> = { plan: 'Plan & Configuration', script: 'Script', localize: 'Languages', storyboard: 'Storyboard', direction: 'Animation Direction' };

function aggregate(states: string[]): CreativeStepState {
  if (!states.length) return 'not_started';
  if (states.some((s) => s === 'failed')) return 'failed';
  if (states.some((s) => BAD.includes(s))) return 'needs_revision';
  if (states.every((s) => s === 'approved')) return 'approved';
  if (states.some((s) => s === 'awaiting_review')) return 'awaiting_review';
  if (states.every((s) => s === 'not_started')) return 'not_started';
  return 'in_progress';
}

export function creativeStatus(input: CreativeInput): CreativeStatus {
  const by = (kind: string) => input.artifacts.filter((a) => a.kind === kind);
  const one = (kind: string) => by(kind)[0];
  const optional = (input.settings?.creative?.optionalLanguages ?? []).filter((l) => l !== input.languages[0]);
  const research = one('research');
  const researchOk = research?.state === 'approved';
  const script = one('script_base'), sb = one('storyboard'), dir = one('animation_direction');
  const langs = by('script_lang').filter((a) => !optional.includes(a.lang_code ?? ''));
  const has = (a?: CreativeArtifact) => !!a?.current_version_id;
  const hasWork = [script, sb, dir, ...by('script_lang')].some(has);
  const issues = input.configIssues ?? [];
  const saved = input.settings?.creative !== undefined || hasWork;

  const planState: CreativeStepState = !researchOk ? 'locked' : issues.length ? 'in_progress' : saved ? 'completed' : 'not_started';
  const stateOf = (arts: (CreativeArtifact | undefined)[], needResearch = true): CreativeStepState => (needResearch && !researchOk && !arts.some(has) ? 'locked' : aggregate(arts.filter(Boolean).map((a) => a!.state)));
  const scriptState = stateOf([script]);
  const langState = langs.length ? stateOf(langs, false) : 'not_applicable';
  const sbState = stateOf([sb], false);
  const dirState = stateOf([dir], false);
  const scriptOk = scriptState === 'approved';

  const steps: CreativeStep[] = [
    { id: 'plan', label: label.plan, state: planState, done: planState === 'completed', navigable: true,
      generation: { eligible: researchOk && !issues.length, ...(!researchOk ? { reason: 'Approve the topic first' } : issues.length ? { reason: issues[0] } : {}) },
      approval: { eligible: false, reason: 'Nothing to approve here: saving a valid configuration completes it' },
      ...(!researchOk ? { blocker: 'Approve the topic in Research Studio' } : issues.length ? { blocker: issues[0] } : !saved ? { blocker: 'Save the configuration (or generate, which saves it)' } : {}) },
    { id: 'script', label: label.script, state: scriptState, done: scriptState === 'approved', navigable: true,
      generation: { eligible: researchOk && !issues.length, ...(!researchOk ? { reason: 'Approve the topic first' } : {}) },
      approval: { eligible: researchOk && has(script), ...(!researchOk ? { reason: 'Approve the topic first' } : !has(script) ? { reason: 'Write or generate the script first' } : {}) },
      ...(scriptState !== 'approved' ? { blocker: !has(script) ? 'Write or generate the script' : 'Approve the script' } : {}) },
    { id: 'localize', label: label.localize, state: langState, done: langState === 'approved' || langState === 'not_applicable', navigable: true,
      generation: { eligible: scriptOk, ...(!scriptOk ? { reason: 'Approve the script first' } : {}) },
      approval: { eligible: scriptOk && langs.every(has), ...(!scriptOk ? { reason: 'Approve the script first' } : !langs.every(has) ? { reason: 'Create the language version(s) first' } : {}) },
      ...(langState !== 'approved' && langState !== 'not_applicable' ? { blocker: `Approve the required language version${langs.length === 1 ? '' : 's'}` } : {}) },
    { id: 'storyboard', label: label.storyboard, state: sbState, done: sbState === 'approved', navigable: true,
      generation: { eligible: has(script), ...(!has(script) ? { reason: 'Write or generate the script first' } : {}) },
      approval: { eligible: scriptOk && has(sb), ...(!scriptOk ? { reason: 'Approve the script first' } : !has(sb) ? { reason: 'Draft the storyboard first' } : {}) },
      ...(sbState !== 'approved' ? { blocker: !has(sb) ? 'Draft the storyboard' : 'Approve the storyboard' } : {}) },
    { id: 'direction', label: label.direction, state: dirState, done: dirState === 'approved', navigable: true,
      generation: { eligible: has(sb), ...(!has(sb) ? { reason: 'Draft the storyboard first' } : {}) },
      approval: { eligible: sbState === 'approved' && has(dir), ...(sbState !== 'approved' ? { reason: 'Approve the storyboard first' } : !has(dir) ? { reason: 'Plan the motion first (static scenes are planned without AI)' } : {}) },
      ...(dirState !== 'approved' ? { blocker: !has(dir) ? 'Plan the motion' : 'Approve the animation direction' } : {}) },
  ];
  const blockers = steps.filter((s) => !s.done && s.blocker).map((s) => `${s.label}: ${s.blocker}`);
  const completed = steps.filter((s) => s.done).length;
  return { steps, completed, total: steps.length, complete: blockers.length === 0, blockers, optionalLanguages: optional };
}
