import { test } from 'node:test';
import assert from 'node:assert/strict';
// The web pipeline is plain TypeScript; it is loaded by path so the server typecheck does not pull the web sources in.
const webPipeline = new URL('../../web/src/pipeline.ts', import.meta.url).href;
const { STEPS, analyze, partOfKind, stepOfPart, LEGACY_PARTS } = (await import(webPipeline)) as any;

const art = (kind: string, state: string, version: string | null = null) => ({ id: kind + state, project_id: 'p', kind, lang_code: null, format: null, scene_id: null, label: kind, state, current_version_id: version, last_error: null }) as never;
const all = (states: Record<string, string>) => Object.entries(states).map(([k, s]) => art(k, s, s === 'not_started' ? null : 'v'));

test('the stepper has the eight V3 steps in order', () => {
  assert.deepEqual(STEPS.map((s: any) => s.label), ['Research Studio', 'Script', 'Storyboard', 'Animation Direction', 'Visuals & Animation', 'Voice & captions', 'Compose & render', 'Publish']);
  assert.deepEqual(STEPS.map((s: any) => s.n), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('Storyboard and Visuals are separate; direction artifacts route to their own stage', () => {
  assert.equal(partOfKind('storyboard'), 'storyboard');
  assert.equal(partOfKind('animation_direction'), 'direction');
  assert.equal(partOfKind('scene_asset'), 'visuals');
  assert.notEqual(stepOfPart('storyboard'), stepOfPart('visuals'));
  assert.equal(LEGACY_PARTS['storyboard-visuals'], 'storyboard');
});

test('every mandatory artifact gates the next step', () => {
  const a = analyze(all({ research: 'approved', script_base: 'approved', script_lang: 'approved', storyboard: 'approved', animation_direction: 'not_started', scene_asset: 'not_started' }));
  const byId = Object.fromEntries(a.steps.map((s: any) => [s.step.id, s]));
  assert.equal(byId.storyboard.done, true);
  assert.equal(byId.direction.locked, false);
  assert.equal(byId.visuals.locked, true, 'visuals stay locked until the direction is approved');
  assert.equal(a.steps[a.current].step.id, 'direction');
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
  assert.equal(a.steps.find((s: any) => s.step.id === 'direction')!.attention, true);
  assert.equal(a.allDone, false);
});
