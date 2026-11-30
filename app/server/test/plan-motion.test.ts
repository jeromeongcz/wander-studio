import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtwork, readMotion } from '../src/animation/model.ts';
import { matchGroup, suggestFromPlan } from '../src/animation/plan-motion.ts';
import { validateDirectionShape } from '../src/studios/animation-direction.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
<g id="sky"><rect width="400" height="300" fill="#9cf"/></g><g id="clouds"><ellipse cx="80" cy="50" rx="40" ry="14" fill="#fff"/></g>
<g id="hills_far"><rect y="150" width="400" height="60" fill="#486"/></g><g id="river"><rect y="220" width="400" height="30" fill="#36a"/></g>
<g id="oak1"><rect x="100" y="120" width="10" height="90" fill="#531"/></g><g id="oak2"><rect x="200" y="120" width="10" height="90" fill="#531"/></g>
<g id="lantern_glow"><circle cx="300" cy="150" r="20" fill="#fd8"/></g><g id="foreground"><rect y="260" width="400" height="40" fill="#252"/></g></svg>`;
const drawing = () => parseArtwork(svg);
const plan = (over: Record<string, unknown>) => validateDirectionShape({ schema: 3, mode: 'animated', scenes: [{ scene_id: 'A', mode: 'animated', ...over }] }).scenes[0];

test('plan words match single artwork groups; ambiguity is never guessed', () => {
  const d = drawing();
  assert.equal(matchGroup(d, 'clouds'), 'clouds');
  assert.equal(matchGroup(d, 'cloud'), 'clouds', 'singular and plural agree');
  assert.equal(matchGroup(d, 'River'), 'river');
  assert.equal(matchGroup(d, 'lantern'), 'lantern_glow');
  assert.equal(matchGroup(d, 'oak'), null, 'two oaks, so no single answer');
  assert.equal(matchGroup(d, 'dragon'), null);
  assert.equal(matchGroup(d, 'hills', true), 'hills_far');
});

test('environment motion, wind and depth layers become specs the motion compiler accepts', () => {
  const d = drawing();
  const s = suggestFromPlan(d, plan({
    environment_motion: [{ element: 'clouds', motion: 'drift slowly' }, { element: 'river', motion: 'flows' }, { element: 'lantern', motion: 'flickers' }, { element: 'oak1', motion: 'sways in the wind' }, { element: 'dragon', motion: 'breathes fire' }, { element: 'sky', motion: 'twinkles' }],
    physics: { wind: 0.7 }, camera: { movement: 'pan', intensity: 'subtle' },
    layers: [{ name: 'hills_far', depth: 'background' }, { name: 'river', depth: 'middle' }, { name: 'foreground', depth: 'foreground' }, { name: 'ghost', depth: 'middle' }],
  }));
  assert.deepEqual(s.environment!.effects.map((e) => `${e.kind}:${e.target}`), ['clouds:clouds', 'water:river', 'glow:lantern_glow', 'sway:oak1']);
  assert.equal(s.environment!.wind!.strength, 0.7);
  assert.deepEqual(s.needs_pivot, [], 'the base pivot is read from the group');
  assert.deepEqual(s.environment!.effects.find((e) => e.kind === 'sway'), { kind: 'sway', target: 'oak1', pivot: [105, 210] }, 'bottom centre of the 100..110 x 120..210 trunk');
  assert.equal(s.unmatched.length, 4, 'dragon, the twinkling sky, the missing ghost layer and the river (already flowing) are listed, not guessed');
  assert.equal(s.camera!.parallax.layers.length, 2);
  assert.equal(s.camera!.parallax.travel, 0.05);
  // the compiler accepts exactly what was suggested
  const m = readMotion({ duration: 8, tracks: [], environment: s.environment, camera: s.camera }, d);
  assert.ok(m.tracks.length >= 5, `${m.tracks.length} tracks compiled`);
});

test('still scenes and static cameras suggest nothing they should not', () => {
  const d = drawing();
  assert.deepEqual(suggestFromPlan(d, undefined).applied, []);
  assert.equal(suggestFromPlan(d, plan({ mode: 'static' })).environment, undefined);
  const s = suggestFromPlan(d, plan({ camera: { movement: 'static' }, layers: [{ name: 'river', depth: 'middle' }] }));
  assert.equal(s.camera, undefined);
  assert.ok(s.unmatched.some((u) => /camera is static/.test(u)));
});

test('group bounds: shapes, translates, paths, and honest nulls', async () => {
  const { groupBounds } = await import('../src/animation/bounds.ts');
  const d = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">
    <g id="a"><rect x="10" y="20" width="30" height="40"/><circle cx="100" cy="50" r="10"/></g>
    <g id="b" transform="translate(5 7)"><path d="M0 0 L20 0 l0 30 h-10 v10 z"/></g>
    <g id="c"><g transform="translate(10,10)"><ellipse cx="20" cy="20" rx="5" ry="3"/></g></g>
    <g id="turned"><rect width="10" height="10" transform="rotate(30)"/></g>
    <g id="arc"><path d="M0 0 A10 10 0 0 1 20 0"/></g><g id="empty"></g></svg>`);
  assert.deepEqual(groupBounds(d, 'a'), { x0: 10, y0: 20, x1: 110, y1: 60 });
  assert.deepEqual(groupBounds(d, 'b'), { x0: 5, y0: 7, x1: 25, y1: 47 });
  assert.deepEqual(groupBounds(d, 'c'), { x0: 25, y0: 27, x1: 35, y1: 33 });
  assert.equal(groupBounds(d, 'turned'), null, 'a rotation is not guessed');
  assert.equal(groupBounds(d, 'arc'), null, 'arcs are not approximated');
  assert.equal(groupBounds(d, 'empty'), null);
  assert.equal(groupBounds(d, 'nope'), null);
});

test('interactions between two named things become approach, reach or pass edits the compiler accepts', async () => {
  const { addCharacters } = await import('../src/animation/motion-editor.ts');
  const d = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300">
    <g id="mira"><rect x="40" y="150" width="30" height="80"/><g id="mira_arm"><rect x="70" y="160" width="40" height="8"/></g></g>
    <g id="tomas"><rect x="320" y="150" width="30" height="80"/></g><g id="lantern"><circle cx="200" cy="260" r="10"/></g></svg>`);
  const s = suggestFromPlan(d, plan({
    interactions: [{ actor: 'Mira', action: 'reaches for', target: 'lantern' }, { actor: 'Tomas', action: 'walks toward', target: 'Mira' }, { actor: 'Mira', action: 'sings to', target: 'Tomas' }, { actor: 'Dragon', action: 'passes', target: 'Mira' }],
    beats: [{ start: 1, end: 3, actor: 'Mira', action: 'reaches' }],
  }), 6);
  assert.deepEqual((s.characters ?? []).map((c) => c.kind), ['reach', 'approach']);
  assert.deepEqual({ start: s.characters![0].start, end: s.characters![0].end, pivot: s.characters![0].pivot }, { start: 1, end: 3, pivot: [70, 164] }, 'in Mira\'s own beat, at the shoulder end of her arm');
  assert.equal(s.unmatched.length, 2, 'singing and an unknown actor are listed');
  const m = readMotion({ duration: 6, tracks: [{ target: 'lantern', property: 'opacity', keys: [{ time: 0, value: 1 }, { time: 6, value: 1 }] }] }, d);
  assert.ok(addCharacters(d, m, undefined, s.characters).animation.tracks.length >= 3);
});

test('the plan\'s actions are matched to rig joints by their words, and actions nothing matches are said so', async () => {
  const { mapActionsToRig } = await import('../src/animation/plan-motion.ts');
  const joints = [{ id: 'torso', target: 'torso' }, { id: 'head', target: 'head' }, { id: 'rightShoulder', target: 'armR' }, { id: 'leftKnee', target: 'shinL' }];
  const map = mapActionsToRig(plan({
    beats: [{ start: 0, end: 2, actor: 'Mira', action: 'walks to the stone' }],
    gestures: [{ start: 1, end: 2, actor: 'Mira', gesture: 'raises the lantern' }, { start: 2, end: 3, actor: 'Mira', gesture: 'nods slowly' }, { start: 3, end: 4, actor: 'Mira', gesture: 'whistles a tune' }],
    expressions: [{ at: 1, actor: 'Mira', expression: 'surprised' }],
  }), joints);
  const by = Object.fromEntries(map.map((m) => [m.text, m]));
  assert.deepEqual(by['walks to the stone'].joints, ['leftKnee']);
  assert.deepEqual(by['raises the lantern'].joints, ['rightShoulder']);
  assert.deepEqual(by['nods slowly'].joints, ['head']);
  assert.deepEqual(by['whistles a tune'].joints, []);
  assert.match(by['whistles a tune'].note!, /No rig joint matches/);
  assert.match(by['surprised face'].note!, /No rig joint matches/, 'no face joint in this rig');
  assert.deepEqual(mapActionsToRig(undefined, joints), []);
});
