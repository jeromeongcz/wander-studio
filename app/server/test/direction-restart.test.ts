import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { sceneStatus, recordBasis } from '../src/scene-status.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const ids = ['A', 'B', 'C', 'D', 'E'];
const planFor = (prompt: string) => JSON.stringify({ scenes: [...prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'animated', characters: ['Mira'], environment: `place ${m[1]}`, beats: [{ start: 0, end: 2, actor: 'Mira', action: 'moves' }] })) });

function open(path: string, provider: TextLLMProvider) {
  const engine = new Engine(openDb(path));
  const registry = new LLMProviderRegistry(); registry.register(provider); registry.setActive(provider.id);
  return { engine, studio: new Studio(engine, {}, registry) };
}

test('cancelling a direction draft and restarting the app leave approvals, bases and checkpoints exactly as they were, and a retry asks only for what is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wander-restart-'));
  const path = join(dir, 'w.db');
  try {
    const asked: string[] = [];
    let hang = false;
    const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
      async generateText(a: { prompt: string; signal?: AbortSignal }) {
        asked.push(a.prompt);
        if (hang && asked.length >= 2) { await new Promise((_, rej) => a.signal?.addEventListener('abort', () => rej(Object.assign(new Error('Cancelled'), { code: 'CANCELLED' })))); }
        return planFor(a.prompt);
      } } as unknown as TextLLMProvider;
    let w = open(path, provider);
    const p = createProject(w.engine, { name: 'Restart', languages: ['en'], formats: ['vertical_9x16'] });
    const sb = w.engine.list(p, { kind: 'storyboard' })[0];
    const scenes = ids.map((id) => ({ scene_id: id, title: id, script_segment_id: 'h', target_duration: 4, visual_description: `picture ${id}`, asset_type: 'illustration', camera: { movement: 'static' } }));
    w.engine.saveVersion(sb.id, { scenes }, { actor: 'system' });
    for (const s of scenes) addScene(w.engine, p, s.title, { sceneId: s.scene_id });
    const direction = w.engine.list(p, { kind: 'animation_direction' })[0];
    // an approved visual for scene A, approved against its plan: the thing a careless restart or cancel could revoke
    w.studio.save(direction.id, { schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', environment: 'mine', characters: ['Mira'], beats: [{ start: 0, end: 1, actor: 'Mira', action: 'waves' }] }] });
    const assetA = w.engine.list(p, { kind: 'scene_asset' }).find((a) => a.scene_id === 'A')!;
    w.engine.db.prepare("UPDATE artifacts SET state='approved' WHERE id = ?").run(assetA.id);
    recordBasis(w.engine, w.engine.get(assetA.id));
    const snapshot = (e: Engine) => JSON.stringify({ a: e.get(assetA.id).state, status: sceneStatus(e, p).map((s) => [s.scene_id, s.state, s.stale]), basis: e.db.prepare('SELECT artifact_id, storyboard_fp, artwork_fp, motion_fp FROM scene_basis ORDER BY artifact_id').all().map((r) => ({ ...r })) });
    const before = snapshot(w.engine);

    // draft four scenes (A is planned): one request of four. Make a second draft hang so it can be cancelled
    hang = true;
    asked.length = 0;
    const started = w.studio.directionWriter.start(direction.id, { sceneIds: ['B', 'C', 'D', 'E', 'A'], overwrite: false });
    assert.equal(started.requests, 2);
    for (let i = 0; i < 400 && asked.length < 2; i++) await delay(5);
    assert.equal(asked.length, 2, 'the first request finished and the second is waiting');
    w.studio.jobs.cancel(started.job.id);
    await w.studio.jobs.idle();
    const cancelled = w.studio.jobs.get(started.job.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(snapshot(w.engine), before, 'cancelling changed no approval, status or basis');
    assert.ok(cancelled.checkpoints!.some((c) => c.state === 'complete'), 'the finished request is kept');

    // restart: close the database and open it again with a fresh app
    (w.engine.db as unknown as { close(): void }).close();
    hang = false;
    w = open(path, provider);
    assert.equal(snapshot(w.engine), before, 'a restart changed no approval, status or basis');
    assert.equal(w.studio.jobs.get(started.job.id).state, 'cancelled');
    asked.length = 0;
    const retry = w.studio.jobs.retry(started.job.id);
    await w.studio.jobs.idle();
    assert.equal(w.studio.jobs.get(retry.id).state, 'succeeded', JSON.stringify(w.studio.jobs.get(retry.id).error));
    assert.equal(asked.length, 1, 'the retry asked only for the request that never finished');
    assert.equal(w.engine.get(assetA.id).state, 'approved', 'the approved visual of the untouched scene is still approved');
    assert.deepEqual(sceneStatus(w.engine, p).find((s) => s.scene_id === 'A')!.stale, [], 'and still in step with its plan');
    (w.engine.db as unknown as { close(): void }).close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
