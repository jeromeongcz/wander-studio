import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Engine } from '../src/engine.ts';
import { buildApi } from '../src/api.ts';
import { Studio } from '../src/services.ts';
import { addScene } from '../src/pipeline.ts';
import { sceneStatus } from '../src/scene-status.ts';

function boot() {
  const root = mkdtempSync(join(tmpdir(), 'wander-arch-dir-'));
  const engine = new Engine(openDb());
  const app = buildApi(engine, { root });
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload: payload as any });
    return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
  };
  return { engine, root, call };
}

/** A project with a planned direction and one approved scene visual (so a basis is recorded). */
async function planned(ctx: ReturnType<typeof boot>) {
  const id = (await ctx.call('POST', '/projects', { name: 'Direction archive', category: 'Science', languages: ['en'], formats: ['vertical_9x16'] })).json.id as string;
  const e = ctx.engine;
  const sb = e.list(id, { kind: 'storyboard' })[0];
  e.saveVersion(sb.id, { scenes: [{ scene_id: 'SCENE', title: 'S', script_segment_id: 'h', target_duration: 4, visual_description: 'a forest', asset_type: 'illustration', camera: { movement: 'static' } }] }, { actor: 'system' });
  const asset = addScene(e, id, 'S', { sceneId: 'SCENE' }).assetArtifactId;
  const dir = e.list(id, { kind: 'animation_direction' })[0];
  const studio = new Studio(e, {});
  studio.save(dir.id, { schema: 2, mode: 'animated', profile: { intensity: 'medium' }, scenes: [{ scene_id: 'SCENE', mode: 'animated', characters: ['Mira'], environment: 'forest' }] });
  e.db.prepare("UPDATE artifacts SET state='approved' WHERE id IN (?,?)").run(sb.id, dir.id);
  e.saveVersion(asset, { file: 'x.png' }, { actor: 'system' });
  e.submitForReview(asset);
  studio.approve(asset);
  return { id, e, sb, dir, asset };
}

test('archive and restore keep the direction, its versions, dependencies and the scene basis', async () => {
  const src = boot();
  const p = await planned(src);
  // a distinctive timestamp proves the row itself was archived (a backfill would stamp the current time)
  src.engine.db.prepare("UPDATE scene_basis SET recorded_at = '2000-01-01T00:00:00.000Z'").run();
  const arch = (await src.call('POST', `/projects/${p.id}/archive`, {})).json;
  const dst = boot();
  const r = await dst.call('POST', '/archive/restore', { path: arch.path });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const dir = dst.engine.list(p.id, { kind: 'animation_direction' });
  assert.equal(dir.length, 1, 'no duplicate direction after restore');
  assert.equal(dir[0].id, p.dir.id);
  assert.equal(dir[0].state, 'approved');
  assert.deepEqual(dst.engine.getContent(dir[0].id), src.engine.getContent(p.dir.id));
  assert.ok(dst.engine.upstreamDirect(p.asset).some((u) => u.id === p.dir.id));
  const basis = dst.engine.db.prepare('SELECT * FROM scene_basis WHERE artifact_id = ?').get(p.asset) as any;
  const was = src.engine.db.prepare('SELECT * FROM scene_basis WHERE artifact_id = ?').get(p.asset) as any;
  assert.equal(basis.artwork_fp, was.artwork_fp);
  assert.equal(basis.recorded_at, '2000-01-01T00:00:00.000Z');
  assert.deepEqual(sceneStatus(dst.engine, p.id)[0].stale, []);
  assert.equal(dst.engine.get(p.asset).state, 'approved');
});

test('restoring as a copy remaps the direction and basis to the new ids', async () => {
  const src = boot();
  const p = await planned(src);
  const arch = (await src.call('POST', `/projects/${p.id}/archive`, {})).json;
  const r = await src.call('POST', '/archive/restore', { path: arch.path, as_copy: true });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const copy = r.json.projectId as string;
  assert.notEqual(copy, p.id);
  const dir = src.engine.list(copy, { kind: 'animation_direction' });
  assert.equal(dir.length, 1);
  assert.notEqual(dir[0].id, p.dir.id);
  const asset = src.engine.list(copy, { kind: 'scene_asset' })[0];
  assert.ok(src.engine.upstreamDirect(asset.id).some((u) => u.id === dir[0].id), 'copy depends on its own direction');
  const basis = src.engine.db.prepare('SELECT * FROM scene_basis WHERE artifact_id = ?').get(asset.id) as any;
  assert.ok(basis && basis.scene_id === asset.scene_id);
  assert.deepEqual(sceneStatus(src.engine, copy)[0].stale, []);
  // the original is untouched
  assert.equal(src.engine.get(p.asset).state, 'approved');
});

test('an archive made before directions existed is restored without losing approvals', async () => {
  const src = boot();
  const p = await planned(src);
  // make the source look like an old project: no direction, no basis
  src.engine.db.prepare('DELETE FROM scene_basis').run();
  src.engine.db.prepare("DELETE FROM artifacts WHERE kind = 'animation_direction'").run();
  const arch = (await src.call('POST', `/projects/${p.id}/archive`, {})).json;
  const dst = boot();
  assert.equal((await dst.call('POST', '/archive/restore', { path: arch.path })).status, 201);
  const dir = dst.engine.list(p.id, { kind: 'animation_direction' });
  assert.equal(dir.length, 1, 'direction added by migration');
  assert.equal(dir[0].state, 'not_started');
  assert.equal(dst.engine.get(p.asset).state, 'approved', 'approved visual stays approved');
  assert.ok(dst.engine.db.prepare('SELECT 1 FROM scene_basis WHERE artifact_id = ?').get(p.asset), 'basis backfilled');
});

test('a stored quality-check result travels with its render in an archive', async () => {
  const src = boot();
  const p = await planned(src);
  src.engine.db.prepare(`INSERT INTO renders (id, project_id, lang_code, format, variant, rel_path, width, height, fps, duration_seconds, bytes, sha256, has_audio, timeline_hash, created_at) VALUES ('R1',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(p.id, 'en', 'vertical_9x16', 'clean', 'projects/x.mp4', 10, 10, 30, 4, 1, 'x', 1, 'h', new Date().toISOString());
  src.engine.db.prepare("INSERT INTO render_qc (render_id, report_json, checked_at, job_id) VALUES ('R1', ?, ?, NULL)").run(JSON.stringify({ passed: false, findings: [], metrics: {}, checked_at: 'T' }), '2000-01-01T00:00:00.000Z');
  const arch = await src.call('POST', `/projects/${p.id}/archive`, {});
  assert.equal(arch.status, 201, JSON.stringify(arch.json));
  const dst = boot();
  assert.equal((await dst.call('POST', '/archive/restore', { path: arch.json.path })).status, 201);
  assert.equal((dst.engine.db.prepare("SELECT checked_at FROM render_qc WHERE render_id = 'R1'").get() as any).checked_at, '2000-01-01T00:00:00.000Z');
});

test('character sheets and the project style round-trip through archive and restore, and a copy gets new sheet ids', async () => {
  const src = boot();
  const p = await planned(src);
  const sheet = (await src.call('POST', `/projects/${p.id}/characters`, { name: 'Mira', traits: { hair: 'braid', palette: ['#cc3333'] }, locks: { hair: true } })).json;
  await src.call('PUT' as never, `/projects/${p.id}/style-spec`, { style: { art_style: 'storybook', palette: ['#335577'], locked: true } });
  const arch = (await src.call('POST', `/projects/${p.id}/archive`, {})).json;
  const dst = boot();
  assert.equal((await dst.call('POST', '/archive/restore', { path: arch.path })).status, 201);
  const restored = (await dst.call('GET', `/projects/${p.id}/characters`)).json;
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, sheet.id, 'the stable id survives a same-id restore');
  assert.deepEqual(restored[0].locks, { hair: true });
  assert.equal((await dst.call('GET', `/projects/${p.id}/style-spec`)).json.style.art_style, 'storybook');
  const copy = (await src.call('POST', '/archive/restore', { path: arch.path, as_copy: true })).json.projectId as string;
  const copied = (await src.call('GET', `/projects/${copy}/characters`)).json;
  assert.equal(copied.length, 1);
  assert.notEqual(copied[0].id, sheet.id, 'a copy gets its own sheet id');
  assert.equal(copied[0].name, 'Mira');
});
