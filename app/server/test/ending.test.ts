import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject } from '../src/pipeline.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { newResearchContent } from '../src/studios/research.ts';
import { ENDING_IDS, ENDINGS, resolveEnding, promoPhrase } from '../src/studios/ending.ts';
import { buildScriptPrompt, parseScriptAnswer } from '../src/research/scriptwriter.ts';
import type { ScriptBrief } from '../src/research/scriptwriter.ts';
import { scriptReadiness, validateScriptShape } from '../src/studios/script.ts';
import { draftScenes } from '../src/studios/storyboard.ts';
import { buildAdaptationPrompt } from '../src/studios/locales.ts';
import type { TextLLMProvider } from '../src/providers/llm/types.ts';

const brief = (o: Partial<ScriptBrief> = {}): ScriptBrief => ({ topic: 'The lantern keeper', facts: [], lang: 'en', langName: 'English', seconds: 30, scenes: 5, words: 70, formats: ['vertical_9x16'], category: 'Mythology and Folklore', ...o });
const answer = (kinds: string[], extra: Record<string, unknown> = {}, lastText = 'The light is still there, if you know where to look.') => JSON.stringify({ title: 'Lantern', characters: [], ...extra, sections: kinds.map((kind, i) => ({ kind, text: i === kinds.length - 1 ? lastText : `Section ${i} of the story.`, visual: { setting: `place ${i}`, action: 'a lantern sways' } })) });
const parse = (a: string, o: Record<string, unknown> = {}, dropped: string[] = []) => parseScriptAnswer(a, { title: 'The lantern keeper', lang: 'en', seconds: 30, category: 'Mythology and Folklore', ...o } as never, dropped);

test('every ending style is in one catalog with a description, and Automatic is the recommended default', () => {
  assert.deepEqual([...ENDING_IDS], ['automatic', 'natural_closing', 'resolution', 'reflection', 'conclusion', 'final_reveal', 'cliffhanger', 'open_ending', 'takeaway', 'cinematic_outro', 'loop_ending', 'call_to_action']);
  for (const id of ENDING_IDS) assert.ok(ENDINGS[id].label && ENDINGS[id].description.length > 20, id);
  assert.match(ENDINGS.automatic.description, /Recommended/);
});

test('Automatic picks a natural ending from the category and never a call to action', () => {
  assert.equal(resolveEnding('automatic', 'Mythology and Folklore'), 'reflection');
  assert.equal(resolveEnding('automatic', 'Horror stories'), 'cliffhanger');
  assert.equal(resolveEnding('automatic', 'Educational how-to'), 'takeaway');
  assert.equal(resolveEnding('automatic', 'Unsolved mystery'), 'final_reveal');
  assert.equal(resolveEnding('automatic', 'Something unusual'), 'natural_closing');
  assert.equal(resolveEnding('cliffhanger', 'Educational'), 'cliffhanger', 'a chosen style is never overridden');
  for (const c of ['Folklore', 'Horror', 'Documentary', 'Educational', 'History', 'Mystery', 'Cinema', 'Short-form']) assert.notEqual(resolveEnding('automatic', c), 'call_to_action');
});

test('the script prompt asks for a closing, not a call to action, and bans promotional phrases unless that ending is chosen', () => {
  const p = buildScriptPrompt(brief());
  assert.doesNotMatch(p, /End with a "cta" section/);
  assert.match(p, /"closing" section/);
  assert.match(p, /hook\|setup\|development\|climax\|closing/);
  assert.doesNotMatch(p, /hook\|intro\|main\|payoff\|cta/);
  assert.match(p, /Do NOT write a call to action/);
  assert.match(p, /like and subscribe/);
  assert.match(p, /Genre notes[^\n]*folklore/i, 'Automatic carries the genre guidance');
  assert.match(p, /ending_style/, 'Automatic asks the writer to name its choice');
  const refl = buildScriptPrompt(brief({ ending: 'reflection' }));
  assert.match(refl, /Ending style: Reflection/);
  assert.doesNotMatch(refl, /ending_style/);
  const cta = buildScriptPrompt(brief({ ending: 'call_to_action' }));
  assert.match(cta, /Ending style: Call to Action/);
  assert.doesNotMatch(cta, /Do NOT write a call to action/);
});

test('the parser accepts a natural ending with no call to action, and keeps "cta" only when that ending was chosen', () => {
  const natural = parse(answer(['hook', 'setup', 'development', 'climax', 'closing']));
  assert.equal(natural.sections.at(-1)!.kind, 'closing');
  assert.ok(!natural.sections.some((s) => s.kind === 'cta'));
  assert.doesNotThrow(() => validateScriptShape(natural));
  assert.equal(natural.ending_style, 'reflection', 'Automatic resolved from the folklore category when the writer named nothing');
  // a stray "cta" the writer was told not to write becomes a closing; no other section is ever a cta
  const stray = parse(answer(['hook', 'cta', 'main', 'cta']));
  assert.deepEqual(stray.sections.map((s) => s.kind), ['hook', 'main', 'main', 'closing']);
  const wanted = parse(answer(['hook', 'main', 'closing'], {}, 'Follow for more folk tales.'), { ending: 'call_to_action' });
  assert.equal(wanted.sections.at(-1)!.kind, 'cta');
  assert.equal(wanted.ending_style, 'call_to_action');
  // Automatic uses the writer's own choice, but never a promotional one
  assert.equal(parse(answer(['hook', 'main', 'closing'], { ending_style: 'final_reveal' })).ending_style, 'final_reveal');
  const dropped: string[] = [];
  assert.equal(parse(answer(['hook', 'main', 'closing'], { ending_style: 'call_to_action' }), {}, dropped).ending_style, 'reflection');
  assert.ok(dropped.some((d) => /ending style/.test(d)));
  assert.equal(parse(answer(['hook', 'main', 'closing']), { ending: 'cliffhanger' }).ending_style, 'cliffhanger', 'a chosen style is kept as chosen');
});

test('validation accepts a closing, still accepts old CTA scripts, and warns only about promotional language the ending did not ask for', () => {
  const base = { title: 't', lang: 'en', preset: 'short_lt30' as const };
  const closing = { ...base, sections: [{ id: 'a', kind: 'hook' as const, text: 'A lantern burns in the dark.' }, { id: 'b', kind: 'closing' as const, text: 'It burns still.' }] };
  const r = scriptReadiness(validateScriptShape(closing), [], 150);
  assert.deepEqual(r.errors, []);
  assert.ok(!r.warnings.some((w) => /CTA/.test(w)), 'no warning for a missing call to action');
  const legacy = { ...base, sections: [{ id: 'a', kind: 'hook' as const, text: 'A lantern burns in the dark.' }, { id: 'b', kind: 'cta' as const, text: 'Follow for more folk tales.' }] };
  const lr = scriptReadiness(validateScriptShape(legacy), [], 150);
  assert.deepEqual(lr.errors, []);
  assert.ok(!lr.warnings.some((w) => /promotional/.test(w)), 'an existing call-to-action scene is left alone');
  const promo = { ...closing, sections: [closing.sections[0], { id: 'b', kind: 'closing' as const, text: 'Like and subscribe for more.' }] };
  assert.ok(scriptReadiness(validateScriptShape(promo), [], 150).warnings.some((w) => /promotional/.test(w)));
  assert.ok(!scriptReadiness(validateScriptShape({ ...promo, ending_style: 'call_to_action' }), [], 150).warnings.some((w) => /promotional/.test(w)), 'allowed when the call to action was chosen');
  assert.ok(!scriptReadiness(validateScriptShape({ ...closing, sections: [closing.sections[0], { id: 'b', kind: 'closing' as const, text: 'What did the keeper really see that night?' }] }), [], 150).warnings.some((w) => /promotional/.test(w)), 'a meaningful question about the story is not a call to action');
  assert.throws(() => validateScriptShape({ ...closing, ending_style: 'dance' }), (e: any) => e.code === 'VALIDATION');
  assert.equal(promoPhrase('Please share this video with a friend'), 'share this video');
  assert.equal(promoPhrase('The keeper walked home.'), null);
});

test('the storyboard\'s closing scene follows the ending style; old call-to-action scenes are drawn exactly as before', () => {
  const sections = [{ id: 's1', kind: 'hook' as const, text: 'A lantern burns.', visual: { setting: 'a forest', action: 'a lantern sways' } }, { id: 's2', kind: 'main' as const, text: 'Travellers came.', visual: { setting: 'a path', action: 'walking' } }, { id: 's3', kind: 'closing' as const, text: 'It burns still.', visual: { setting: 'the clearing', action: 'the keeper rests' } }];
  const base = { title: 't', lang: 'en', preset: 'short_lt30' as const, sections };
  const sb = draftScenes({ ...base, ending_style: 'reflection' }, 'Folklore', { samples: [] });
  const last = sb.scenes.at(-1)!;
  assert.match(last.visual_description, /Closing \(Reflection\)/);
  assert.equal(last.camera.movement, 'pullback');
  assert.notEqual(last.asset_type, 'text_overlay');
  assert.ok(!/subscribe|icon|overlay/i.test(last.visual_description));
  assert.ok(!/Closing \(/.test(sb.scenes[0].visual_description), 'only the final scene is touched');
  assert.deepEqual(sb.scenes.map((s) => s.script_segment_id), ['s1', 's2', 's3'], 'script section ids are kept');
  assert.match(draftScenes({ ...base, ending_style: 'reflection' }, 'Folklore', { samples: [], ending: 'cliffhanger' }).scenes.at(-1)!.visual_description, /Closing \(Cliffhanger\)/, 'the chosen style wins over the script\'s');
  // an old script's call to action keeps its old treatment and wording
  const old = draftScenes({ ...base, sections: [...sections.slice(0, 2), { id: 's3', kind: 'cta' as const, text: 'Follow for more.' }] }, 'Folklore', { samples: [] });
  assert.equal(old.scenes.at(-1)!.asset_type, 'text_overlay');
  assert.ok(!/Closing \(/.test(old.scenes.at(-1)!.visual_description));
});

test('the localization prompt keeps the intended ending and does not invite a call to action', () => {
  const target = { code: 'tl', name: 'Tagalog', bcp47: 'fil-PH', default_wpm: 150, builtin: 1 } as never;
  const closing = buildAdaptationPrompt({ target, baseLang: 'en', title: 't', sections: [{ id: 'a', kind: 'hook', text: 'x' }, { id: 'b', kind: 'closing', text: 'y' }], ending: 'reflection' });
  assert.match(closing, /not a call to action/);
  assert.match(closing, /Intended ending style: Reflection/);
  const cta = buildAdaptationPrompt({ target, baseLang: 'en', title: 't', sections: [{ id: 'a', kind: 'hook', text: 'x' }, { id: 'b', kind: 'cta', text: 'Follow' }] });
  assert.match(cta, /last section is a call to action/);
});

// ---- Creative Studio integration ----
function rig() {
  const seen = { script: [] as string[], direction: [] as string[], failDirection: false };
  const provider = { id: 'fake', name: 'Fake', kind: 'text', terms: {}, async healthCheck() { return { ok: true, detail: 'ok', checkedAt: '' }; },
    async generateText(a: { prompt: string }) {
      if (/scene_id "/.test(a.prompt)) {
        seen.direction.push(a.prompt);
        if (seen.failDirection) { seen.failDirection = false; throw Object.assign(new Error('slow'), { code: 'RATE_LIMITED' }); }
        return JSON.stringify({ scenes: [...a.prompt.matchAll(/scene_id "(\w+)"/g)].map((m) => ({ scene_id: m[1], mode: 'animated', environment: 'a forest', beats: [{ at: 0, action: 'the lantern sways' }] })) });
      }
      seen.script.push(a.prompt);
      return answer(['hook', 'setup', 'development', 'closing'], { ending_style: 'reflection' }).replace(/"sections":\[/, '"sections":[').replace(/\{"kind"/g, '{"animation_plan":{"mode":"animated","duration":3,"beats":[{"start":0,"end":2,"actor":"k","action":"lifts the lantern"}]},"kind"');
    } } as unknown as TextLLMProvider;
  const registry = new LLMProviderRegistry(); registry.register(provider); registry.setActive('fake');
  const engine = new Engine(openDb());
  const studio = new Studio(engine, { creativeGate: 'enforce' }, registry);
  const p = createProject(engine, { name: 'T', category: 'Mythology and Folklore', languages: ['en'], formats: ['vertical_9x16'] });
  const art = (k: string) => engine.list(p, { kind: k as never })[0];
  const research = { ...newResearchContent('The lantern keeper'), sources: [{ id: 's1', url: 'https://example.org' }], checklist: newResearchContent('x').checklist.map((k) => ({ ...k, done: true })) };
  engine.saveVersion(art('research').id, research, { actor: 'user' }); engine.submitForReview(art('research').id, 'user'); engine.approve(art('research').id, { actor: 'user' });
  const run = async (o: Record<string, unknown> = {}) => { const r = studio.creative.start(p, { config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'animated' }, ...((o.config as object) ?? {}) }, ...o, ...(o.config ? { config: { seconds: 20, scenes: 4, animatedSvg: { mode: 'animated' }, ...(o.config as object) } } : {}) }); await studio.jobs.idle(); return { ...r, job: studio.jobs.get(r.job.id) }; };
  return { engine, studio, p, art, seen, run };
}

test('Ending Style defaults to Automatic, is validated, persists, and is shown with descriptions', () => {
  const t = rig();
  const cfg = t.studio.creativeConfig.config(t.p);
  assert.equal(cfg.ending, 'automatic');
  assert.deepEqual(cfg.ending_styles.map((e) => e.id), [...ENDING_IDS]);
  assert.ok(cfg.ending_styles.every((e) => e.description));
  assert.throws(() => t.studio.creativeConfig.save(t.p, { ending: 'dance' }), (e: any) => e.code === 'VALIDATION');
  assert.equal(t.studio.creativeConfig.save(t.p, { ending: 'cliffhanger' }).ending, 'cliffhanger');
  assert.equal(new Studio(t.engine, {}, undefined).creativeConfig.config(t.p).ending, 'cliffhanger', 'read back by a fresh service on the same database');
});

test('Generate All carries the ending through the script, the storyboard and the motion request, stores it in the snapshot, and keeps it on retry', async () => {
  const t = rig();
  t.seen.failDirection = true;
  const first = await t.run({ config: { ending: 'reflection' } });
  assert.equal(first.job.state, 'failed', 'the motion request failed once');
  assert.equal((first.job.params as any).snapshot.config.ending, 'reflection');
  assert.match(t.seen.script[0], /Ending style: Reflection/);
  const retry = t.studio.jobs.retry(first.job.id);
  await t.studio.jobs.idle();
  const done = t.studio.jobs.get(retry.id);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal((done.params as any).snapshot.config.ending, 'reflection', 'the retry keeps the original snapshot');
  assert.equal(t.seen.script.length, 1, 'the finished script is not written again');
  const script = t.engine.getContent(t.art('script_base').id) as any;
  assert.equal(script.ending_style, 'reflection');
  assert.equal(script.sections.at(-1).kind, 'closing');
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  assert.match(sb.scenes.at(-1).visual_description, /Closing \(Reflection\)/);
  assert.deepEqual(sb.scenes.map((s: any) => s.script_segment_id), script.sections.map((s: any) => s.id));
  const motion = t.seen.direction.at(-1)!;
  assert.match(motion, /For the last scene, the final scene is a reflection ending: Gentle environmental movement and a gradual camera pullback/);
  assert.equal(['script_base', 'storyboard', 'animation_direction'].some((k) => t.art(k).state === 'approved'), false, 'nothing was approved');
});

test('changing the ending marks only the stages it affects as made with other settings and leaves approved work alone; the closing scene can be redrafted alone', async () => {
  const t = rig();
  await t.run({ config: { ending: 'natural_closing' } });
  assert.deepEqual(t.studio.creativeConfig.config(t.p).stale, { script: false, storyboard: false, direction: false });
  const before = JSON.stringify(t.engine.list(t.p).map((a) => [a.id, a.state, a.current_version_id]));
  const cfg = t.studio.creativeConfig.save(t.p, { ending: 'cliffhanger' });
  assert.deepEqual(cfg.stale, { script: true, storyboard: true, direction: true });
  assert.equal(JSON.stringify(t.engine.list(t.p).map((a) => [a.id, a.state, a.current_version_id])), before, 'no artifact changed state or version');
  // redraft only the closing scene in the storyboard (no AI request), leaving the other scenes exactly as they were
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  const lastId = sb.scenes.at(-1).scene_id;
  const scriptCalls = t.seen.script.length, directionCalls = t.seen.direction.length;
  const r = await t.run({ stages: ['storyboard'], sceneIds: [lastId], replace: true });
  assert.equal(r.job.state, 'succeeded', JSON.stringify(r.job.error));
  const after = t.engine.getContent(t.art('storyboard').id) as any;
  assert.match(after.scenes.at(-1).visual_description, /Closing \(Cliffhanger\)/);
  for (let i = 0; i < after.scenes.length - 1; i++) assert.deepEqual(after.scenes[i], sb.scenes[i]);
  assert.equal(t.seen.script.length + t.seen.direction.length, scriptCalls + directionCalls, 'no AI request for the closing scene redraft');
});

test('an existing script with a call-to-action scene keeps working through the storyboard and approval', async () => {
  const t = rig();
  const legacy = { title: 'Old', lang: 'en', preset: 'short_lt30', target_seconds: 20, sections: [{ id: 's1', kind: 'hook', text: 'A lantern burns.', visual: { setting: 'forest', action: 'sway' } }, { id: 's2', kind: 'main', text: 'Travellers came.', visual: { setting: 'path', action: 'walk' } }, { id: 's3', kind: 'cta', text: 'Follow for more folk tales.', visual: { setting: 'clearing', action: 'rest' } }] };
  t.studio.save(t.art('script_base').id, legacy, { actor: 'user' });
  await t.studio.submit(t.art('script_base').id, 'user');
  t.studio.approve(t.art('script_base').id);
  t.studio.seedStoryboard(t.art('storyboard').id);
  const sb = t.engine.getContent(t.art('storyboard').id) as any;
  assert.equal(sb.scenes.at(-1).asset_type, 'text_overlay', 'unchanged treatment');
  assert.ok(!/Closing \(/.test(sb.scenes.at(-1).visual_description));
  assert.equal((t.engine.getContent(t.art('script_base').id) as any).sections.at(-1).kind, 'cta', 'the call-to-action scene was not converted');
});

test('the external AI prompt and the manual import both respect the saved ending', () => {
  const t = rig();
  t.studio.creativeConfig.save(t.p, { ending: 'open_ending', seconds: 30, scenes: 5 });
  const prompt = t.studio.writer.prompt(t.art('script_base').id, { seconds: 30, scenes: 5 });
  assert.match(prompt, /Ending style: Open Ending/);
  const r = t.studio.writer.importText(t.art('script_base').id, { text: answer(['hook', 'setup', 'development', 'climax', 'closing']), seconds: 30, scenes: 5 }) as any;
  const script = t.engine.getContent(t.art('script_base').id) as any;
  assert.equal(script.ending_style, 'open_ending');
  assert.equal(script.sections.at(-1).kind, 'closing');
  assert.ok(r.sections === 5);
});
