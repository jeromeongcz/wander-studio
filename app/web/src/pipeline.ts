import type { Artifact, State } from './types';

/** The six steps a video moves through (Creative Studio holds Script, Storyboard and Animation Direction). Each step groups the existing production stages (parts). */
export interface Step {
  id: string;
  n: number;
  label: string;
  short: string;
  blurb: string;
  /** what the person does here, used for "next up" text */
  action: string;
  parts: { id: string; label: string; kinds: string[] }[];
}

export const STEPS: Step[] = [
  { id: 'topic', n: 1, label: 'Research Studio', short: 'Search and approve a topic', blurb: 'Search a topic, approve it, then start a video from it.', action: 'Approve your topic', parts: [{ id: 'research', label: 'Topic & research', kinds: ['research'] }] },
  { id: 'creative', n: 2, label: 'Creative Studio', short: 'Script, storyboard and motion plan', blurb: 'Plan the whole video in one place: script, storyboard and animation direction share the same scenes. This step only plans; pictures and animation are made in Visuals & Animation.', action: 'Approve the creative plan', parts: [{ id: 'creative', label: 'Plan', kinds: [] }, { id: 'script', label: 'Script', kinds: ['script_base'] }, { id: 'localize', label: 'Languages', kinds: ['script_lang'] }, { id: 'storyboard', label: 'Storyboard', kinds: ['storyboard'] }, { id: 'direction', label: 'Animation Direction', kinds: ['animation_direction'] }] },
  { id: 'visuals', n: 3, label: 'Visuals & Animation', short: 'Make the scenes', blurb: 'Give every scene its approved still or animated visual.', action: 'Approve every scene', parts: [{ id: 'visuals', label: 'Visuals & Animation', kinds: ['scene_asset'] }] },
  { id: 'voice', n: 4, label: 'Voice & captions', short: 'Narration and timing', blurb: 'Record or generate the narration, then check caption timing against the approved script.', action: 'Approve voice and captions', parts: [{ id: 'audio', label: 'Voice & audio', kinds: ['audio'] }, { id: 'captions', label: 'Captions', kinds: ['caption'] }] },
  { id: 'render', n: 5, label: 'Compose & render', short: 'Build the video', blurb: 'Assemble scenes, voice and captions, render, and watch the result.', action: 'Render and approve the video', parts: [{ id: 'compose', label: 'Compose & render', kinds: ['composition', 'final_render'] }] },
  { id: 'publish', n: 6, label: 'Publish', short: 'Export the package', blurb: 'Export captions and the publishing package. Nothing is uploaded for you.', action: 'Export and publish', parts: [{ id: 'publish', label: 'Export package', kinds: ['subtitle_export'] }] },
];

export type Agg = State | 'none';
export const aggregate = (arts: Artifact[]): Agg => {
  if (!arts.length) return 'none';
  if (arts.some((a) => a.state === 'needs_revision' || a.state === 'rejected' || a.state === 'failed')) return 'needs_revision';
  if (arts.every((a) => a.state === 'approved')) return 'approved';
  if (arts.some((a) => a.state === 'awaiting_review')) return 'awaiting_review';
  if (arts.every((a) => a.state === 'not_started')) return 'not_started';
  return 'in_progress';
};

export interface StepInfo {
  step: Step;
  agg: Agg;
  done: boolean;
  locked: boolean;
  attention: boolean; // something needs revision or failed
  waiting: boolean; // something is awaiting the person's review
  artifacts: Artifact[];
}

/** Steps unlock in order: a step opens once the one before it is fully approved. Earlier steps stay reachable. */
export function analyze(arts: Artifact[], opts: { optionalLanguages?: string[] } = {}): { steps: StepInfo[]; current: number; allDone: boolean } {
  const optional = opts.optionalLanguages ?? [];
  const steps: StepInfo[] = [];
  let open = true;
  for (const step of STEPS) {
    const kinds = step.parts.flatMap((p) => p.kinds);
    // a language marked optional in the Creative Studio configuration does not hold up the step
    const mine = arts.filter((a) => kinds.includes(a.kind) && !(a.kind === 'script_lang' && optional.includes(a.lang_code ?? '')));
    const agg = aggregate(mine);
    const done = agg === 'approved';
    steps.push({ step, agg, done, locked: !open, attention: mine.some((a) => ['needs_revision', 'rejected', 'failed'].includes(a.state)), waiting: mine.some((a) => a.state === 'awaiting_review'), artifacts: mine });
    // Projects made before Animation Direction existed may already have scene work. Their approvals are kept, so that
    // work stays reachable; approving the direction is still needed before new scene work can be approved.
    const legacyWork = step.id === 'creative' && arts.some((a) => a.kind === 'scene_asset' && a.current_version_id);
    if (!done && !legacyWork) open = false;
  }
  const firstUndone = steps.findIndex((s) => !s.done);
  return { steps, current: firstUndone === -1 ? steps.length - 1 : firstUndone, allDone: firstUndone === -1 };
}

export const stepOfPart = (partId: string) => STEPS.findIndex((s) => s.parts.some((p) => p.id === partId));

/** Routes from before the eight-step workflow still open the right place (the old "Storyboard & visuals" step used these ids). */
export const LEGACY_PARTS: Record<string, string> = { 'storyboard-visuals': 'storyboard', 'animation-direction': 'direction' };

/** Step ids from the eight-step layout (used by `#/projects/<step>` links) now open the step that holds them. */
export const STEP_ALIASES: Record<string, string> = { script: 'creative', storyboard: 'creative', direction: 'creative' };

/** The real stages of a step (the Creative Studio "Plan" part has no artifacts of its own). */
export const stagesOf = (step: Step) => step.parts.filter((p) => p.kinds.length);

/** The stage page (route id) that shows an artifact of this kind. */
export const partOfKind = (kind: string) => STEPS.flatMap((s) => s.parts).find((p) => p.kinds.includes(kind))?.id ?? 'overview';
