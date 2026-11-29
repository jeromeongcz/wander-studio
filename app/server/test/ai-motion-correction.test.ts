import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';
import { parseCorrectionAnswer, buildCorrectionPrompt } from '../src/animation/ai-correction.ts';
import { parseArtwork, readMotion } from '../src/animation/model.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect x="-40" y="0" width="440" height="640" fill="#112233"/></g><g id="actor"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><rect x="82" y="220" width="16" height="30"/></g></g><g id="cloth"><rect x="200" y="300" width="20" height="50" fill="#00ff00"/></g></svg>';
const motion = { duration: 6, tracks: [
  { target: 'actor', property: 'translate', keys: [{ time: 0, value: [10, 0] }, { time: 3, value: [13, 0], ease: 'smooth' }, { time: 6, value: [16, 0], ease: 'easeIn' }] },
  { target: 'cloth', property: 'opacity', keys: [{ time: 0, value: 0.2 }, { time: 6, value: 0.3 }] },
] };

test('answers are reduced to allowed edits; anything else changes nothing', () => {
  const ok = parseCorrectionAnswer('Sure\n```json\n{"operations":[{"operation":"amplify","targets":["actor"],"multiplier":2,"evil":"x"}],"reason":"bigger"}\n```');
  assert.deepEqual(ok.operations, [{ operation: 'amplify', targets: ['actor'], multiplier: 2 }], 'unknown fields are dropped');
  assert.throws(() => parseCorrectionAnswer('no'), /did not answer/);
  assert.throws(() => parseCorrectionAnswer('{"operations":[{"operation":"deleteEverything"}]}'), /not one of the allowed edits/);
  assert.throws(() => parseCorrectionAnswer('{"operations":[],"reason":"cannot"}'), /found no edit.*cannot/);
  assert.throws(() => parseCorrectionAnswer(JSON.stringify({ operations: Array(5).fill({ operation: 'smooth' }) })), /at most 4/);
});

test('the prompt carries group names and motion numbers only, bounded', () => {
  const d = parseArtwork(svg);
  const m = readMotion(motion, d);
  const p = buildCorrectionPrompt({ instruction: 'Make the actor  move more '.repeat(100), drawing: d, motion: m, rig: undefined, duration: 6 });
  assert.ok(p.includes('actor translate') && p.includes('Artwork groups:'));
  assert.ok(p.length < 6000 && !/\/home|@/.test(p));
  assert.ok(p.includes('"Make the actor move more') && !p.includes('Make the actor move more'.repeat(30)), 'the instruction is cut to 500 characters');
});

function world(answer: (prompt: string) => string, config: Record<string, unknown> = {}) {
  const engine = new Engine(openDb());
  const calls: { prompt: string; reasoning?: string }[] = [];
  const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string; reasoning?: string }) { calls.push(a); return answer(a.prompt); } } as unknown as TextLLMProvider;
  const llm = new LLMProviderRegistry(); llm.register(provider); llm.setActive('fake');
  const app = buildApi(engine, config, llm);
  const project = createProject(engine, { name: 'AI motion', languages: ['en'], formats: ['vertical_9x16'] });
  const board = engine.list(project, { kind: 'storyboard' })[0];
  engine.saveVersion(board.id, { scenes: [{ scene_id: 'motion', target_duration: 6, visual_description: 'The actor moves' }] });
  const base = `/artifacts/${board.id}/animated-svg`;
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: base + path, payload });
  return { engine, app, calls, post, base, project };
}
async function ready(w: ReturnType<typeof world>) {
  const imported = (await w.post('/0/import', { svg, animation: motion })).json();
  await w.post('/0/approve-artwork', { revision: imported.revision });
  return imported.revision as string;
}
const record = async (w: ReturnType<typeof world>) => (await w.app.inject({ url: w.base })).json()[0];
const waitJob = async (w: ReturnType<typeof world>, id: string) => { for (let i = 0; i < 400; i++) { const j = (await w.app.inject({ url: `/jobs/${id}` })).json(); if (!['queued', 'running'].includes(j.state)) return j; await new Promise((r) => setTimeout(r, 10)); } throw new Error('job did not finish'); };

test('a good answer becomes one new draft revision of the same artwork, metered, with the pinned reasoning level', async () => {
  const w = world(() => JSON.stringify({ operations: [{ operation: 'amplify', targets: ['actor'], multiplier: 2 }, { operation: 'retime', duration: 3 }], reason: 'more travel, faster' }), { aiReasoning: { motion: 'high' } });
  const rev = await ready(w);
  const before = await record(w);
  const started = await w.post('/0/motion/ai-correct', { revision: rev, instruction: 'Make the actor travel further and finish sooner' });
  assert.equal(started.statusCode, 202, started.body);
  const job = await waitJob(w, started.json().job.id);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.deepEqual(job.result.edits, ['amplify', 'retime']);
  const after = await record(w);
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.parentRevision, before.revision, 'one undoable revision');
  assert.equal(after.svg, before.svg, 'artwork untouched');
  assert.equal(after.animation.duration, 3);
  assert.equal(after.state, 'draft', 'the person approves it again');
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].reasoning, 'high');
  const used = w.engine.db.prepare("SELECT stage, reasoning FROM ai_usage").all() as { stage: string; reasoning: string }[];
  assert.deepEqual(used.map((u) => ({ ...u })), [{ stage: 'motion', reasoning: 'high' }]);
});

test('one edit that cannot be applied saves nothing at all, and the failure says which', async () => {
  const w = world(() => JSON.stringify({ operations: [{ operation: 'amplify', targets: ['actor'], multiplier: 2 }, { operation: 'amplify', targets: ['nonexistent'], multiplier: 2 }] }));
  const rev = await ready(w);
  const before = await record(w);
  const historyBefore = (await w.app.inject({ url: w.base + '/0/history' })).json().length;
  const job = await waitJob(w, (await w.post('/0/motion/ai-correct', { revision: rev, instruction: 'Make everything stronger' })).json().job.id);
  assert.equal(job.state, 'failed');
  assert.match(job.error.message, /Edit 2 \(amplify\) could not be applied.*Nothing was changed/);
  const after = await record(w);
  assert.equal(after.revision, before.revision, 'no partial revision from the first edit');
  const history = (await w.app.inject({ url: w.base + '/0/history' })).json();
  assert.equal(history.length, historyBefore, 'no revision was added');
});

test('refused up front without artwork approval, with a bad instruction, or past the budget; stale scenes are not overwritten', async () => {
  const w = world(() => JSON.stringify({ operations: [{ operation: 'smooth', targets: ['actor'] }] }), { aiBudgets: { motion: { max_calls: 1 } } });
  const imported = (await w.post('/0/import', { svg, animation: motion })).json();
  assert.equal((await w.post('/0/motion/ai-correct', { revision: imported.revision, instruction: 'Make it smoother please' })).statusCode, 422, 'artwork must be approved first');
  await w.post('/0/approve-artwork', { revision: imported.revision });
  assert.equal((await w.post('/0/motion/ai-correct', { revision: imported.revision, instruction: 'x' })).statusCode, 422);
  const first = await w.post('/0/motion/ai-correct', { revision: imported.revision, instruction: 'Make it smoother please' });
  assert.equal(first.statusCode, 202);
  await waitJob(w, first.json().job.id);
  const next = (await record(w)).revision;
  const again = await w.post('/0/motion/ai-correct', { revision: next, instruction: 'Make it smoother again' });
  assert.equal(again.statusCode, 429, 'the one-request budget for this project is used');
  assert.equal(w.calls.length, 1);
});

test('timing reconciliation lines up plan, motion and narration for every scene, and a retime fixes only the motion', async () => {
  const w = world(() => '{}');
  const rev = await ready(w);
  w.engine.db.prepare('INSERT INTO scene_timing (scene_id, lang_code, audio_seconds, updated_at) VALUES (?,?,?,?)').run('motion', 'en', 4.5, new Date().toISOString());
  const board = w.base.split('/')[2];
  const r = (await w.app.inject({ url: `/artifacts/${board}/timing-reconciliation` })).json();
  assert.equal(r.scenes.length, 1);
  const s = r.scenes[0];
  assert.deepEqual({ estimate: s.estimate_seconds, motion: s.motion_seconds, state: s.animation_state, attention: s.needs_attention }, { estimate: 6, motion: 6, state: 'draft', attention: true });
  assert.deepEqual(s.narration.map((n: { lang: string; seconds: number; delta: number; can_retime: boolean }) => [n.lang, n.seconds, n.delta, n.can_retime]), [['en', 4.5, -1.5, true]]);
  const fix = await w.post('/0/motion/edit', { revision: s.revision, operation: 'retime', duration: s.narration[0].seconds });
  assert.equal(fix.statusCode, 200, fix.body);
  const after = (await w.app.inject({ url: `/artifacts/${board}/timing-reconciliation` })).json().scenes[0];
  assert.equal(after.motion_seconds, 4.5);
  assert.equal(after.needs_attention, false);
  assert.equal(after.animation_state, 'draft', 'the person approves the retimed motion again');
  assert.ok(rev);
});

test('a saved motion preset is stored without its revision and applies to another scene through the normal editor', async () => {
  const w = world(() => '{}');
  const rev = await ready(w);
  const edit = { operation: 'procedural', environment: { effects: [{ kind: 'glow', target: 'actor' }] }, revision: 'old-revision' };
  assert.equal((await w.app.inject({ method: 'POST', url: '/motion-presets', payload: { name: '', edit } })).statusCode, 422);
  assert.equal((await w.app.inject({ method: 'POST', url: '/motion-presets', payload: { name: 'Bad', edit: { operation: 'undo' } } })).statusCode, 422);
  const saved = await w.app.inject({ method: 'POST', url: '/motion-presets', payload: { name: 'Cloth glow', edit } });
  assert.equal(saved.statusCode, 201, saved.body);
  const list = (await w.app.inject({ url: '/motion-presets' })).json();
  assert.equal(list.length, 1);
  assert.equal('revision' in list[0].edit, false, 'a preset never carries the revision it was made on');
  // another scene in another project: the same preset, validated against that artwork
  const other = world(() => '{}');
  const rev2 = await ready(other);
  other.engine.db.prepare('INSERT INTO motion_presets (id, name, kind, edit_json, created_at) VALUES (?,?,?,?,?)').run('p1', 'Cloth glow', 'procedural', JSON.stringify(list[0].edit), new Date().toISOString());
  const applied = await other.post('/0/motion/edit', { ...list[0].edit, revision: rev2 });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.ok((await record(other)).animation.tracks.some((t: { target: string; property: string }) => t.target === 'actor' && t.property === 'opacity'));
  assert.equal((await w.app.inject({ method: 'DELETE', url: `/motion-presets/${list[0].id}` })).statusCode, 200);
  assert.equal((await w.app.inject({ method: 'DELETE', url: `/motion-presets/${list[0].id}` })).statusCode, 404);
  assert.ok(rev);
});
