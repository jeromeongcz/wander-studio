import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { buildApi } from '../src/api.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { diffJson } from '../src/json-diff.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

test('diffJson lists only what differs, with paths and short values', () => {
  assert.deepEqual(diffJson({ a: 1, b: { c: [1, 2, 3] }, d: 'same' }, { a: 2, b: { c: [1, 5, 3] }, d: 'same', e: true }).changes, [
    { path: 'a', before: '1', after: '2' }, { path: 'b.c[1]', before: '2', after: '5' }, { path: 'e', before: 'missing', after: 'true' }]);
  assert.equal(diffJson({ x: 1 }, { x: 1 }).same, true);
  assert.ok(diffJson({ t: 'x'.repeat(500) }, { t: 'y' }).changes[0].before.length <= 160);
});

function world() {
  const engine = new Engine(openDb());
  const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string }) { return JSON.stringify({ scenes: [...a.prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'animated', characters: ['Mira'], environment: 'forest', beats: [{ start: 0, end: 1, actor: 'Mira', action: 'walks' }] })) }); } } as unknown as TextLLMProvider;
  const llm = new LLMProviderRegistry(); llm.register(provider); llm.setActive('fake');
  const studio = new Studio(engine, { aiReasoning: { direction: 'high' } }, llm);
  const app = buildApi(engine, {}, llm);
  const p = createProject(engine, { name: 'V', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  engine.saveVersion(sb.id, { scenes: [{ scene_id: 'A', title: 'A', script_segment_id: 'h', target_duration: 4, visual_description: 'a', asset_type: 'illustration', camera: { movement: 'static' } }] }, { actor: 'system' });
  addScene(engine, p, 'A', { sceneId: 'A' });
  return { engine, studio, app, p, dir: engine.list(p, { kind: 'animation_direction' })[0] };
}

test('an AI version records which provider, model and effort wrote it; a person can label versions; two versions can be compared', async () => {
  const w = world();
  w.studio.save(w.dir.id, { schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', environment: 'mine' }] });
  const started = w.studio.directionWriter.start(w.dir.id, { sceneIds: ['A'], overwrite: true });
  await w.studio.jobs.idle();
  assert.equal(w.studio.jobs.get(started.job.id).state, 'succeeded');
  const h = (await w.app.inject({ url: `/artifacts/${w.dir.id}/history` })).json();
  assert.equal(h.versions.length, 2);
  const [mine, ai] = h.versions;
  assert.equal(h.notes[mine.id], undefined, 'a person\'s own version has no AI provenance');
  assert.deepEqual({ provider: h.notes[ai.id].provider, reasoning: h.notes[ai.id].reasoning, job: h.notes[ai.id].job_id === started.job.id }, { provider: 'fake', reasoning: 'high', job: true });
  assert.equal((await w.app.inject({ method: 'PUT', url: `/versions/${mine.id}/label`, payload: { label: 'My plan' } })).statusCode, 200);
  assert.equal((await w.app.inject({ url: `/artifacts/${w.dir.id}/history` })).json().notes[mine.id].label, 'My plan');
  assert.equal((await w.app.inject({ method: 'PUT', url: `/versions/${mine.id}/label`, payload: { label: 'x'.repeat(81) } })).statusCode, 422);
  const cmp = (await w.app.inject({ url: `/artifacts/${w.dir.id}/versions/compare?a=${mine.id}&b=${ai.id}` })).json();
  assert.equal(cmp.same, false);
  assert.ok(cmp.changes.some((c: { path: string; before: string; after: string }) => c.path.endsWith('environment') && c.before === '"mine"' && c.after === '"forest"'));
  assert.equal((await w.app.inject({ url: `/artifacts/${w.dir.id}/versions/compare?a=${mine.id}&b=nope` })).statusCode, 404);
});

test('retention previews and prunes old versions but never the current, approved, reviewed, labelled or scene-basis ones', async () => {
  const w = world();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push((w.studio.save(w.dir.id, { schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', environment: `v${i}` }] }) as { versionId: string }).versionId);
  w.engine.noteVersion(ids[1], { label: 'keep this one' });
  w.engine.db.prepare('UPDATE versions SET approved_at = ? WHERE id = ?').run(new Date().toISOString(), ids[2]);
  w.engine.db.prepare("INSERT INTO approval_events (id, artifact_id, version_id, from_state, to_state, actor, created_at) VALUES ('e1', ?, ?, 'draft', 'awaiting_review', 'user', ?)").run(w.dir.id, ids[3], new Date().toISOString());
  assert.equal((await w.app.inject({ url: `/projects/${w.p}/versions/retention?keep=2` })).statusCode, 422, 'keep at least 5');
  const preview = (await w.app.inject({ url: `/projects/${w.p}/versions/retention?keep=5` })).json();
  const row = preview.artifacts.find((a: { artifact_id: string }) => a.artifact_id === w.dir.id);
  assert.equal(row.removable, 3, '12 versions, newest 5 kept; of the older 7, four are protected (the first one has the creation review event, plus the approved, reviewed and labelled ones)');
  assert.equal(row.kept_protected, 4);
  assert.equal(w.engine.versions(w.dir.id).length, 12, 'a preview removes nothing');
  assert.equal((await w.app.inject({ method: 'POST', url: `/projects/${w.p}/versions/prune`, payload: { keep: 5 } })).statusCode, 422, 'needs confirmation');
  const done = (await w.app.inject({ method: 'POST', url: `/projects/${w.p}/versions/prune`, payload: { keep: 5, confirm: true } })).json();
  assert.equal(done.artifacts.find((a: { artifact_id: string }) => a.artifact_id === w.dir.id).removed, 3);
  const left = new Set(w.engine.versions(w.dir.id).map((v) => v.id));
  assert.equal(left.size, 9);
  for (const keep of [ids[0], ids[1], ids[2], ids[3], ...ids.slice(-5)]) assert.ok(left.has(keep));
  assert.equal(w.engine.get(w.dir.id).current_version_id, ids.at(-1));
});
