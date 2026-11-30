import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtwork, readMotion } from '../src/animation/model.ts';
import { suggestSecondary } from '../src/animation/secondary.ts';
import { simulatePhysics } from '../src/animation/physics.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600">
<g id="torso"><path d="M150 200h100v200h-100z"/><g id="cape"><path d="M140 210h20v120h-20z"/></g><g id="head"><circle cx="200" cy="170" r="30"/><g id="hair"><path d="M170 140h60v20h-60z"/></g></g></g>
<g id="flag"><path d="M300 100h40v30h-40z"/></g><g id="scarf_loose"><path d="M10 10h5v5h-5z"/></g><g id="skirt"><path d="M0 0h5v5h-5z"/></g></svg>`;
const d = parseArtwork(svg);
const motion = readMotion({ duration: 6, tracks: [
  { target: 'torso', property: 'rotate', pivot: [200, 400], keys: [{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.3, value: 15, ease: 'smooth' }, { time: 6, value: 0, ease: 'smooth' }] },
  { target: 'head', property: 'rotate', pivot: [200, 200], keys: [{ time: 0, value: 0 }, { time: 3, value: 8, ease: 'smooth' }, { time: 6, value: 0, ease: 'smooth' }] },
  { target: 'skirt', property: 'rotate', pivot: [2, 2], keys: [{ time: 0, value: 0 }, { time: 6, value: 5 }] },
] }, d);

test('loose parts get a spring from the nearest enclosing part that turns; the rest are listed, not guessed', () => {
  const s = suggestSecondary(d, motion);
  const by = Object.fromEntries(s.physics.map((p) => [String(p.target), (p.follow as { target: string }).target]));
  assert.deepEqual(by, { cape: 'torso', hair: 'head' }, 'cape follows the torso, hair follows the nearer head, not the torso');
  assert.ok(s.skipped.some((x) => x.startsWith('flag:') && /nothing to trail/.test(x)), 'a flag inside nothing that turns');
  assert.ok(s.skipped.some((x) => x.startsWith('scarf_loose:')));
  assert.ok(s.skipped.some((x) => x.startsWith('skirt:') && /already has its own/.test(x)));
  assert.equal(s.applied.length, 2);
});

test('wind from the plan reaches every spring, and the suggestion simulates', () => {
  const s = suggestSecondary(d, motion, 0.6);
  assert.ok(s.physics.every((p) => (p.wind as { strength: number }).strength === 0.6));
  assert.deepEqual(new Set(s.physics.map((p) => (p.wind as { seed: number }).seed)).size, 2, 'each part gets its own gusts');
  const sim = simulatePhysics(d, motion, s.physics);
  assert.equal(sim.tracks.length, 2);
  assert.equal(suggestSecondary(d, undefined).physics.length, 0, 'no motion, nothing to follow');
});
