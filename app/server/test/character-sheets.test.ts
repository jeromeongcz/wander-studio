import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { buildApi } from '../src/api.ts';
import { Studio } from '../src/services.ts';
import { validateSheet } from '../src/character-sheets.ts';

const mira = { name: 'Mira', traits: { face: 'round, freckled', hair: 'long black braid', clothing: 'red cape over a brown coat', proportions: 'small, large head', expressions: ['neutral', 'happy'], palette: ['#cc3333', '#664422'] }, locks: { hair: true, palette: true }, views: { front: 'asset-1' }, rig_ref: 'lib-7' };

test('a sheet is validated, keeps a stable id through edits, and names are unique per project', async () => {
  const engine = new Engine(openDb());
  const app = buildApi(engine, {});
  const p = createProject(engine, { name: 'C', languages: ['en'], formats: ['vertical_9x16'] });
  for (const bad of [{ name: '' }, { name: 'X', traits: { palette: ['red'] } }, { name: 'X', locks: { toes: true } }, { name: 'X', views: { top: 'a' } }, { name: 'X', traits: { expressions: Array(13).fill('a') } }]) assert.throws(() => validateSheet(bad), undefined);
  const made = await app.inject({ method: 'POST', url: `/projects/${p}/characters`, payload: mira });
  assert.equal(made.statusCode, 201, made.body);
  const sheet = made.json();
  assert.match(sheet.id, /^[0-9A-Z]{26}$/, 'a stable ULID');
  assert.deepEqual(sheet.locks, { hair: true, palette: true });
  assert.equal((await app.inject({ method: 'POST', url: `/projects/${p}/characters`, payload: { ...mira, name: 'mira' } })).statusCode, 409, 'names are unique ignoring case');
  const edited = (await app.inject({ method: 'PUT', url: `/characters/${sheet.id}`, payload: { ...mira, name: 'Mira Reyes', traits: { ...mira.traits, hair: 'short curls' }, locks: {} } })).json();
  assert.equal(edited.id, sheet.id, 'the id survives edits and renames');
  assert.equal(edited.traits.hair, 'short curls');
  assert.equal((await app.inject({ url: `/projects/${p}/characters` })).json().length, 1);
  assert.equal((await app.inject({ method: 'DELETE', url: `/characters/${sheet.id}` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/characters/${sheet.id}` })).statusCode, 404);
});

test('a scene whose plan names the character gets that character\'s sheet in its drawing request, locked traits called out; other scenes do not', () => {
  const engine = new Engine(openDb());
  const studio = new Studio(engine, {});
  const p = createProject(engine, { name: 'C', languages: ['en'], formats: ['vertical_9x16'] });
  const sb = engine.list(p, { kind: 'storyboard' })[0];
  const scenes = ['A', 'B'].map((id) => ({ scene_id: id, title: id, script_segment_id: 'h', target_duration: 4, visual_description: `scene ${id}`, asset_type: 'illustration', camera: { movement: 'static' } }));
  engine.saveVersion(sb.id, { scenes }, { actor: 'system' });
  for (const s of scenes) addScene(engine, p, s.title, { sceneId: s.scene_id });
  studio.characters.create(p, mira);
  const dir = engine.list(p, { kind: 'animation_direction' })[0];
  studio.save(dir.id, { schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', characters: ['mira'], environment: 'x', beats: [{ start: 0, end: 1, actor: 'mira', action: 'walks' }] }, { scene_id: 'B', mode: 'static', environment: 'y' }] });
  const a = studio.sketches.promptFor(sb.id, 0), b = studio.sketches.promptFor(sb.id, 1);
  assert.match(a, /Character "Mira" must look the same in every scene/);
  assert.match(a, /hair: long black braid \(locked\)/);
  assert.match(a, /colours: #cc3333, #664422 \(locked\)/);
  assert.match(a, /expressions: neutral, happy \(changing expression between these is fine\)/);
  assert.doesNotMatch(b, /Character "Mira"/);
});

test('palette coverage says whether a scene still carries the character\'s colours', async () => {
  const engine = new Engine(openDb());
  const studio = new Studio(engine, {});
  const p = createProject(engine, { name: 'C', languages: ['en'], formats: ['vertical_9x16'] });
  const sheet = studio.characters.create(p, mira);
  const has = studio.characters.paletteCoverage(sheet, [{ colour: '#cb3434', count: 5 }, { colour: '#654523', count: 3 }, { colour: '#00ff00', count: 9 }]);
  assert.equal(has.coverage, 1); assert.equal(has.finding, null);
  const lost = studio.characters.paletteCoverage(sheet, [{ colour: '#00ff00', count: 9 }, { colour: '#0000ff', count: 2 }]);
  assert.equal(lost.coverage, 0);
  assert.match(lost.finding!, /hardly appear in this scene, and the palette is locked/);
  assert.equal(studio.characters.paletteCoverage({ ...sheet, traits: {} }, []).coverage, null, 'no palette, nothing to compare');
});
