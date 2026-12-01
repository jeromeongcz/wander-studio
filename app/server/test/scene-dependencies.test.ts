import './isolate-root.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene, migrateProjectsToDirection } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { sceneStatus, artifactImpact, backfillSceneBasis, recordBasis } from '../src/scene-status.ts';
import { sceneFingerprints } from '../src/studios/animation-direction.ts';

const dirOf = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  schema: 2, mode: 'animated', profile: { intensity: 'medium' },
  scenes: [{ scene_id: 'A', mode: 'animated', characters: ['Mira'], environment: 'forest', camera: { movement: 'zoom' }, beats: [{ start: 0, end: 2, actor: 'Mira', action: 'lifts' }], ...over }, { scene_id: 'B', mode: 'static', ...extra }],
});
const scene = (id: string, text = 'a forest') => ({ scene_id: id, title: id, script_segment_id: 'h', target_duration: 4, visual_description: text, asset_type: 'illustration', camera: { movement: 'static' } });

function setup() {
  const engine = new Engine(openDb());
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const studio = new Studio(engine, {});
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  engine.saveVersion(sb.id, { scenes: [scene('A'), scene('B')] }, { actor: 'system' });
  const a = addScene(engine, p, 'A', { sceneId: 'A' }).assetArtifactId;
  const b = addScene(engine, p, 'B', { sceneId: 'B' }).assetArtifactId;
  const dir = engine.list(p, { kind: 'animation_direction' })[0];
  return { engine, studio, p, sb, a, b, dir };
}
/** Approve a scene asset the way the person does (engine approval needs every upstream approved). */
function approveScene(s: ReturnType<typeof setup>, id: string) {
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id IN (?,?)").run(s.sb.id, s.dir.id);
  s.engine.saveVersion(id, { file: 'x.png' }, { actor: 'system' });
  s.engine.submitForReview(id);
  s.studio.approve(id);
}

test('fingerprints split artwork from motion', () => {
  const a = sceneFingerprints(dirOf() as never, 'A');
  const motion = sceneFingerprints(dirOf({ camera: { movement: 'pan' } }) as never, 'A');
  const art = sceneFingerprints(dirOf({ environment: 'cave' }) as never, 'A');
  assert.equal(a.artwork, motion.artwork);
  assert.notEqual(a.motion, motion.motion);
  assert.notEqual(a.artwork, art.artwork);
  assert.equal(a.motion, art.motion);
});

test('approving a scene records its basis and it starts in step with its plan', () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  approveScene(s, s.a);
  const [A, B] = sceneStatus(s.engine, s.p);
  assert.equal(A.basis_recorded, true);
  assert.deepEqual(A.stale, []);
  assert.equal(A.direction, 'animated');
  assert.equal(B.direction, 'static');
  assert.equal(B.basis_recorded, false);
});

test('stale reasons are precise: motion-only keeps artwork; storyboard and artwork changes are named', () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  approveScene(s, s.a);
  s.studio.save(s.dir.id, dirOf({ camera: { movement: 'pan' } }), { reopen: true });
  let [A] = sceneStatus(s.engine, s.p);
  assert.deepEqual(A.stale, ['The planned motion changed']);
  assert.equal(A.artwork_kept, true);
  s.studio.save(s.dir.id, dirOf({ camera: { movement: 'pan' }, environment: 'cave' }), { reopen: true });
  [A] = sceneStatus(s.engine, s.p);
  assert.equal(A.artwork_kept, false);
  assert.ok(A.stale.some((x) => x.includes('characters, environment')));
  // reverting the plan puts the scene back in step with what it was approved against
  s.studio.save(s.dir.id, dirOf(), { reopen: true });
  assert.deepEqual(sceneStatus(s.engine, s.p)[0].stale, []);
  // a storyboard picture change is named too (camera changes are not)
  s.engine.saveVersion(s.sb.id, { scenes: [{ ...scene('A'), camera: { movement: 'pan' } }, scene('B')] }, { actor: 'system', reopen: true });
  assert.deepEqual(sceneStatus(s.engine, s.p)[0].stale, []);
  s.engine.saveVersion(s.sb.id, { scenes: [scene('A', 'a cave at night'), scene('B')] }, { actor: 'system', reopen: true });
  assert.deepEqual(sceneStatus(s.engine, s.p)[0].stale, ['The storyboard scene changed since this visual was approved']);
});

test('legacy approvals are kept and backfilled once; a later plan is reported without revoking approval', () => {
  const s = setup();
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(s.a);
  assert.equal(backfillSceneBasis(s.engine), 1);
  assert.equal(backfillSceneBasis(s.engine), 0);
  s.studio.save(s.dir.id, dirOf()); // first direction ever: invalidates nothing
  assert.equal(s.engine.get(s.a).state, 'approved');
  const [A] = sceneStatus(s.engine, s.p);
  assert.equal(A.state, 'approved');
  assert.ok(A.stale.length > 0, 'reported as differing from what it was approved against');
  assert.equal(migrateProjectsToDirection(s.engine), 0);
});

test('per-scene approval is independent; a change to one scene leaves the other approved', () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  approveScene(s, s.a);
  approveScene(s, s.b);
  s.studio.save(s.dir.id, dirOf({ environment: 'cave' }), { reopen: true });
  assert.equal(s.engine.get(s.a).state, 'needs_revision');
  assert.equal(s.engine.get(s.b).state, 'approved');
  const [A, B] = sceneStatus(s.engine, s.p);
  assert.equal(A.stale.length > 0, true);
  assert.deepEqual(B.stale, []);
});

test('impact preview lists dependents and what would be revoked, without changing anything', () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  approveScene(s, s.a);
  const before = s.engine.list(s.p).map((x) => x.state).join();
  const impact = artifactImpact(s.engine, s.dir.id);
  assert.ok(impact.some((i) => i.id === s.a && i.would_revoke));
  assert.ok(impact.some((i) => i.id === s.b && !i.would_revoke));
  assert.ok(impact.some((i) => i.kind === 'composition'), 'compositions are downstream of scene visuals');
  assert.equal(s.engine.list(s.p).map((x) => x.state).join(), before);
  assert.throws(() => artifactImpact(s.engine, 'missing'));
});

test('changing the AI provider or model never changes any artifact state', async () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  approveScene(s, s.a);
  const before = JSON.stringify(s.engine.list(s.p).map((x) => [x.id, x.state, x.current_version_id]));
  const { buildApi } = await import('../src/api.ts');
  const root = mkdtempSync(join(tmpdir(), 'wander-dep-'));
  const app = buildApi(s.engine, { root } as never);
  await app.inject({ method: 'PUT', url: '/llm/active', payload: { providerId: 'ollama', selectedModel: 'x', defaultToFreeFirst: true } });
  await app.inject({ method: 'PUT', url: '/llm/active', payload: { selectedModel: null } });
  assert.equal(JSON.stringify(s.engine.list(s.p).map((x) => [x.id, x.state, x.current_version_id])), before);
  assert.deepEqual(sceneStatus(s.engine, s.p)[0].stale, []);
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

import type { AnimationSource } from '../src/scene-status.ts';
const source = (rig: string | null, motion = 'm1'): AnimationSource & { set: (r: string | null, m?: string) => void } => {
  let cur = rig === null ? null : { rig, motion };
  return { fingerprints: () => cur, set: (r, m = 'm1') => { cur = r === null ? null : { rig: r, motion: m }; } };
};
const timing = (s: ReturnType<typeof setup>, seconds: number | null) => {
  s.engine.db.prepare("DELETE FROM scene_timing WHERE scene_id = 'A'").run();
  if (seconds !== null) s.engine.db.prepare("INSERT INTO scene_timing (scene_id, lang_code, audio_seconds, updated_at) VALUES ('A', 'en', ?, ?)").run(seconds, new Date().toISOString());
};

test('rig, saved motion and narration timing are recorded at approval and reported precisely when they change', () => {
  const s = setup();
  const anim = source('rigA', 'motionA');
  timing(s, 5.0);
  s.studio.save(s.dir.id, dirOf());
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id IN (?,?)").run(s.sb.id, s.dir.id);
  s.engine.saveVersion(s.a, { file: 'x.png' }, { actor: 'system' });
  s.engine.submitForReview(s.a);
  s.studio.approve(s.a);
  recordBasis(s.engine, s.engine.get(s.a), anim); // the animation service is wired into Studio.approve; here it is passed explicitly
  assert.deepEqual(sceneStatus(s.engine, s.p, anim)[0].stale, [], 'in step right after approval');
  anim.set('rigB', 'motionA');
  assert.deepEqual(sceneStatus(s.engine, s.p, anim)[0].stale, ['The rig changed since this scene was approved']);
  anim.set('rigA', 'motionB');
  assert.deepEqual(sceneStatus(s.engine, s.p, anim)[0].stale, ['The saved motion changed since this scene was approved']);
  anim.set('rigA', 'motionA');
  timing(s, 5.02);
  assert.deepEqual(sceneStatus(s.engine, s.p, anim)[0].stale, [], 'rounding noise under a twentieth of a second is not a change');
  timing(s, 6.4);
  const r = sceneStatus(s.engine, s.p, anim)[0];
  assert.deepEqual(r.stale, ['The narration timing changed since this scene was approved; the motion may need retiming']);
  assert.equal(r.artwork_kept, true, 'a timing change never means the artwork must be redrawn');
  anim.set('rigB', 'motionB');
  assert.equal(sceneStatus(s.engine, s.p, anim)[0].stale.length, 3, 'all three are reported together');
});

test('scenes approved before these were recorded are not reported as stale for lacking them, and backfill fills them once', () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(s.a);
  recordBasis(s.engine, s.engine.get(s.a)); // no animation source and no timing
  s.engine.db.prepare('UPDATE scene_basis SET audio_fp = NULL WHERE artifact_id = ?').run(s.a); // an approval from before audio timing was recorded
  const row = () => s.engine.db.prepare('SELECT anim_rig_fp, anim_motion_fp, audio_fp FROM scene_basis WHERE artifact_id = ?').get(s.a) as { anim_rig_fp: string | null; anim_motion_fp: string | null; audio_fp: string | null };
  assert.deepEqual({ ...row() }, { anim_rig_fp: null, anim_motion_fp: null, audio_fp: null });
  const anim = source('rigA');
  timing(s, 4);
  assert.deepEqual(sceneStatus(s.engine, s.p, anim)[0].stale, [], 'unrecorded means not compared');
  backfillSceneBasis(s.engine, anim);
  assert.ok(row().anim_rig_fp && row().anim_motion_fp && row().audio_fp, 'today becomes the basis');
  const filled = JSON.stringify(row());
  anim.set('rigZ');
  backfillSceneBasis(s.engine, anim);
  assert.equal(JSON.stringify(row()), filled, 'and only once: a later change is not absorbed');
  assert.ok(sceneStatus(s.engine, s.p, anim)[0].stale.length > 0, 'so it is reported');
});

test('a scene with no animation is unaffected by the animation source', () => {
  const s = setup();
  const anim = source(null);
  s.studio.save(s.dir.id, dirOf());
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id IN (?,?)").run(s.sb.id, s.dir.id);
  s.engine.saveVersion(s.b, { file: 'y.png' }, { actor: 'system' });
  s.engine.submitForReview(s.b);
  s.studio.approve(s.b);
  assert.deepEqual(sceneStatus(s.engine, s.p, anim)[1].stale, []);
});

test('a scene approved before any narration was measured is told when narration appears, and fresh approvals record that fact', () => {
  const s = setup();
  s.studio.save(s.dir.id, dirOf());
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(s.a);
  recordBasis(s.engine, s.engine.get(s.a));
  const fp = () => (s.engine.db.prepare('SELECT audio_fp FROM scene_basis WHERE artifact_id = ?').get(s.a) as { audio_fp: string | null }).audio_fp;
  assert.equal(fp(), 'none', 'no narration yet is recorded, not left blank');
  assert.deepEqual(sceneStatus(s.engine, s.p)[0].stale, []);
  timing(s, 4);
  assert.deepEqual(sceneStatus(s.engine, s.p)[0].stale, ['Narration was recorded after this scene was approved; the motion may need retiming to it']);
});

test('a finished-video record says whether it still matches its composition', async () => {
  const { renderFreshness } = await import('../src/scene-status.ts');
  const s = setup();
  const comp = s.engine.list(s.p, { kind: 'composition' })[0];
  const fin = s.engine.list(s.p, { kind: 'final_render' }).find((f) => f.lang_code === comp.lang_code && f.format === comp.format)!;
  assert.deepEqual(renderFreshness(s.engine, s.p), [], 'nothing rendered yet');
  const v1 = s.engine.saveVersion(comp.id, { scenes: [], duration: 1 }, { actor: 'system' }).versionId;
  s.engine.saveVersion(fin.id, { renders: [], timeline_hash: 'h', composition_version: v1 }, { actor: 'system' });
  assert.equal(renderFreshness(s.engine, s.p)[0].current, true);
  s.engine.saveVersion(comp.id, { scenes: [], duration: 2 }, { actor: 'system' });
  const stale = renderFreshness(s.engine, s.p)[0];
  assert.equal(stale.current, false);
  assert.match(stale.reason!, /saved again after this video was rendered|needs revision/);
});
