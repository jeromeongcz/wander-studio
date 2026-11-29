import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, EngineError } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { buildApi } from '../src/api.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { assetProgress } from '../src/job-progress.ts';

const dirOf = (a: string, b: string) => ({ schema: 2, mode: 'animated', profile: { intensity: 'medium' }, scenes: [{ scene_id: 'A', mode: 'animated', environment: a }, { scene_id: 'B', mode: 'animated', environment: b }] });

function setup() {
  const engine = new Engine(openDb());
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const studio = new Studio(engine, {});
  const a = addScene(engine, p, 'A', { sceneId: 'A' }).assetArtifactId;
  const b = addScene(engine, p, 'B', { sceneId: 'B' }).assetArtifactId;
  const dir = engine.list(p, { kind: 'animation_direction' })[0];
  return { engine, studio, p, a, b, dir };
}
const approveBoth = (s: ReturnType<typeof setup>) => s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id IN (?,?)").run(s.a, s.b);

test('restoring an earlier direction version revises only the scenes it changes', () => {
  const s = setup();
  const v1 = s.studio.save(s.dir.id, dirOf('forest', 'lake')).versionId;
  approveBoth(s);
  s.studio.save(s.dir.id, dirOf('forest', 'cave')); // only scene B differs from v1
  assert.equal(s.engine.get(s.a).state, 'approved');
  assert.equal(s.engine.get(s.b).state, 'needs_revision');
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(s.b);
  s.studio.restoreVersion(s.dir.id, v1);
  assert.deepEqual(s.engine.getContent(s.dir.id), dirOf('forest', 'lake'));
  assert.equal(s.engine.get(s.a).state, 'approved', 'scene A is unchanged by the restore');
  assert.equal(s.engine.get(s.b).state, 'needs_revision');
  assert.equal(s.engine.versions(s.dir.id).length, 3, 'restoring adds a version; nothing is deleted');
  assert.throws(() => s.studio.restoreVersion(s.dir.id, 'missing'), /not found/);
});

test('restoring a non-direction artifact keeps the engine behaviour', () => {
  const s = setup();
  const sb = s.engine.list(s.p, { kind: 'storyboard' })[0];
  const v1 = s.engine.saveVersion(sb.id, { scenes: [] }, { actor: 'system' }).versionId;
  s.engine.saveVersion(sb.id, { scenes: [{ x: 1 }] }, { actor: 'system' });
  s.studio.restoreVersion(sb.id, v1);
  assert.deepEqual(s.engine.getContent(sb.id), { scenes: [] });
});

test('a stale edit is refused and nothing is saved; a current base succeeds; approved work stays protected', () => {
  const s = setup();
  const first = s.studio.save(s.dir.id, dirOf('forest', 'lake'), { baseVersionId: '' }).versionId; // first save: nothing existed
  const second = s.studio.save(s.dir.id, dirOf('forest', 'cave'), { baseVersionId: first }).versionId;
  assert.throws(() => s.studio.save(s.dir.id, dirOf('desert', 'lake'), { baseVersionId: first }), (e: any) => e.code === 'EDIT_CONFLICT');
  assert.deepEqual(s.engine.getContent(s.dir.id), dirOf('forest', 'cave'), 'the newer version was not overwritten');
  assert.equal(s.engine.versions(s.dir.id).length, 2);
  assert.throws(() => s.studio.save(s.dir.id, dirOf('forest', 'cave'), { baseVersionId: '' }), (e: any) => e.code === 'EDIT_CONFLICT', 'saving as if new, when it already has content, is a conflict');
  s.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(s.dir.id);
  assert.throws(() => s.studio.save(s.dir.id, dirOf('x', 'y'), { baseVersionId: second }), (e: any) => e.code === 'PROTECTED');
  assert.ok(s.studio.save(s.dir.id, dirOf('x', 'y'), { baseVersionId: second, reopen: true }).versionId);
  // saving without a base keeps working (existing clients)
  assert.ok(s.studio.save(s.dir.id, dirOf('p', 'q'), { reopen: true }).versionId);
});

test('HTTP: a stale save is a 409 EDIT_CONFLICT; restore goes through the direction rules', async () => {
  const s = setup();
  const root = mkdtempSync(join(tmpdir(), 'wander-rec-'));
  const app = buildApi(s.engine, { root });
  try {
    const put = (content: unknown, base?: string) => app.inject({ method: 'PUT', url: `/artifacts/${s.dir.id}/content`, payload: { content, base_version_id: base } as never });
    const r1 = await put(dirOf('forest', 'lake'), '');
    assert.equal(r1.statusCode, 200, r1.body);
    const v1 = r1.json().versionId as string;
    assert.equal((await put(dirOf('forest', 'cave'), v1)).statusCode, 200);
    const stale = await put(dirOf('desert', 'lake'), v1);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'EDIT_CONFLICT');
    approveBoth(s);
    const restored = await app.inject({ method: 'POST', url: `/artifacts/${s.dir.id}/restore`, payload: { versionId: v1 } });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(s.engine.get(s.a).state, 'approved');
    assert.equal(s.engine.get(s.b).state, 'needs_revision');
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});

const cp = (stage: string, state: 'running' | 'complete' | 'failed' = 'complete') => ({ stage, ordinal: 1, state, attempts: 1, updated_at: '', error: null });
test('asset progress counts real per-picture checkpoints and never invents progress', () => {
  const params = { sceneIds: ['a', 'b', 'c'] };
  assert.deepEqual(assetProgress('sketch_scenes', params, []), { done: 0, total: 3, remaining: ['a', 'b', 'c'], unit: 'pictures' });
  const p = assetProgress('sketch_scenes', params, [cp('sketch:a:attached'), cp('sketch:b:response:1'), cp('sketch:c:attached', 'failed'), cp('sketch:zzz:attached')]);
  assert.deepEqual(p, { done: 1, total: 3, remaining: ['b', 'c'], unit: 'pictures' });
  assert.equal(assetProgress('animated_svg_generate', { sceneId: 'a' }, [cp('x')]), null, 'a single request has no per-asset count');
  assert.equal(assetProgress('sketch_scenes', {}, []), null);
});

test('retrying a stopped picture job redraws only unfinished scenes, and progress counts real checkpoints', async () => {
  const { JobRunner } = await import('../src/jobs.ts');
  const { EngineError } = await import('../src/engine.ts');
  const s = setup();
  const sb = s.engine.list(s.p, { kind: 'storyboard' })[0];
  const drawn: string[] = [];
  let failB = true;
  const runner = new JobRunner(s.engine, { sketch_scenes: async (ctx: any) => {
    for (const id of ctx.params.sceneIds as string[]) {
      await ctx.checkpoint(`sketch:${id}:attached`, { id }, async () => {
        if (id === 'B' && failB) throw new EngineError('PROVIDER_ERROR', 'provider failed on B');
        drawn.push(id);
        return { assetId: `asset-${id}` };
      });
    }
  } } as never);
  const params = { storyboardId: sb.id, sceneIds: ['A', 'B', 'C'] };
  const first = runner.enqueue('sketch_scenes', { projectId: s.p, artifactId: sb.id, params });
  await runner.idle();
  const failed = runner.get(first.id);
  assert.equal(failed.state, 'failed');
  assert.deepEqual(assetProgress('sketch_scenes', failed.params as never, failed.checkpoints ?? []), { done: 1, total: 3, remaining: ['B', 'C'], unit: 'pictures' });
  failB = false;
  const second = runner.retry(first.id);
  await runner.idle();
  assert.equal(runner.get(second.id).state, 'succeeded');
  assert.deepEqual(drawn, ['A', 'B', 'C'], 'A was not drawn again');
  assert.equal(assetProgress('sketch_scenes', runner.get(second.id).params as never, runner.get(second.id).checkpoints ?? [])!.done, 3);
});

test('the narration mix save refuses a stale base and keeps the newer version (scene visual links use the same save)', async () => {
  const s = setup();
  const root = mkdtempSync(join(tmpdir(), 'wander-rec2-'));
  const app = buildApi(s.engine, { root });
  try {
    const audio = s.engine.list(s.p, { kind: 'audio' })[0];
    const v1 = s.engine.saveVersion(audio.id, { chunks: [], mix: { narration_gain_db: 1 } }, { actor: 'system' }).versionId;
    const put = (mix: unknown, base?: string) => app.inject({ method: 'PUT', url: `/artifacts/${audio.id}/mix`, payload: { mix, base_version_id: base } as never });
    const ok = await put({ narration_gain_db: 2 }, v1);
    assert.equal(ok.statusCode, 200, ok.body);
    const stale = await put({ narration_gain_db: 9 }, v1);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'EDIT_CONFLICT');
    assert.equal((s.engine.getContent(audio.id) as { mix: { narration_gain_db: number } }).mix.narration_gain_db, 2, 'the newer mix was not overwritten');
    assert.equal((await put({ narration_gain_db: 3 })).statusCode, 200, 'clients that send no base keep working');
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});

test('cancelling a running job stops it cleanly, keeps what it already saved, and retry continues from there', async () => {
  const { JobRunner } = await import('../src/jobs.ts');
  const s = setup();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: string[] = [];
  const runner = new JobRunner(s.engine, { work: async (ctx: any) => {
    for (const id of ['a', 'b', 'c']) {
      await ctx.checkpoint(`step:${id}`, { id }, async () => {
        calls.push(id);
        if (id === 'b') { await gate; if (ctx.signal.aborted) throw new EngineError('CANCELLED', 'Cancelled'); }
        return { id };
      });
    }
  } } as never);
  const job = runner.enqueue('work', { projectId: s.p });
  for (let i = 0; i < 100 && !calls.includes('b'); i++) await new Promise((r) => setTimeout(r, 5));
  runner.cancel(job.id);
  release();
  await runner.idle();
  const stopped = runner.get(job.id);
  assert.equal(stopped.state, 'cancelled');
  assert.deepEqual(stopped.checkpoints?.filter((c) => c.state === 'complete').map((c) => c.stage), ['step:a'], 'step a was saved; the interrupted step b was not');
  const states = s.engine.list(s.p).map((a) => a.state).join();
  assert.ok(!states.includes('approved'), 'cancelling approved nothing');
  const again = runner.retry(job.id);
  await runner.idle();
  assert.equal(runner.get(again.id).state, 'succeeded');
  assert.deepEqual(calls, ['a', 'b', 'b', 'c'], 'a was not repeated; b and c ran on the retry');
});
