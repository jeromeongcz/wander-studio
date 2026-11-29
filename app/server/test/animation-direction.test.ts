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
  assert.equal(r.warnings.length, 2); // scene b has no direction; scene a has no choreography beats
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

const D2 = (over: Record<string, unknown> = {}, scene: Record<string, unknown> = {}) => ({
  schema: 2, mode: 'animated', profile: { intensity: 'medium' },
  scenes: [{ scene_id: 'A', mode: 'animated', characters: ['Mira'], environment: 'forest', objects: ['lantern'], interactions: [{ actor: 'Mira', action: 'lifts', target: 'lantern' }], camera: { movement: 'zoom' }, beats: [{ start: 0, end: 2, actor: 'Mira', action: 'lifts the lantern' }], asset_requirements: [{ type: 'artwork', name: 'Mira' }, { type: 'motion', name: 'lift' }], ...scene }, { scene_id: 'B', mode: 'static' }],
  ...over,
});

test('schema 2 validates structured fields and still accepts schema 1', () => {
  assert.ok(validateDirectionShape(D2()));
  assert.ok(validateDirectionShape({ schema: 1, mode: 'static', scenes: [] }));
  assert.throws(() => validateDirectionShape(D2({}, { camera: { movement: 'teleport' } })));
  assert.throws(() => validateDirectionShape(D2({}, { beats: [{ start: 2, end: 1, actor: 'a', action: 'b' }] })));
  assert.throws(() => validateDirectionShape(D2({}, { asset_requirements: [{ type: 'sound', name: 'x' }] })));
  assert.throws(() => validateDirectionShape(D2({ profile: { intensity: 'wild' } })));
  const r = directionReadiness(validateDirectionShape(D2({}, { characters: ['Mira'], beats: [{ start: 0, end: 1, actor: 'Ghost', action: 'x' }] })), ['A', 'B']);
  assert.ok(r.warnings.some((w) => w.includes('Ghost')));
});

test('selective impact: motion edits keep artwork, artwork edits do not touch other scenes', async () => {
  const { engine, p } = setup();
  const studio = new Studio(engine, {});
  const a = addScene(engine, p, 'A', { sceneId: 'A' }).assetArtifactId;
  const b = addScene(engine, p, 'B', { sceneId: 'B' }).assetArtifactId;
  const dir = one(engine, p, 'animation_direction');
  engine.db.prepare("UPDATE artifacts SET state = 'approved' WHERE id IN (?,?)").run(a, b);
  studio.save(dir.id, D2());
  assert.equal(engine.get(a).state, 'approved', 'first version invalidates nothing');
  // motion only: scene A revised, with a motion-only note; scene B untouched
  const motion = studio.directionImpact(dir.id, D2({}, { camera: { movement: 'pan' } }));
  assert.deepEqual(motion.map((m) => [m.scene_id, m.artwork, m.motion, m.approved_asset_affected]), [['A', false, true, true]]);
  studio.save(dir.id, D2({}, { camera: { movement: 'pan' } }), { reopen: true });
  assert.equal(engine.get(a).state, 'needs_revision');
  assert.equal(engine.get(b).state, 'approved');
  // artwork change
  const art = studio.directionImpact(dir.id, D2({}, { camera: { movement: 'pan' }, environment: 'cave' }));
  assert.deepEqual(art.map((m) => [m.scene_id, m.artwork]), [['A', true]]);
  // notes only: no impact; profile change affects animated scenes only
  assert.deepEqual(studio.directionImpact(dir.id, D2({}, { camera: { movement: 'pan' }, notes: 'x' })).map((m) => [m.artwork, m.motion]), [[false, false]]);
  const prof = studio.directionImpact(dir.id, D2({ profile: { intensity: 'strong' } }, { camera: { movement: 'pan' } }));
  assert.deepEqual(prof.map((m) => m.scene_id), ['A']);
});

test('compositions depending on a changed scene are revised, unaffected approvals are kept', () => {
  const { engine, p } = setup();
  const studio = new Studio(engine, {});
  const a = addScene(engine, p, 'A', { sceneId: 'A' }).assetArtifactId;
  const comp = one(engine, p, 'composition');
  const script = one(engine, p, 'script_base');
  const dir = one(engine, p, 'animation_direction');
  studio.save(dir.id, D2());
  engine.db.prepare("UPDATE artifacts SET state = 'approved' WHERE id IN (?,?,?)").run(a, comp.id, script.id);
  studio.save(dir.id, D2({}, { environment: 'cave' }));
  assert.equal(engine.get(a).state, 'needs_revision');
  assert.equal(engine.get(comp.id).state, 'needs_revision');
  assert.equal(engine.get(script.id).state, 'approved');
});
