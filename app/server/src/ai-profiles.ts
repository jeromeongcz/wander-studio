// Workflow AI profiles (AI-DEF-04). A profile is only a starting point for REASONING EFFORT per stage; models are never invented:
// which model a stage uses is the person's explicit choice, else the provider's own selected model. Only providers that accept
// a reasoning level receive it (Claude Code does, through --effort; the others ignore it and the settings say so).
//   economy:  the lowest effort everywhere: quickest and uses the least of a plan or quota.
//   balanced: no effort is sent, so each provider uses its own default. This is the initial default and changes nothing.
//   quality:  a high effort where the output matters most (the plans, the script, the artwork and motion), research left at the default.
//   custom:   nothing preset; only what is set per stage.
export const PROFILE_INFO: Record<string, { label: string; summary: string }> = {
  economy: { label: 'Economy', summary: 'Lowest reasoning effort for every stage. Fastest and lightest on your plan or quota; plans and drafts may need more edits.' },
  balanced: { label: 'Balanced', summary: 'Each provider’s own default effort. The starting point; nothing extra is sent.' },
  quality: { label: 'Quality', summary: 'High reasoning effort for the script, animation direction, motion correction and animated artwork. Slower and uses more of a plan or quota.' },
  custom: { label: 'Custom', summary: 'No preset. Only the effort you set per stage is used.' },
};
const QUALITY_STAGES = new Set(['script', 'direction', 'motion', 'animation', 'storyboard']);
export function profileReasoning(profile: string | undefined, stage: string): string | undefined {
  if (profile === 'economy') return 'low';
  if (profile === 'quality') return QUALITY_STAGES.has(stage) ? 'high' : undefined;
  return undefined;
}
export function profileRecommendation(profile: string, stage: string): { reasoning: string | null; why: string } {
  const r = profileReasoning(profile, stage) ?? null;
  const why = profile === 'economy' ? 'Lowest effort to save time and quota.' : profile === 'quality' ? (r ? 'The output of this stage shapes everything after it, so it gets high effort.' : 'Left at the provider default: more effort here costs time without a clear gain.') : profile === 'balanced' ? 'Provider default.' : 'Set by you.';
  return { reasoning: r, why };
}
