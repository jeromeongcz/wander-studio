import { test } from 'node:test';
import assert from 'node:assert/strict';
// The web pipeline is plain TypeScript; it is loaded by path so the server typecheck does not pull the web sources in.
const webPipeline = new URL('../../web/src/pipeline.ts', import.meta.url).href;
const { STEPS, STEP_ALIASES, analyze, partOfKind, stepOfPart, LEGACY_PARTS } = (await import(webPipeline)) as any;

const art = (kind: string, state: string, version: string | null = null) => ({ id: kind + state, project_id: 'p', kind, lang_code: null, format: null, scene_id: null, label: kind, state, current_version_id: version, last_error: null }) as never;
const all = (states: Record<string, string>) => Object.entries(states).map(([k, s]) => art(k, s, s === 'not_started' ? null : 'v'));

test('the stepper has the six steps in order, with Script, Storyboard and Animation Direction inside Creative Studio', () => {
  assert.deepEqual(STEPS.map((s: any) => s.label), ['Research Studio', 'Creative Studio', 'Visuals & Animation', 'Voice & captions', 'Compose & render', 'Publish']);
  assert.deepEqual(STEPS.map((s: any) => s.n), [1, 2, 3, 4, 5, 6]);
  const creative = STEPS.find((s: any) => s.id === 'creative')!;
  assert.deepEqual(creative.parts.map((p: any) => p.id), ['creative', 'script', 'localize', 'storyboard', 'direction']);
  assert.deepEqual(creative.parts.find((p: any) => p.id === 'creative')!.kinds, [], 'the Plan part has no artifacts of its own');
});

test('links from the eight-step layout still land on the right place', () => {
  for (const id of ['script', 'storyboard', 'direction']) assert.equal(STEP_ALIASES[id], 'creative');
  assert.equal(LEGACY_PARTS['animation-direction'], 'direction');
  for (const part of ['script', 'localize', 'storyboard', 'direction']) assert.equal(STEPS[stepOfPart(part)].id, 'creative', `${part} is a Creative Studio substep`);
});

test('Storyboard and Visuals are separate steps; direction artifacts route to their own stage', () => {
  assert.equal(partOfKind('storyboard'), 'storyboard');
  assert.equal(partOfKind('animation_direction'), 'direction');
  assert.equal(partOfKind('scene_asset'), 'visuals');
  assert.notEqual(stepOfPart('storyboard'), stepOfPart('visuals'));
  assert.equal(LEGACY_PARTS['storyboard-visuals'], 'storyboard');
});

test('every mandatory artifact gates the next step', () => {
  const a = analyze(all({ research: 'approved', script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'not_started', scene_asset: 'not_started' }));
  const byId = Object.fromEntries(a.steps.map((s: any) => [s.step.id, s]));
  assert.equal(byId.creative.done, false, 'Creative Studio is done only when the direction is approved too');
  assert.equal(byId.creative.locked, false);
  assert.equal(byId.visuals.locked, true, 'visuals stay locked until the whole creative plan is approved');
  assert.equal(a.steps[a.current].step.id, 'creative');
});

test('approving the direction (static or animated) opens Visuals', () => {
  const a = analyze(all({ research: 'approved', script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'approved', scene_asset: 'in_progress' }));
  assert.equal(a.steps.find((s: any) => s.step.id === 'visuals')!.locked, false);
});

test('legacy projects keep reachable scene work without the direction being approved', () => {
  const legacy = analyze(all({ research: 'approved', script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'not_started', scene_asset: 'approved' }));
  assert.equal(legacy.steps.find((s: any) => s.step.id === 'visuals')!.locked, false);
  assert.equal(legacy.steps.find((s: any) => s.step.id === 'visuals')!.done, true);
  const fresh = analyze(all({ research: 'approved', script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'not_started', scene_asset: 'not_started' }));
  assert.equal(fresh.steps.find((s: any) => s.step.id === 'visuals')!.locked, true);
});

test('a changed direction marks it, and the next steps follow, as needing attention', () => {
  const a = analyze(all({ research: 'approved', script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'needs_revision', scene_asset: 'needs_revision' }));
  assert.equal(a.steps.find((s: any) => s.step.id === 'creative')!.attention, true);
  assert.equal(a.allDone, false);
});

test('a language marked optional in the Creative Studio configuration does not hold up the Creative Studio step', () => {
  const langs = [Object.assign(art('script_lang', 'approved', 'v') as object, { lang_code: 'en' }), Object.assign(art('script_lang', 'in_progress', 'v') as object, { lang_code: 'tl' })];
  const rest = all({ research: 'approved', script_base: 'approved', storyboard: 'approved', animation_direction: 'approved' });
  const arts: any[] = [...rest, ...langs];
  assert.equal(analyze(arts).steps.find((s: any) => s.step.id === 'creative')!.done, false, 'required by default');
  const a = analyze(arts, { optionalLanguages: ['tl'] });
  assert.equal(a.steps.find((s: any) => s.step.id === 'creative')!.done, true);
  assert.equal(a.steps.find((s: any) => s.step.id === 'visuals')!.locked, false);
});
