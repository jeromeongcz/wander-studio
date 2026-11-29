import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, ensureAnimationDirection, migrateProjectsToDirection, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { validateDirectionShape, directionReadiness, diffDirection, sceneFingerprints } from '../src/studios/animation-direction.ts';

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

import { PROFILES, PROFILE_RULES, deriveRequirements, effectiveProfile, sceneSummary } from '../src/studios/animation-direction.ts';

const full = (over: Record<string, unknown> = {}) => ({
  scene_id: 'A', mode: 'animated', characters: ['Mira', 'Fox'], environment: 'forest', objects: ['lantern'],
  interactions: [{ actor: 'Mira', action: 'lifts', target: 'lantern' }],
  beats: [{ start: 0, end: 2, actor: 'Mira', action: 'walks' }],
  expressions: [{ at: 1, actor: 'Mira', expression: 'surprised' }],
  gestures: [{ start: 1, end: 2, actor: 'Fox', gesture: 'ear flick' }],
  environment_motion: [{ element: 'leaves', motion: 'sway' }],
  prop_motion: [{ prop: 'lantern', motion: 'swing' }],
  physics: { gravity: true, wind: 0.3 },
  timing: { easing: 'ease_in_out' },
  layers: [{ name: 'sky', depth: 'background' }, { name: 'trees', depth: 'middle' }],
  joints: [{ name: 'torso', pivot_x: 0.5, pivot_y: 0.5 }, { name: 'arm', parent: 'torso', pivot_x: 0.6, pivot_y: 0.4, min_deg: -90, max_deg: 90 }],
  masks: ['face'], constraints: ['feet stay on ground'], body_language: 'wary', continuity: 'same lantern as scene 1',
  ...over,
});
const d3 = (scene: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({ schema: 3, mode: 'animated', profile: { intensity: 'medium', preset: 'full' }, scenes: [full(scene)], ...over });

test('schema 3 validates the complete plan and rejects each kind of bad input', () => {
  assert.ok(validateDirectionShape(d3()));
  for (const bad of [
    { profile: 'wild' }, { profile: 'static' }, // static profile on an animated scene
    { expressions: [{ at: -1, actor: 'a', expression: 'x' }] },
    { gestures: [{ start: 2, end: 1, actor: 'a', gesture: 'x' }] },
    { physics: { wind: 2 } }, { physics: { gravity: 'yes' } },
    { layers: [{ name: 'sky', depth: 'sideways' }] },
    { joints: [{ name: 'a', pivot_x: 2, pivot_y: 0 }] },
    { joints: [{ name: 'a', pivot_x: 0.5, pivot_y: 0.5, min_deg: 50, max_deg: -50 }] },
  ]) assert.throws(() => validateDirectionShape(d3(bad)), `${JSON.stringify(bad)}`);
  assert.throws(() => validateDirectionShape(d3({}, { profile: { intensity: 'medium', preset: 'huge' } })));
  assert.ok(validateDirectionShape({ schema: 1, mode: 'static', scenes: [] }), 'schema 1 still valid');
});

test('profiles are fixed rules, independent of any AI setting', () => {
  assert.deepEqual([...PROFILES], ['static', 'subtle', 'natural', 'cinematic', 'full', 'custom']);
  assert.equal(PROFILE_RULES.static.animated, false);
  assert.equal(PROFILE_RULES.full.physics, true);
  const dir = validateDirectionShape(d3({ profile: 'subtle' }));
  assert.equal(effectiveProfile(dir.scenes[0], dir), 'subtle', 'a scene override wins');
  const noOverride = validateDirectionShape(d3({ profile: undefined }));
  assert.equal(effectiveProfile(noOverride.scenes[0], noOverride), 'full', 'else the project preset');
  const bare = validateDirectionShape({ schema: 2, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated' }] });
  assert.equal(effectiveProfile(bare.scenes[0], bare), 'natural');
});

test('requirements are derived from the plan with fixed rules and no duplicates', () => {
  const dir = validateDirectionShape(d3());
  const r = deriveRequirements(dir.scenes[0], 'full');
  const has = (type: string, name: string) => r.some((x) => x.type === type && x.name === name);
  assert.ok(has('artwork', 'forest') && has('artwork', 'Mira') && has('artwork', 'lantern') && has('artwork', 'sky') && has('artwork', 'trees'));
  assert.ok(has('rig', 'Mira rig') && has('rig', 'Fox rig'));
  assert.ok(has('motion', 'Mira motion') && has('motion', 'Fox motion') && has('motion', 'leaves motion') && has('motion', 'lantern motion'));
  assert.equal(r.filter((x) => x.type === 'motion' && x.name === 'Mira motion').length, 1, 'one track per actor');
  // a still scene, or the Static profile, needs artwork only
  assert.ok(deriveRequirements(dir.scenes[0], 'static').every((x) => x.type === 'artwork'));
  assert.ok(deriveRequirements({ ...dir.scenes[0], mode: 'static' }, 'full').every((x) => x.type === 'artwork'));
  // profiles that do not use environment motion leave it out
  assert.ok(deriveRequirements(dir.scenes[0], 'cinematic').some((x) => x.name === 'leaves motion'), 'environment motion is planned under cinematic');
  assert.ok(sceneSummary(dir.scenes[0], dir).includes('Subtle') === false && sceneSummary(dir.scenes[0], dir).includes('Full animation'));
});

test('readiness: profile conflicts, bad joint parents, unlisted requirements', () => {
  const ids = ['A'];
  const conflict = validateDirectionShape({ schema: 3, mode: 'animated', profile: { intensity: 'medium', preset: 'static' }, scenes: [{ scene_id: 'A', mode: 'animated' }] });
  assert.ok(directionReadiness(conflict, ids).errors.some((e) => e.includes('profile')));
  const orphan = validateDirectionShape(d3({ joints: [{ name: 'arm', parent: 'ghost', pivot_x: 0.5, pivot_y: 0.5 }] }));
  assert.ok(directionReadiness(orphan, ids).errors.some((e) => e.includes('unknown parent')));
  const unlisted = directionReadiness(validateDirectionShape(d3()), ids);
  assert.equal(unlisted.errors.length, 0);
  assert.ok(unlisted.warnings.some((w) => w.includes('Derive requirements')));
  const listed = validateDirectionShape(d3({ asset_requirements: deriveRequirements(validateDirectionShape(d3()).scenes[0], 'full') }));
  assert.ok(!directionReadiness(listed, ids).warnings.some((w) => w.includes('Derive requirements')));
  const physics = directionReadiness(validateDirectionShape(d3({ profile: 'natural' })), ids);
  assert.ok(physics.warnings.some((w) => w.includes('physics')));
});

test('selective impact covers the new fields; fingerprints recorded before schema 3 stay valid', () => {
  const a = validateDirectionShape(d3());
  const motionOnly = validateDirectionShape(d3({ gestures: [{ start: 1, end: 2, actor: 'Fox', gesture: 'tail wag' }] }));
  const art = validateDirectionShape(d3({ layers: [{ name: 'sky', depth: 'foreground' }] }));
  const m = diffDirection(a, motionOnly);
  assert.deepEqual(m.map((x) => [x.artwork, x.motion]), [[false, true]]);
  assert.deepEqual(diffDirection(a, art).map((x) => [x.artwork, x.motion]), [[true, false]]);
  assert.deepEqual(diffDirection(a, validateDirectionShape(d3({ continuity: 'changed' }))).map((x) => [x.artwork, x.motion]), [[false, true]]);
  // a plan that uses no schema-3 fields hashes exactly as before
  const old = validateDirectionShape({ schema: 2, mode: 'animated', profile: { intensity: 'medium' }, scenes: [{ scene_id: 'A', mode: 'animated', characters: ['Mira'], environment: 'forest', camera: { movement: 'zoom' } }] });
  const upgraded = validateDirectionShape({ ...old, schema: 3 });
  assert.deepEqual(sceneFingerprints(old, 'A'), sceneFingerprints(upgraded, 'A'));
});

test('derivation ignores blank rows (an empty actor never becomes a requirement called "motion")', () => {
  const dir = validateDirectionShape(d3({ interactions: [{ actor: '', action: '' }], gestures: [{ start: 0, end: 1, actor: ' ', gesture: 'x' }], environment_motion: [{ element: '', motion: 'sway' }], prop_motion: [{ prop: '', motion: 'x' }], characters: ['', 'Mira'] }));
  const names = deriveRequirements(dir.scenes[0], 'full').map((r) => r.name);
  assert.ok(names.every((n) => n.trim() && n !== 'motion' && n !== 'rig'), JSON.stringify(names));
  assert.ok(names.includes('Mira rig') && names.includes('Mira motion'), 'Mira has a beat in this scene, so a motion track is planned from it');
});
