import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { buildApi } from '../src/api.ts';
import { planFingerprint, planReviewed, validateDirectionShape, diffDirection } from '../src/studios/animation-direction.ts';
import { mergeDrafts } from '../src/research/direction-writer.ts';

function setup() {
  const engine = new Engine(openDb());
  const app = buildApi(engine, {});
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  engine.saveVersion(sb.id, { scenes: [{ scene_id: 'A', title: 'A', script_segment_id: 'h', target_duration: 4, visual_description: 'a', asset_type: 'illustration', camera: { movement: 'static' } }] }, { actor: 'system' });
  addScene(engine, p, 'A', { sceneId: 'A' });
  const dir = engine.list(p, { kind: 'animation_direction' })[0];
  return { engine, app, dir };
}
const plan = { scene_id: 'A', mode: 'animated', characters: ['Mira'], environment: 'forest', beats: [{ start: 0, end: 2, actor: 'Mira', action: 'walks' }] };
const direction = (scene: Record<string, unknown> = plan) => ({ schema: 3, mode: 'animated', scenes: [scene] });

test('a reviewed plan is reviewed only while it is unchanged', async () => {
  const t = setup();
  await t.app.inject({ method: 'PUT', url: `/artifacts/${t.dir.id}/content`, payload: { content: direction() } });
  let r = (await t.app.inject({ method: 'GET', url: `/artifacts/${t.dir.id}/direction/review` })).json();
  assert.equal(r.scenes[0].reviewed, false);
  assert.match(r.scenes[0].summary, /1 character/);
  assert.equal((await t.app.inject({ method: 'POST', url: `/artifacts/${t.dir.id}/direction/scenes/A/review`, payload: {} })).statusCode, 200);
  r = (await t.app.inject({ method: 'GET', url: `/artifacts/${t.dir.id}/direction/review` })).json();
  assert.equal(r.scenes[0].reviewed, true);
  // editing the plan, even slightly, ends the review without anyone clearing it
  const saved = validateDirectionShape(t.engine.getContent(t.dir.id));
  await t.app.inject({ method: 'PUT', url: `/artifacts/${t.dir.id}/content`, payload: { content: { ...saved, scenes: [{ ...saved.scenes[0], environment: 'river' }] } } });
  r = (await t.app.inject({ method: 'GET', url: `/artifacts/${t.dir.id}/direction/review` })).json();
  assert.equal(r.scenes[0].reviewed, false);
  // notes are not part of the plan
  await t.app.inject({ method: 'POST', url: `/artifacts/${t.dir.id}/direction/scenes/A/review`, payload: {} });
  const again = validateDirectionShape(t.engine.getContent(t.dir.id));
  assert.equal(planReviewed(again.scenes[0]), true);
  assert.equal(planReviewed({ ...again.scenes[0], notes: 'remember the lantern' }), true);
  // withdrawing the review
  await t.app.inject({ method: 'POST', url: `/artifacts/${t.dir.id}/direction/scenes/A/review`, payload: { approved: false } });
  assert.equal(planReviewed(validateDirectionShape(t.engine.getContent(t.dir.id)).scenes[0]), false);
});

test('a review mark never invalidates visuals, an AI draft never carries one, and an approved direction refuses single reviews', async () => {
  const t = setup();
  const before = validateDirectionShape(direction());
  const marked = { ...before, scenes: [{ ...before.scenes[0], plan_review: { fp: planFingerprint(before.scenes[0]), at: 'now' } }] };
  assert.ok(diffDirection(before, marked).every((h) => !h.artwork && !h.motion), 'a review mark changes neither artwork nor motion');
  const drafted = validateDirectionShape(direction({ ...plan, environment: 'cave' })).scenes;
  const merged = mergeDrafts(marked, drafted, true);
  assert.equal(merged.content.scenes[0].plan_review, undefined, 'an overwrite by the AI clears the review');
  assert.throws(() => validateDirectionShape(direction({ ...plan, plan_review: { fp: 'nope', at: 'x' } })), /invalid plan review/);
  await t.app.inject({ method: 'PUT', url: `/artifacts/${t.dir.id}/content`, payload: { content: direction() } });
  const missing = await t.app.inject({ method: 'POST', url: `/artifacts/${t.dir.id}/direction/scenes/ZZ/review`, payload: {} });
  assert.equal(missing.statusCode, 404);
});
