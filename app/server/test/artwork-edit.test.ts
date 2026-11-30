import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';
import { replaceColour, optimizeSvg, transformLayer } from '../src/animation/svg-edit.ts';
import { parseArtwork } from '../src/animation/model.ts';

const clean = (x: string) => x.replace(/<!--[\s\S]*?-->/, '').replace(/<metadata>x<\/metadata>/, '');
const plain = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100"><!-- made by hand --><metadata>x</metadata>
  <g id="sky"><rect width="100" height="60" fill="#3366cc"/></g>
  <g id="hill"><path d="M0 60.123456 Q50 20.987654 100 60.5" fill="#336699" stroke="#3366cc"/></g>
  <g id="walker"><circle cx="50.123456" cy="70" r="5" fill="#cc3333"/></g></svg>`;

test('replace colour: exact or near, only fills, strokes and stops, and refused when nothing matches', () => {
  const exact = replaceColour(plain, '#3366cc', '#112233');
  assert.equal(exact.replaced, 2);
  assert.ok(exact.svg.includes('fill="#112233"') && exact.svg.includes('stroke="#112233"') && exact.svg.includes('fill="#336699"'));
  assert.equal(replaceColour(plain, '#3366cc', '#112233', 0.12).replaced, 3, 'a near colour joins in with a tolerance');
  assert.throws(() => replaceColour(plain, '#ffffff', '#000000'), /not used/);
  assert.throws(() => replaceColour(plain, 'blue', '#000000'), /#RRGGBB/);
  assert.throws(() => replaceColour(plain, '#3366cc', '#112233', 0.9), /0 to 0.3/);
});

test('optimize shrinks the markup and keeps every id and the picture; a clean file is refused', () => {
  const o = optimizeSvg(plain);
  assert.ok(o.bytes_after < o.bytes_before && !o.svg.includes('made by hand') && !o.svg.includes('<metadata'));
  assert.ok(o.svg.includes('60.12') && !o.svg.includes('60.123456'));
  assert.deepEqual([...parseArtwork(o.svg).ids.keys()].sort(), [...parseArtwork(clean(plain)).ids.keys()].sort(), 'the ids are untouched');
  assert.deepEqual(optimizeSvg(o.svg).changes, [], 'nothing more to do');
});

test('move and scale a layer: added in front of its own transform; a layer the motion moves is refused', () => {
  const moved = transformLayer(clean(plain), 'hill', { dx: 10, dy: -5 }, []);
  assert.match(moved.svg, /<g transform="translate\(10 -5\)" id="hill">/);
  const again = transformLayer(moved.svg, 'hill', { scale: 2, about: [50, 60] }, []);
  assert.match(again.svg, /transform="translate\(50 60\) scale\(2\) translate\(-50 -60\) translate\(10 -5\)"/);
  assert.doesNotThrow(() => parseArtwork(again.svg));
  assert.throws(() => transformLayer(plain, 'walker', { dx: 1 }, ['walker']), /moved by the animation/);
  assert.throws(() => transformLayer(plain, 'nope', { dx: 1 }, []), /no group called/);
  assert.throws(() => transformLayer(plain, 'hill', {}, []), /Choose a move or a scale/);
  assert.throws(() => transformLayer(plain, 'hill', { scale: 100 }, []), /0.1 to 10/);
});

test('through the API: every artwork edit is a new draft revision needing approval again, calls no provider, and keeps the motion', async () => {
  const engine = new Engine(openDb());
  let calls = 0;
  const llm = new LLMProviderRegistry();
  llm.register({ id: 'trip', name: 'T', kind: 'text', terms: {}, async healthCheck() { calls++; return { ok: true, detail: '', checkedAt: '' }; }, async generateText() { calls++; return ''; } } as never); llm.setActive('trip');
  const app = buildApi(engine, {}, llm);
  const project = createProject(engine, { name: 'E', languages: ['en'], formats: ['vertical_9x16'] });
  const board = engine.list(project, { kind: 'storyboard' })[0];
  engine.saveVersion(board.id, { scenes: [{ scene_id: 's', target_duration: 4, visual_description: 'x' }] });
  const base = `/artifacts/${board.id}/animated-svg`;
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: base + path, payload });
  const rec = async () => (await app.inject({ url: base })).json()[0];
  const motion = { duration: 4, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 4, value: [20, 0] }] }] };
  const imp = (await post('/0/import', { svg: clean(plain), animation: motion })).json();
  await post('/0/approve-artwork', { revision: imp.revision });
  const before = await rec();
  assert.equal(before.artworkApproved, true);
  const r1 = await post('/0/artwork/edit', { revision: before.revision, operation: 'replace-colour', from: '#3366cc', to: '#112233' });
  assert.equal(r1.statusCode, 200, r1.body);
  const after = await rec();
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.parentRevision, before.revision);
  assert.equal(after.artworkApproved, false, 'the changed artwork must be approved again');
  assert.deepEqual(after.animation, before.animation, 'the motion is kept');
  assert.ok(after.svg.includes('#112233') && !after.svg.includes('stroke="#3366cc"'));
  const r2 = await post('/0/artwork/edit', { revision: after.revision, operation: 'transform-layer', target: 'walker', dx: 5 });
  assert.equal(r2.statusCode, 422, 'the walker is moved by the animation');
  const r3 = await post('/0/artwork/edit', { revision: after.revision, operation: 'transform-layer', target: 'hill', dy: 3 });
  assert.equal(r3.statusCode, 200, r3.body);
  assert.equal((await post('/0/artwork/edit', { revision: before.revision, operation: 'optimize' })).statusCode, 400, 'a stale revision is refused');
  assert.equal(calls, 0, 'no provider call was made');
});
