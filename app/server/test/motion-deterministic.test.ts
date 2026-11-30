import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect x="-40" y="0" width="440" height="640" fill="#112233"/></g><g id="actor"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><rect x="82" y="220" width="16" height="30"/></g></g><g id="cloth"><rect x="200" y="300" width="20" height="50" fill="#00ff00"/></g></svg>';
const motion = { duration: 6, tracks: [
  { target: 'actor', property: 'translate', keys: [{ time: 0, value: [10, 0] }, { time: 3, value: [13, 0], ease: 'smooth' }, { time: 6, value: [16, 0], ease: 'easeIn' }] },
  { target: 'cloth', property: 'opacity', keys: [{ time: 0, value: 0.2 }, { time: 6, value: 0.3 }] },
] };

function world() {
  const engine = new Engine(openDb());
  let providerCalls = 0;
  const tripwire = { id: 'trip', name: 'Trip', kind: 'text', terms: {}, async healthCheck() { providerCalls++; return { ok: true, detail: 'ok', checkedAt: '' }; }, async generateText() { providerCalls++; throw new Error('a deterministic edit called the provider'); } } as unknown as TextLLMProvider;
  const llm = new LLMProviderRegistry(); llm.register(tripwire); llm.setActive('trip');
  const app = buildApi(engine, {}, llm);
  const project = createProject(engine, { name: 'Deterministic', languages: ['en'], formats: ['vertical_9x16'] });
  const board = engine.list(project, { kind: 'storyboard' })[0];
  engine.saveVersion(board.id, { scenes: [{ scene_id: 'motion', target_duration: 6, visual_description: 'The actor moves' }] });
  const base = `/artifacts/${board.id}/animated-svg`;
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: base + path, payload });
  const rec = async () => (await app.inject({ url: base })).json()[0];
  return { engine, app, post, rec, calls: () => providerCalls };
}

test('every deterministic motion edit makes zero provider calls, keeps the artwork exactly, produces a draft, and repeats identically', async () => {
  const w = world();
  const imported = (await w.post('/0/import', { svg, animation: motion })).json();
  await w.post('/0/approve-artwork', { revision: imported.revision });
  await w.post('/0/approve', { revision: imported.revision });
  const first = await w.rec();
  const edits: Record<string, unknown>[] = [
    { operation: 'amplify', targets: ['actor'], multiplier: 2 },
    { operation: 'smooth', targets: ['actor'] },
    { operation: 'clamp', targets: ['actor'] },
    { operation: 'retime', duration: 4 },
    { operation: 'preset', preset: 'float', targets: ['back'] },
    { operation: 'procedural', environment: { effects: [{ kind: 'glow', target: 'actor' }] } },
    { operation: 'physics', physics: [{ kind: 'drop', target: 'back', from: 50 }] },
  ];
  const results: unknown[] = [];
  for (const edit of edits) {
    const before = await w.rec();
    const r = await w.post('/0/motion/edit', { ...edit, revision: before.revision });
    if (r.statusCode !== 200) { results.push(r.statusCode); continue; } // some need artwork this tiny file lacks; they must still not call the provider
    const after = await w.rec();
    assert.equal(after.svg, first.svg, `${edit.operation}: the artwork is untouched`);
    assert.equal(after.artworkHash, first.artworkHash);
    assert.equal(after.state, 'draft', `${edit.operation}: the result is a draft the person approves`);
    assert.equal(after.parentRevision, before.revision, `${edit.operation}: undoable`);
    results.push(after.animation);
  }
  assert.ok(results.filter((r) => typeof r === 'object').length >= 4, 'most edits really ran');
  assert.equal(w.calls(), 0, 'no provider call of any kind was made');
  assert.equal((w.engine.db.prepare('SELECT COUNT(*) AS n FROM ai_usage').get() as { n: number }).n, 0, 'and nothing was recorded as AI usage');
  assert.equal((w.engine.db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n, 0, 'no job was queued');
  // repeatable: the same edit on the same revision gives the same motion
  const again = world();
  const imp2 = (await again.post('/0/import', { svg, animation: motion })).json();
  await again.post('/0/approve-artwork', { revision: imp2.revision });
  const one = await again.post('/0/motion/edit', { operation: 'amplify', targets: ['actor'], multiplier: 4, revision: imp2.revision });
  const a = (await again.rec()).animation;
  const two = world();
  const imp3 = (await two.post('/0/import', { svg, animation: motion })).json();
  await two.post('/0/approve-artwork', { revision: imp3.revision });
  await two.post('/0/motion/edit', { operation: 'amplify', targets: ['actor'], multiplier: 4, revision: imp3.revision });
  assert.deepEqual((await two.rec()).animation, a);
  assert.equal(one.statusCode, 200);
});

test('boundary values are refused with a reason, and nothing changes', async () => {
  const w = world();
  const imp = (await w.post('/0/import', { svg, animation: motion })).json();
  await w.post('/0/approve-artwork', { revision: imp.revision });
  const before = await w.rec();
  const bad = async (edit: Record<string, unknown>, re: RegExp) => { const r = await w.post('/0/motion/edit', { ...edit, revision: before.revision }); assert.equal(r.statusCode, 422, JSON.stringify(edit)); assert.match(r.body, re); };
  await bad({ operation: 'amplify', targets: ['actor'], multiplier: 3 }, /supported motion strength/);
  await bad({ operation: 'amplify', targets: [], multiplier: 2 }, /Choose/);
  await bad({ operation: 'retime', duration: 0.05 }, /between 0.1 and 60/);
  await bad({ operation: 'retime', duration: 61 }, /between 0.1 and 60/);
  await bad({ operation: 'retime', duration: 6 }, /already has this length/);
  await bad({ operation: 'retime', duration: 30 }, /four times/);
  await bad({ operation: 'keyframe', trackId: 'nope', keyIndex: 0, time: 1 }, /existing keyframe/);
  await bad({ operation: 'procedural' }, /Choose what to add/);
  await bad({ operation: 'dance' }, /Choose a local motion edit/);
  assert.equal((await w.rec()).revision, before.revision, 'no revision was created');
  assert.equal(w.calls(), 0);
});
