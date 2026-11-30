import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../src/db.ts';
import { Engine } from '../src/engine.ts';
import { buildApi } from '../src/api.ts';
import { newResearchContent } from '../src/studios/research.ts';

async function rig() {
  const engine = new Engine(openDb());
  const app = buildApi(engine);
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload: payload as never });
    return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
  };
  const ok = async (p: Promise<{ status: number; json: any }>) => { const r = await p; assert.ok(r.status < 300, JSON.stringify(r.json)); return r.json; };
  const p = await ok(call('POST', '/projects', { name: 'Story', languages: ['en'], formats: ['vertical_9x16'] }));
  const art = (k: string) => engine.list(p.id, { kind: k as never })[0];
  const research = { ...newResearchContent('Story'), sources: [{ id: 's1', url: 'https://example.org' }], checklist: newResearchContent('x').checklist.map((k) => ({ ...k, done: true })) };
  await ok(call('PUT', `/artifacts/${art('research').id}/content`, { content: research }));
  await ok(call('POST', `/artifacts/${art('research').id}/submit`));
  await ok(call('POST', `/artifacts/${art('research').id}/approve`, {}));
  const script = (ids: string[], text = (i: number) => `Scene ${i} of the old lantern story.`) => ({ title: 'Story', lang: 'en', preset: 'short_45_60', sections: ids.map((id, i) => ({ id, kind: i === 0 ? 'hook' : i === ids.length - 1 ? 'cta' : 'main', text: text(i) })) });
  const approveScript = async (content: unknown, reopen = false) => {
    await ok(call('PUT', `/artifacts/${art('script_base').id}/content`, { content, reopen }));
    await ok(call('POST', `/artifacts/${art('script_base').id}/submit`));
    await ok(call('POST', `/artifacts/${art('script_base').id}/approve`, {}));
  };
  return { engine, call, ok, art, script, approveScript };
}

test('after the script is regenerated with different sections, the storyboard can be updated and then submitted (it used to be stuck)', async () => {
  const t = await rig();
  await t.approveScript(t.script(Array.from({ length: 11 }, (_, i) => `a${i}`)));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/seed-storyboard`, {}));
  assert.equal((await t.ok(t.call('GET', `/artifacts/${t.art('storyboard').id}`))).content.scenes.length, 11);
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/approve`, {}));
  await t.approveScript(t.script(['b0', 'b1', 'b2', 'b3']), true);
  assert.equal(t.art('storyboard').state, 'needs_revision');
  // the two old ways out are refused, which is what left the person stuck
  assert.equal((await t.call('POST', `/artifacts/${t.art('storyboard').id}/seed-storyboard`, {})).status, 422);
  const stuck = await t.call('POST', `/artifacts/${t.art('storyboard').id}/submit`);
  assert.equal(stuck.status, 422);
  assert.match(JSON.stringify(stuck.json), /sections that do not exist/);
  const r = await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/reconcile-storyboard`, {}));
  assert.deepEqual([r.kept, r.dropped, r.added], [0, 11, 4]);
  const sb = (await t.ok(t.call('GET', `/artifacts/${t.art('storyboard').id}`))).content;
  assert.equal(sb.scenes.length, 4);
  assert.deepEqual(new Set(sb.scenes.map((s: any) => s.script_segment_id)), new Set(['b0', 'b1', 'b2', 'b3']));
  // scene artwork artifacts follow: one per current scene, none left for the dropped ones
  assert.equal(t.engine.list(t.art('storyboard').project_id, { kind: 'scene_asset' }).length, 4);
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/approve`, {}));
  assert.equal(t.art('storyboard').state, 'approved');
});

test('updating keeps scenes whose section still exists, with the person\'s own edits and ids', async () => {
  const t = await rig();
  await t.approveScript(t.script(['x0', 'x1', 'x2', 'x3']));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/seed-storyboard`, {}));
  const before = (await t.ok(t.call('GET', `/artifacts/${t.art('storyboard').id}`))).content;
  before.scenes[0].visual_description = 'My own lantern drawing brief';
  await t.ok(t.call('PUT', `/artifacts/${t.art('storyboard').id}/content`, { content: before }));
  const keptId = before.scenes[0].scene_id;
  // x3 is removed, x4 is new, x0..x2 stay
  await t.approveScript(t.script(['x0', 'x1', 'x2', 'x4'], (i) => `Scene ${i} of the old lantern story, rewritten a little.`), true);
  const r = await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/reconcile-storyboard`, {}));
  assert.equal(r.kept, 3);
  assert.equal(r.dropped, 1);
  assert.equal(r.added, 1);
  const after = (await t.ok(t.call('GET', `/artifacts/${t.art('storyboard').id}`))).content;
  assert.equal(after.scenes[0].scene_id, keptId);
  assert.equal(after.scenes[0].visual_description, 'My own lantern drawing brief');
  assert.deepEqual(after.scenes.map((s: any) => s.script_segment_id), ['x0', 'x1', 'x2', 'x4']);
});

test('updating needs an approved script, and an approved storyboard is protected until reopened', async () => {
  const t = await rig();
  await t.ok(t.call('PUT', `/artifacts/${t.art('script_base').id}/content`, { content: t.script(['y0', 'y1']) }));
  assert.equal((await t.call('POST', `/artifacts/${t.art('storyboard').id}/reconcile-storyboard`, {})).status, 409);
  await t.ok(t.call('POST', `/artifacts/${t.art('script_base').id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${t.art('script_base').id}/approve`, {}));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/seed-storyboard`, {}));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/approve`, {}));
  const r = await t.call('POST', `/artifacts/${t.art('storyboard').id}/reconcile-storyboard`, {});
  assert.equal(r.status, 409, 'approved work is not rewritten without reopening');
  assert.equal(t.art('storyboard').state, 'approved');
});

test('a language version made from the old script is updated, then the whole route to the storyboard opens again', async () => {
  const t = await rig();
  const lang = () => t.art('script_lang');
  await t.approveScript(t.script(Array.from({ length: 11 }, (_, i) => `a${i}`)));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/seed-from-base`));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/approve`, {}));
  await t.approveScript(t.script(['b0', 'b1', 'b2', 'b3']), true);
  assert.equal(lang().state, 'needs_revision');
  // the old ways out: reseeding is refused, and submitting the stale version names the missing sections
  assert.equal((await t.call('POST', `/artifacts/${lang().id}/seed-from-base`)).status, 422);
  const stuck = await t.call('POST', `/artifacts/${lang().id}/submit`);
  assert.equal(stuck.status, 422);
  assert.match(JSON.stringify(stuck.json), /Missing adapted text/);
  const r = await t.ok(t.call('POST', `/artifacts/${lang().id}/reconcile-language`));
  assert.deepEqual([r.kept, r.dropped, r.added], [0, 11, 4]);
  await t.ok(t.call('POST', `/artifacts/${lang().id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/approve`, {}));
  // with the script step approved again, the storyboard can be drafted
  await t.ok(t.call('POST', `/artifacts/${t.art('storyboard').id}/seed-storyboard`, {}));
  assert.equal((await t.ok(t.call('GET', `/artifacts/${t.art('storyboard').id}`))).content.scenes.length, 4);
});

test('updating a language keeps adapted sections that still exist, and still warns that they came from an older base', async () => {
  const t = await rig();
  const lang = () => t.art('script_lang');
  await t.approveScript(t.script(['x0', 'x1', 'x2']));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/seed-from-base`));
  const cur = (await t.ok(t.call('GET', `/artifacts/${lang().id}`))).content;
  cur.sections[0].text = 'My own wording for the first line.';
  await t.ok(t.call('PUT', `/artifacts/${lang().id}/content`, { content: cur }));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${lang().id}/approve`, {}));
  await t.approveScript(t.script(['x0', 'x1', 'x3']), true);
  const r = await t.ok(t.call('POST', `/artifacts/${lang().id}/reconcile-language`));
  assert.deepEqual([r.kept, r.dropped, r.added], [2, 1, 1]);
  const after = (await t.ok(t.call('GET', `/artifacts/${lang().id}`))).content;
  assert.deepEqual(after.sections.map((s: any) => s.id), ['x0', 'x1', 'x3']);
  assert.equal(after.sections[0].text, 'My own wording for the first line.');
  const submitted = await t.ok(t.call('POST', `/artifacts/${lang().id}/submit`));
  assert.ok(submitted.warnings.some((w: string) => /older version of the base script/.test(w)), JSON.stringify(submitted.warnings));
});

test('an approved language version is not rewritten by updating it', async () => {
  const t = await rig();
  await t.approveScript(t.script(['z0', 'z1']));
  await t.ok(t.call('POST', `/artifacts/${t.art('script_lang').id}/seed-from-base`));
  await t.ok(t.call('POST', `/artifacts/${t.art('script_lang').id}/submit`));
  await t.ok(t.call('POST', `/artifacts/${t.art('script_lang').id}/approve`, {}));
  assert.equal((await t.call('POST', `/artifacts/${t.art('script_lang').id}/reconcile-language`)).status, 409);
  assert.equal(t.art('script_lang').state, 'approved');
});
