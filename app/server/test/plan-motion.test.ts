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
  assert.deepEqual(s.environment!.effects.map((e) => `${e.kind}:${e.target}`), ['clouds:clouds', 'water:river', 'glow:lantern_glow']);
  assert.equal(s.environment!.wind!.strength, 0.7);
  assert.deepEqual(s.needs_pivot.map((n) => n.target), ['oak1'], 'sway needs a base pivot only a person can place');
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
