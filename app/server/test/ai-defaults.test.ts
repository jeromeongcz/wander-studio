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

test('benchmark report is measured from the ledger and jobs; unavailable tokens are not zero; a comparison needs confirmation and records each run', async () => {
  const w = world();
  const { recordUsage } = await import('../src/ai-usage.ts');
  const row = (over: Record<string, unknown>) => recordUsage(w.engine, { project_id: w.p, job_id: null, stage: 'direction', provider: 'fake', model: 'm1', reasoning: 'low', input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: null, duration_ms: 1000, ok: 1, error_code: null, ...over } as never);
  row({ duration_ms: 1000 }); row({ duration_ms: 3000, input_tokens: 100, output_tokens: 40 }); row({ duration_ms: 2000, ok: 0, error_code: 'PROVIDER_ERROR' });
  const r = (await w.app.inject({ url: '/ai/benchmark' })).json();
  const g = r.measured[0];
  assert.deepEqual({ calls: g.calls, failed: g.failed, rate: g.success_rate, codes: g.error_codes, median: g.duration_ms.median, max: g.duration_ms.max }, { calls: 3, failed: 1, rate: 0.667, codes: { PROVIDER_ERROR: 1 }, median: 2000, max: 3000 });
  assert.deepEqual(g.tokens, { reported_calls: 1, unavailable_calls: 2, input: 100, output: 40 }, 'two calls reported nothing: unavailable, not zero');
  assert.ok(r.notes.some((n: string) => /No provider here reports cost/.test(n)));
  // comparison: refused without confirmation; with it, the same request runs once per setting and is recorded
  assert.equal((await w.app.inject({ method: 'POST', url: '/ai/compare', payload: { candidates: [{ reasoning: 'low' }] } })).statusCode, 422);
  assert.equal((await w.app.inject({ method: 'POST', url: '/ai/compare', payload: { confirm: true, candidates: [] } })).statusCode, 422);
  const c = (await w.app.inject({ method: 'POST', url: '/ai/compare', payload: { confirm: true, project_id: w.p, candidates: [{ reasoning: 'low' }, { reasoning: 'high', model: 'm2' }] } })).json();
  assert.equal(c.results.length, 2);
  assert.deepEqual(c.results.map((x: { reasoning: string }) => x.reasoning), ['low', 'high']);
  assert.ok(c.results.every((x: { usable_scenes: number }) => x.usable_scenes === 2));
  assert.deepEqual(w.seen.map((s) => s.reasoning), ['low', 'high']);
  assert.equal((w.engine.db.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE stage = 'benchmark'").get() as { n: number }).n, 2);
});

test('a chosen model the provider no longer lists is warned about, never replaced; providers that cannot list say unchecked', async () => {
  const w = world({ videoModels: { direction: 'old-model', motion: 'new-model' }, videoModelsProvider: 'fake' });
  const unchecked = (await w.app.inject({ url: '/ai/assignments/check' })).json();
  assert.equal(unchecked.can_check, false);
  assert.ok(unchecked.stages.every((s: { status: string }) => s.status === 'unchecked'));
  const prov = (w.studio.llm.get('fake') as unknown) as { listModels?: () => Promise<{ id: string; name: string }[]> };
  prov.listModels = async () => [{ id: 'new-model', name: 'New' }];
  const checked = (await w.app.inject({ url: '/ai/assignments/check' })).json();
  const by = Object.fromEntries(checked.stages.map((s: { stage: string }) => [s.stage, s]));
  assert.equal(by.motion.status, 'available');
  assert.equal(by.direction.status, 'not offered by the provider now');
  assert.match(by.direction.warning, /nothing will be switched for you/);
  assert.equal(w.studio.assignments().find((a) => a.stage === 'direction')!.model, 'old-model', 'the choice is untouched');
});

test('a provider whose model list is only a fallback catalog is never warned about a model missing from it', async () => {
  const w = world({ videoModels: { direction: 'sonnet' }, videoModelsProvider: 'fake' });
  Object.assign(w.studio.llm.get('fake'), { catalogOnly: true, listModels: async () => [{ id: 'one-documented-id', name: 'One' }] });
  const r = (await w.app.inject({ url: '/ai/assignments/check' })).json();
  assert.equal(r.can_check, false);
  assert.ok(r.stages.every((s: { status: string; warning: string | null }) => s.status === 'unchecked' && !s.warning));
  assert.equal((await w.app.inject({ url: '/ai/assignments' })).json().discovery.can_list_models, false);
});

