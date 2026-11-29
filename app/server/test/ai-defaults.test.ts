import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { buildApi } from '../src/api.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { profileReasoning, profileRecommendation } from '../src/ai-profiles.ts';
import { AI_STAGES } from '../src/llm-settings.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

function world(config: Record<string, unknown> = {}) {
  const engine = new Engine(openDb());
  const seen: { reasoning?: string; model?: string }[] = [];
  const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string; reasoning?: string; model?: string }) { seen.push({ reasoning: a.reasoning, model: a.model }); return JSON.stringify({ scenes: [...a.prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'static', environment: 'x' })) }); } } as unknown as TextLLMProvider;
  const llm = new LLMProviderRegistry(); llm.register(provider); llm.setActive('fake');
  const cfg: Record<string, unknown> = { ...config };
  const studio = new Studio(engine, cfg, llm);
  const app = buildApi(engine, cfg, llm);
  const p = createProject(engine, { name: 'T', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  const scenes = ['A', 'B'].map((id) => ({ scene_id: id, title: id, script_segment_id: 'h', target_duration: 4, visual_description: id, asset_type: 'illustration', camera: { movement: 'static' } }));
  engine.saveVersion(sb.id, { scenes }, { actor: 'system' });
  for (const s of scenes) addScene(engine, p, s.title, { sceneId: s.scene_id });
  return { engine, studio, app, seen, cfg, dir: engine.list(p, { kind: 'animation_direction' })[0], p };
}

test('profiles only set reasoning effort, never invent models; balanced sends nothing', () => {
  assert.equal(profileReasoning('balanced', 'direction'), undefined);
  assert.equal(profileReasoning(undefined, 'direction'), undefined);
  assert.equal(profileReasoning('custom', 'direction'), undefined);
  assert.ok(AI_STAGES.every((s) => profileReasoning('economy', s) === 'low'));
  assert.equal(profileReasoning('quality', 'script'), 'high');
  assert.equal(profileReasoning('quality', 'research'), undefined, 'research stays at the default');
  assert.match(profileRecommendation('quality', 'research').why, /provider default/i);
  assert.ok(AI_STAGES.includes('animation'));
});

test('precedence: this generation, then the stage setting, then the profile, then the provider default; each source is reported', async () => {
  const w = world({ aiProfile: 'economy', aiReasoning: { direction: 'high' } });
  const by = (stage: string) => w.studio.assignments().find((a) => a.stage === stage)!;
  assert.deepEqual([by('direction').reasoning, by('direction').reasoning_source], ['high', 'stage setting']);
  assert.deepEqual([by('script').reasoning, by('script').reasoning_source], ['low', 'economy profile']);
  w.studio.config.aiProfile = 'balanced'; w.cfg.aiProfile = 'balanced'; // the app updates both copies when settings change
  assert.deepEqual([by('script').reasoning, by('script').reasoning_source], [null, 'provider default']);
  const api = (await w.app.inject({ url: '/ai/assignments' })).json();
  assert.equal(api.profile, 'balanced');
  assert.deepEqual(api.profiles.map((p: { id: string }) => p.id), ['economy', 'balanced', 'quality', 'custom']);
  assert.ok(api.notes.some((n: string) => /Models are never recommended/.test(n)));
  // a per-generation override beats the stage setting and is what the provider receives
  w.studio.config.aiReasoning = { direction: 'high' };
  const started = w.studio.directionWriter.start(w.dir.id, { sceneIds: ['A'], ai: { reasoning: 'low', model: 'special-model' } });
  await w.studio.jobs.idle();
  assert.equal(w.studio.jobs.get(started.job.id).state, 'succeeded');
  assert.deepEqual(w.seen[0], { reasoning: 'low', model: 'special-model' });
  // without an override the stage setting applies
  w.studio.directionWriter.start(w.dir.id, { sceneIds: ['B'] });
  await w.studio.jobs.idle();
  assert.equal(w.seen[1].reasoning, 'high');
});

test('overrides are validated, and a setting that changes after a job was queued refuses it instead of silently using another', async () => {
  const w = world({ aiProfile: 'economy' });
  assert.throws(() => w.studio.directionWriter.start(w.dir.id, { sceneIds: ['A'], ai: { reasoning: 'ludicrous' } }), /Reasoning effort is one of/);
  assert.throws(() => w.studio.directionWriter.start(w.dir.id, { sceneIds: ['A'], ai: { provider: 'other' } }), /only set a model and a reasoning/);
  const queued = w.studio.directionWriter.start(w.dir.id, { sceneIds: ['A'] }); // economy => low, pinned
  w.studio.config.aiProfile = 'quality';
  await w.studio.jobs.idle();
  assert.equal(w.studio.jobs.get(queued.job.id).state, 'failed', 'the profile changed after queuing');
  assert.equal(w.seen.length, 0, 'nothing was sent with a different setting');
  const pinned = w.studio.directionWriter.start(w.dir.id, { sceneIds: ['A'], ai: { reasoning: 'high' } });
  w.studio.config.aiProfile = 'economy';
  await w.studio.jobs.idle();
  assert.equal(w.studio.jobs.get(pinned.job.id).state, 'succeeded', 'an explicit override is what was asked for, whatever the profile does later');
  assert.equal(w.seen[0].reasoning, 'high');
});

test('the profile is saved through the settings endpoint and validated', async () => {
  const w = world();
  assert.equal((await w.app.inject({ method: 'PUT', url: '/llm/config', payload: { aiProfile: 'nonsense' } })).statusCode, 422);
});
