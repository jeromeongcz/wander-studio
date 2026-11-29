import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, ensureAnimationDirection, migrateProjectsToDirection, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { validateDirectionShape, directionReadiness } from '../src/studios/animation-direction.ts';

const setup = () => {
  const engine = new Engine(openDb());
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  return { engine, p };
};
const one = (e: Engine, p: string, kind: string) => e.list(p, { kind: kind as never })[0];

test('new projects get an Animation Direction between storyboard and scene assets', () => {
  const { engine, p } = setup();
  const dir = one(engine, p, 'animation_direction');
  const sb = one(engine, p, 'storyboard');
  assert.ok(dir);
  assert.deepEqual(engine.upstreamDirect(dir.id).map((a) => a.id), [sb.id]);
  const { assetArtifactId } = addScene(engine, p, 'Scene 1');
  assert.ok(engine.upstreamDirect(assetArtifactId).some((a) => a.id === dir.id));
});

test('migration is idempotent and keeps approved work untouched', () => {
  const { engine, p } = setup();
  const { assetArtifactId } = addScene(engine, p, 'Old scene');
  // simulate a legacy project: drop the direction artifact and approve a scene asset
  engine.db.prepare("DELETE FROM artifacts WHERE kind = 'animation_direction'").run();
  engine.db.prepare("UPDATE artifacts SET state = 'approved' WHERE id = ?").run(assetArtifactId);
  assert.equal(migrateProjectsToDirection(engine), 1);
  assert.equal(migrateProjectsToDirection(engine), 0);
  assert.equal(engine.get(assetArtifactId).state, 'approved');
  const dir = one(engine, p, 'animation_direction');
  assert.equal(dir.state, 'not_started');
  // first save of the direction must not revoke the approved scene asset
  const r = engine.saveVersion(dir.id, { schema: 1, mode: 'static', scenes: [] });
  assert.deepEqual(r.invalidated, []);
  assert.equal(engine.get(assetArtifactId).state, 'approved');
  assert.equal(ensureAnimationDirection(engine, p), dir.id);
});

test('changing an approved direction invalidates only its dependents', () => {
  const { engine, p } = setup();
  const { assetArtifactId } = addScene(engine, p, 'S');
  const dir = one(engine, p, 'animation_direction');
  const script = one(engine, p, 'script_base');
  engine.db.prepare("UPDATE artifacts SET state = 'approved' WHERE id IN (?,?)").run(assetArtifactId, script.id);
  engine.saveVersion(dir.id, { schema: 1, mode: 'static', scenes: [] });
  engine.saveVersion(dir.id, { schema: 1, mode: 'animated', scenes: [{ scene_id: 'x', mode: 'animated' }] }, { reopen: true });
  assert.equal(engine.get(assetArtifactId).state, 'needs_revision');
  assert.equal(engine.get(script.id).state, 'approved');
});

test('only the user approves a direction', () => {
  const { engine, p } = setup();
  const dir = one(engine, p, 'animation_direction');
  assert.throws(() => engine.approve(dir.id, { actor: 'ai' }), /explicit user action/);
});

test('shape and readiness', () => {
  assert.throws(() => validateDirectionShape({ schema: 1, mode: 'static', scenes: [{ scene_id: 'a', mode: 'animated' }] }));
  assert.throws(() => validateDirectionShape({ schema: 1, mode: 'x', scenes: [] }));
  const animatedNone = validateDirectionShape({ schema: 1, mode: 'animated', scenes: [{ scene_id: 'a', mode: 'static' }] });
  assert.equal(directionReadiness(animatedNone, ['a']).errors.length, 1);
  const ok = validateDirectionShape({ schema: 1, mode: 'animated', scenes: [{ scene_id: 'a', mode: 'animated' }] });
  const r = directionReadiness(ok, ['a', 'b']);
  assert.equal(r.errors.length, 0);
  assert.equal(r.warnings.length, 1);
  assert.equal(directionReadiness(validateDirectionShape({ schema: 1, mode: 'static', scenes: [] }), ['a']).errors.length, 0);
  assert.equal(directionReadiness(ok, []).errors.length, 1);
});

test('Studio saves and submits a static direction (explicit static bypass)', async () => {
  const { engine, p } = setup();
  const studio = new Studio(engine, {});
  const dir = one(engine, p, 'animation_direction');
  studio.save(dir.id, { schema: 1, mode: 'static', scenes: [] });
  await studio.submit(dir.id);
  assert.equal(engine.get(dir.id).state, 'awaiting_review');
});
