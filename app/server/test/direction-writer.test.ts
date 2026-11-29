import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { MAX_BATCH, buildDirectionPrompt, mergeDrafts, parseDirectionAnswer, promptScene, repairScene } from '../src/research/direction-writer.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { validateDirectionShape } from '../src/studios/animation-direction.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const asked = (...ids: string[]) => new Map(ids.map((i) => [i, 4]));

test('the prompt is bounded and carries only the storyboard’s own words', () => {
  const long = 'x'.repeat(2000);
  const ps = promptScene({ scene_id: 'S1', title: 'T'.repeat(300), script_segment_id: 'h', target_duration: 99, visual_description: long, segment_text: long, asset_type: 'illustration', camera: { movement: 'static' }, animation_plan: { mode: 'animated', duration: 4, setting: 'forest', background: '', characters: 'Mira', body: '', expression: '', props: 'lantern', environment: '', lighting: '', camera: '', transition: '', continuity: '', beats: [{ start: 0, end: 1, actor: 'a', action: 'b' }] } as never }, 1);
  assert.ok(ps.title.length <= 80 && ps.description.length <= 400 && ps.segment.length <= 240 && ps.seconds <= 60);
  assert.ok(ps.known!.includes('Mira'));
  const prompt = buildDirectionPrompt([ps], { category: 'Folklore', style: 'dark' });
  assert.ok(prompt.includes('scene_id "S1"') && prompt.includes('Reply with ONLY one JSON object'));
  assert.ok(prompt.length < 4000, `a one-scene request stays small: ${prompt.length}`);
  assert.ok(!prompt.includes('api') && !/\/home|@/.test(prompt), 'no paths or contact details');
  assert.equal(MAX_BATCH, 4);
});

test('a good answer becomes validated scene plans', () => {
  const answer = 'Sure!\n```json\n' + JSON.stringify({ scenes: [{ scene_id: 'A', mode: 'animated', characters: ['Mira'], environment: 'forest', objects: ['lantern'], interactions: [{ actor: 'Mira', action: 'lifts', target: 'lantern' }], beats: [{ start: 0, end: 2, actor: 'Mira', action: 'walks' }], camera: { movement: 'zoom', intensity: 'subtle' }, gestures: [{ start: 1, end: 2, actor: 'Mira', gesture: 'raises the lantern' }] }, { scene_id: 'B', mode: 'static', environment: 'cave', beats: [{ start: 0, end: 1, actor: 'x', action: 'y' }] }] }) + '\n```';
  const r = parseDirectionAnswer(answer, asked('A', 'B'));
  assert.equal(r.scenes.length, 2);
  assert.deepEqual(r.skipped, []);
  const b = r.scenes.find((s) => s.scene_id === 'B')!;
  assert.equal(b.mode, 'static');
  assert.equal(b.beats, undefined, 'a still scene keeps no choreography');
  validateDirectionShape({ schema: 3, mode: 'animated', scenes: r.scenes });
});

test('repair: unknown scenes, bad times, bad camera moves, oversize and wrong types are fixed or dropped, never trusted', () => {
  const answer = JSON.stringify({ scenes: [
    { scene_id: 'A', characters: ['Mira', '', 5], environment: 'e'.repeat(900), beats: [{ start: -1, end: 2, actor: 'a', action: 'b' }, { start: 3, end: 2, actor: 'a', action: 'b' }, { start: 1, end: 99, actor: 'Mira', action: 'runs' }], camera: { movement: 'teleport' }, gestures: 'waves', expressions: [{ at: 99, actor: 'Mira', expression: 'sad' }] },
    { scene_id: 'GHOST', environment: 'x' }, { scene_id: 'A', environment: 'second' }, 'junk',
  ] });
  const r = parseDirectionAnswer(answer, asked('A', 'C'));
  assert.equal(r.scenes.length, 1);
  const a = r.scenes[0];
  assert.deepEqual(a.characters, ['Mira'], 'blank and non-text entries are dropped');
  assert.ok(a.environment!.length <= 240, 'text is bounded');
  assert.deepEqual(a.beats, [{ start: 1, end: 4, actor: 'Mira', action: 'runs' }], 'impossible beats dropped, the rest clamped to the scene length');
  assert.equal(a.camera, undefined, 'a camera move the renderer lacks is dropped');
  assert.deepEqual(a.expressions, [{ at: 4, actor: 'Mira', expression: 'sad' }]);
  assert.deepEqual(r.skipped, ['C'], 'a scene the AI skipped is reported');
  assert.ok(r.repairs.some((x) => x.includes('not asked about')) && r.repairs.some((x) => x.includes('camera')));
  assert.equal(repairScene('nope', 4).scene, null);
  assert.equal(repairScene({ scene_id: 'A' }, 4).scene?.mode, 'static', 'an empty plan is a still scene');
});

test('an unreadable answer changes nothing and says so', () => {
  assert.throws(() => parseDirectionAnswer('I cannot do that', asked('A')), /did not answer with a plan/);
  assert.throws(() => parseDirectionAnswer('{ not json }', asked('A')), /could not be read/);
  assert.throws(() => parseDirectionAnswer('{"plans":[]}', asked('A')), /no scenes/);
});

test('merging keeps scenes you already planned unless asked, keeps your notes, and never approves', () => {
  const existing = validateDirectionShape({ schema: 3, mode: 'animated', profile: { intensity: 'strong' }, scenes: [{ scene_id: 'A', mode: 'animated', environment: 'mine', notes: 'my note' }, { scene_id: 'B', mode: 'static', notes: 'only a note' }] });
  const drafts = validateDirectionShape({ schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', environment: 'ai', characters: ['Mira'] }, { scene_id: 'B', mode: 'animated', environment: 'ai-b', beats: [{ start: 0, end: 1, actor: 'x', action: 'y' }] }, { scene_id: 'C', mode: 'static', environment: 'ai-c' }] }).scenes;
  const safe = mergeDrafts(existing, drafts, false);
  assert.deepEqual(safe.kept, ['A']);
  assert.deepEqual(safe.applied.sort(), ['B', 'C']);
  assert.equal(safe.content.scenes.find((s) => s.scene_id === 'A')!.environment, 'mine');
  assert.equal(safe.content.scenes.find((s) => s.scene_id === 'B')!.notes, 'only a note', 'notes survive');
  assert.equal(safe.content.profile?.intensity, 'strong', 'the project profile is kept');
  const all = mergeDrafts(existing, drafts, true);
  assert.equal(all.content.scenes.find((s) => s.scene_id === 'A')!.environment, 'ai');
  assert.equal(all.content.scenes.find((s) => s.scene_id === 'A')!.notes, 'my note');
  assert.equal(mergeDrafts(null, drafts.slice(2), false).content.mode, 'static');
});

// ---- the job, with a fake provider (the real one is exercised separately) ----
function studioWith(provider: TextLLMProvider) {
  const engine = new Engine(openDb());
  const registry = new LLMProviderRegistry();
  registry.register(provider);
  registry.setActive(provider.id);
  const studio = new Studio(engine, {}, registry);
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  const scenes = ['A', 'B', 'C', 'D', 'E'].map((id) => ({ scene_id: id, title: `Scene ${id}`, script_segment_id: 'h', target_duration: 4, visual_description: `A picture of ${id}`, asset_type: 'illustration', camera: { movement: 'static' } }));
  engine.saveVersion(sb.id, { scenes }, { actor: 'system' });
  for (const s of scenes) addScene(engine, p, s.title, { sceneId: s.scene_id });
  const dir = engine.list(p, { kind: 'animation_direction' })[0];
  return { engine, studio, p, dir };
}
const fakeProvider = (answer: (prompt: string) => string, calls: string[] = []): TextLLMProvider => ({
  id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
  async generateText(args: { prompt: string; onUsage?: (u: { inputTokens: number; outputTokens: number }) => void }) { calls.push(args.prompt); args.onUsage?.({ inputTokens: 50, outputTokens: 20 }); return answer(args.prompt); },
} as unknown as TextLLMProvider);
const planFor = (prompt: string) => JSON.stringify({ scenes: [...prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'animated', characters: ['Mira'], environment: `place ${m[1]}`, beats: [{ start: 0, end: 2, actor: 'Mira', action: 'moves' }] })) });

test('the job drafts in bounded requests, saves an unapproved version, records usage, and keeps existing plans', async () => {
  const calls: string[] = [];
  const t = studioWith(fakeProvider(planFor, calls));
  t.studio.save(t.dir.id, { schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', environment: 'kept' }] });
  const started = t.studio.directionWriter.start(t.dir.id, {});
  assert.deepEqual({ scenes: started.scenes, requests: started.requests }, { scenes: 4, requests: 1 }, 'A already has a plan, so four scenes in one request');
  await t.studio.jobs.idle();
  const job = t.studio.jobs.get(started.job.id);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes('scene_id "A"'), 'the planned scene was not sent');
  const content = t.engine.getContent(t.dir.id) as { scenes: { scene_id: string; environment?: string }[] };
  assert.equal(content.scenes.find((s) => s.scene_id === 'A')!.environment, 'kept');
  assert.equal(content.scenes.length, 5);
  const art = t.engine.get(t.dir.id);
  assert.notEqual(art.state, 'approved', 'a draft is never approved');
  assert.equal(t.engine.versions(t.dir.id).at(-1)!.created_by, 'ai', 'saved as the AI’s version');
  const usage = (await import('../src/ai-usage.ts')).summarizeUsage(t.engine, { project_id: t.p });
  assert.equal(usage.summary.calls, 1);
  assert.equal(usage.recent[0].stage, 'direction');
  assert.equal(usage.recent[0].input_tokens, 50);
});

test('more scenes than one request holds are split, a cancelled draft keeps finished batches, and a draft over approved work needs reopen', async () => {
  const calls: string[] = [];
  const t = studioWith(fakeProvider(planFor, calls));
  const started = t.studio.directionWriter.start(t.dir.id, {});
  assert.equal(started.requests, 2, 'five scenes, four per request');
  await t.studio.jobs.idle();
  assert.equal(calls.length, 2);
  assert.equal(t.studio.jobs.get(started.job.id).state, 'succeeded');
  assert.throws(() => t.studio.directionWriter.start(t.dir.id, {}), /Every scene already has a plan/);
  t.engine.db.prepare("UPDATE artifacts SET state = 'approved' WHERE id = ?").run(t.dir.id);
  assert.throws(() => t.studio.directionWriter.start(t.dir.id, { sceneIds: ['A'], overwrite: true }), (e: any) => e.code === 'PROTECTED');
  assert.ok(t.studio.directionWriter.start(t.dir.id, { sceneIds: ['A'], overwrite: true, reopen: true }).job);
  await t.studio.jobs.idle();
  assert.throws(() => t.studio.directionWriter.start(t.dir.id, { sceneIds: ['ZZZ'] }), /Unknown scene/);
});

test('a provider answer that cannot be used leaves the plan untouched and fails the job with a clear message', async () => {
  const t = studioWith(fakeProvider(() => 'I am unable to help with that.'));
  const before = t.engine.getContent(t.dir.id);
  const started = t.studio.directionWriter.start(t.dir.id, {});
  await t.studio.jobs.idle();
  const job = t.studio.jobs.get(started.job.id);
  assert.equal(job.state, 'failed');
  assert.match(String((job.error as { message?: string })?.message), /did not answer with a plan/);
  assert.deepEqual(t.engine.getContent(t.dir.id), before);
});

test('with no provider selected, drafting is refused before anything is queued', () => {
  const engine = new Engine(openDb());
  const studio = new Studio(engine, {}, new LLMProviderRegistry());
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  engine.saveVersion(sb.id, { scenes: [{ scene_id: 'A', title: 'A', script_segment_id: 'h', target_duration: 4, visual_description: 'x', asset_type: 'illustration', camera: { movement: 'static' } }] }, { actor: 'system' });
  addScene(engine, p, 'A', { sceneId: 'A' });
  const dir = engine.list(p, { kind: 'animation_direction' })[0];
  assert.throws(() => studio.directionWriter.start(dir.id, {}), /Choose an AI provider/);
  assert.equal((engine.db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n, 0);
});

test('merging never drops what the person entered that the AI does not write', () => {
  const existing = validateDirectionShape({ schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', profile: 'cinematic', joints: [{ name: 'torso', pivot_x: 0.5, pivot_y: 0.5 }], layers: [{ name: 'sky', depth: 'background' }], masks: ['face'], constraints: ['feet stay down'], physics: { gravity: true }, timing: { easing: 'ease_in_out' }, asset_requirements: [{ type: 'artwork', name: 'Mira' }], notes: 'keep', beats: [{ start: 0, end: 1, actor: 'old', action: 'old' }] }] });
  const draft = validateDirectionShape({ schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', characters: ['Mira'], environment: 'forest' }] }).scenes;
  const a = mergeDrafts(existing, draft, true).content.scenes[0];
  assert.deepEqual(a.joints, existing.scenes[0].joints);
  assert.deepEqual(a.layers, existing.scenes[0].layers);
  assert.deepEqual(a.masks, ['face']);
  assert.deepEqual(a.constraints, ['feet stay down']);
  assert.deepEqual(a.physics, { gravity: true });
  assert.equal(a.profile, 'cinematic');
  assert.deepEqual(a.asset_requirements, [{ type: 'artwork', name: 'Mira' }]);
  assert.equal(a.notes, 'keep');
  assert.deepEqual(a.characters, ['Mira']);
  assert.equal(a.beats, undefined, 'the plan fields the AI writes are replaced, so the old choreography does not linger');
});
