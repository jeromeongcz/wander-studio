import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject } from '../src/pipeline.ts';
import { buildApi } from '../src/api.ts';
import { checkAgainstSpec, pixelColours, specText, svgColours, validateStyleSpec } from '../src/style-spec.ts';

test('the style spec is validated and described in plain words', () => {
  const spec = validateStyleSpec({ art_style: ' dark   folklore ', palette: ['#112233', '#112233', '#AABBCC'], outlines: 'thin ink', locked: true });
  assert.deepEqual(spec, { art_style: 'dark folklore', outlines: 'thin ink', palette: ['#112233', '#aabbcc'], locked: true });
  assert.match(specText(spec), /locked: keep every scene consistent/);
  assert.match(specText(spec), /palette: use mainly #112233, #aabbcc/);
  assert.equal(specText({}), '');
  for (const bad of [{ palette: ['red'] }, { palette: Array(13).fill('#000000') }, { art_style: 'x'.repeat(161) }, { nonsense: 1 }, { locked: 'yes' }, []]) assert.throws(() => validateStyleSpec(bad as never));
});

test('palette consistency is measured from the colours a scene really uses; greys are always allowed', () => {
  const spec = validateStyleSpec({ palette: ['#335577', '#cc8844'], locked: true });
  const near = '<svg><rect fill="#345678"/><path fill="#cd8745" stroke="#000"/><circle fill="#ffffff"/></svg>';
  const off = '<svg><rect fill="#00ff00"/><rect fill="#ff00ff"/><path fill="#345678"/></svg>';
  assert.deepEqual(svgColours(near).map((c) => c.colour).sort(), ['#000000', '#345678', '#cd8745', '#ffffff']);
  const a = checkAgainstSpec(svgColours(near), spec);
  assert.equal(a.palette_match, 1);
  assert.deepEqual(a.findings, []);
  const b = checkAgainstSpec(svgColours(off), spec);
  assert.ok(b.palette_match! < 0.6);
  assert.deepEqual(b.findings.map((f) => f.id), ['palette-drift']);
  assert.ok(b.off_palette.includes('#00ff00'));
  assert.equal(checkAgainstSpec(svgColours(near), undefined).checked, false, 'no spec, nothing to check');
  assert.equal(checkAgainstSpec(svgColours(near), { art_style: 'x' }).palette_match, null, 'no palette, no palette check');
  const look = checkAgainstSpec(svgColours(near), validateStyleSpec({ art_style: 'dark folklore', locked: true }), 'watercolor');
  assert.deepEqual(look.findings.map((f) => f.id), ['style-override'], 'a locked style makes a different scene look visible');
  assert.deepEqual(checkAgainstSpec(svgColours(near), validateStyleSpec({ art_style: 'dark folklore' }), 'watercolor').findings, [], 'an unlocked style does not warn');
  // pixels (for pictures that were drawn and rasterized): the same measurement
  const px = new Uint8Array([0x33, 0x55, 0x77, 0x33, 0x55, 0x77, 0xcc, 0x88, 0x44, 0, 255, 0]);
  assert.ok(checkAgainstSpec(pixelColours(px), spec).palette_match! >= 0.7);
});

test('the style is saved with the project, applies to new drawing requests only, and is checked per scene', async () => {
  const engine = new Engine(openDb());
  const app = buildApi(engine, {});
  const p = createProject(engine, { name: 'S', languages: ['en'], formats: ['vertical_9x16'] });
  assert.deepEqual((await app.inject({ url: `/projects/${p}/style-spec` })).json(), { style: null });
  assert.equal((await app.inject({ method: 'PUT', url: `/projects/${p}/style-spec`, payload: { style: { palette: ['blue'] } } })).statusCode, 422);
  const saved = (await app.inject({ method: 'PUT', url: `/projects/${p}/style-spec`, payload: { style: { art_style: 'storybook', palette: ['#335577'], locked: true } } })).json();
  assert.match(saved.note, /Existing and approved scenes are not changed/);
  assert.equal((await app.inject({ url: `/projects/${p}/style-spec` })).json().style.art_style, 'storybook');
  assert.equal(engine.getProject(p).settings.formats !== undefined, true, 'other project settings are kept');
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  engine.saveVersion(sb.id, { scenes: [{ scene_id: 'A', title: 'A', script_segment_id: 'h', target_duration: 4, visual_description: 'a', asset_type: 'illustration', camera: { movement: 'static' } }] }, { actor: 'system' });
  const check = (await app.inject({ url: `/artifacts/${sb.id}/style-check` })).json();
  assert.equal(check.has_spec, true); assert.equal(check.locked, true);
  assert.deepEqual({ has: check.scenes[0].has_picture, checked: check.scenes[0].checked }, { has: false, checked: false }, 'a scene with no picture yet is not scored');
  // the words reach the drawing request
  const { Studio } = await import('../src/services.ts');
  const studio = new Studio(engine, {});
  const prompt = studio.sketches.promptFor(sb.id, 0);
  assert.match(prompt, /Project visual style \(locked/);
  assert.match(prompt, /art style: storybook/);
  assert.equal((await app.inject({ method: 'PUT', url: `/projects/${p}/style-spec`, payload: { style: null } })).json().style, null);
  assert.doesNotMatch(studio.sketches.promptFor(sb.id, 0), /Project visual style/);
});
