import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { poseAt } from '../src/animation/pose.ts';
import { solveChain, bakeChain } from '../src/animation/ik-chain.ts';

// a three-bone arm hanging straight down from the shoulder (100, 50): upper 40, fore 30, hand 20; each bone nested in the one above
const art = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="300" height="300">
<g id="upper"><rect x="97" y="50" width="6" height="40"/><g id="fore"><rect x="97" y="90" width="6" height="30"/><g id="hand"><rect x="95" y="120" width="10" height="20"/></g></g></g></svg>`);
const L = [40, 30, 20], origin: [number, number] = [100, 50];
const spec = (keys: unknown[], over: Record<string, unknown> = {}) => ({ groups: ['upper', 'fore', 'hand'], origin, lengths: L, restDegrees: 90, keys, ...over });
const rigFor = (m: ReturnType<typeof readMotion>) => readRig({ joints: [{ id: 'j0', target: 'upper', pivot: origin }, { id: 'j1', target: 'fore', pivot: [100, 90], parent: 'j0' }, { id: 'j2', target: 'hand', pivot: [100, 120], parent: 'j1' }] }, art, m)!;
const tip = (m: ReturnType<typeof readMotion>, t: number): [number, number] => { const p = poseAt(art, m, rigFor(m), t); const last = p[2]; const a = ((90 + last.degrees) * Math.PI) / 180; return [last.x + 20 * Math.cos(a), last.y + 20 * Math.sin(a)]; };
const joints = (m: ReturnType<typeof readMotion>, t: number) => poseAt(art, m, rigFor(m), t).map((j) => [j.x, j.y]);

test('FABRIK reaches a reachable target exactly, keeps every bone length, and stretches straight toward an unreachable one', () => {
  const rest: [number, number][] = [[100, 50], [100, 90], [100, 120], [100, 140]];
  const hit = solveChain(origin, L, [140, 80], rest.map((q, i) => [q[0] + i * 0.4, q[1]] as [number, number]));
  assert.ok(hit.reachable);
  assert.ok(Math.hypot(hit.joints[3][0] - 140, hit.joints[3][1] - 80) < 0.05);
  L.forEach((len, i) => assert.ok(Math.abs(Math.hypot(hit.joints[i + 1][0] - hit.joints[i][0], hit.joints[i + 1][1] - hit.joints[i][1]) - len) < 1e-6));
  const far = solveChain(origin, L, [100 + 500, 50], rest);
  assert.equal(far.reachable, false);
  assert.ok(Math.abs(far.joints[3][0] - 190) < 1e-6 && Math.abs(far.joints[3][1] - 50) < 1e-6, 'fully stretched toward the target');
});

test('a baked three-bone arm puts the hand on the target at each key and keeps its bones attached', () => {
  const keys = [{ time: 0, target: [100, 140] }, { time: 2, target: [150, 60], ease: 'smooth' }, { time: 4, target: [60, 100] }];
  const m = readMotion({ duration: 4, ikChains: [spec(keys)] }, art);
  assert.equal(m.tracks.length, 3);
  assert.ok(m.tracks.every((t) => t.id!.startsWith('ik-v1-')), 'baked IK tracks are protected from other edits like the two-bone ones');
  for (const k of keys) {
    const t = tip(m, k.time);
    assert.ok(Math.hypot(t[0] - k.target[0], t[1] - k.target[1]) < 1, `the hand is on the target at ${k.time}s: ${t}`);
  }
  // bones stay attached and keep their lengths at times between the keys too
  for (const time of [0.5, 1.3, 2.7, 3.4]) {
    const j = joints(m, time);
    assert.ok(Math.abs(Math.hypot(j[1][0] - j[0][0], j[1][1] - j[0][1]) - 40) < 0.6, `upper bone length at ${time}s`);
    assert.ok(Math.abs(Math.hypot(j[2][0] - j[1][0], j[2][1] - j[1][1]) - 30) < 0.6, `forearm length at ${time}s`);
    assert.deepEqual(j[0].map(Math.round), [100, 50], 'the shoulder does not move');
  }
});

test('deterministic, no flipping between keys, and the bend side is a choice', () => {
  const keys = [{ time: 0, target: [100, 140] }, { time: 1, target: [140, 90] }, { time: 2, target: [100, 140] }];
  const a = readMotion({ duration: 2, ikChains: [spec(keys)] }, art), b = readMotion({ duration: 2, ikChains: [spec(keys)] }, art);
  assert.deepEqual(a, b);
  const angles = a.tracks[0].keys.map((k) => k.value as number);
  assert.ok(angles.every((v, i) => i === 0 || Math.abs(v - angles[i - 1]) < 60), 'no jump between neighbouring samples');
  const mid = (bend: string) => { const m = readMotion({ duration: 2, ikChains: [spec(keys, { bend })] }, art); return joints(m, 1)[1]; };
  assert.notDeepEqual(mid('clockwise').map(Math.round), mid('counterclockwise').map(Math.round), 'the elbow bends the other way');
});

test('bad chains are refused with a reason', () => {
  const k = [{ time: 0, target: [100, 140] }, { time: 1, target: [120, 100] }];
  const refuses = (over: Record<string, unknown>, re: RegExp) => assert.throws(() => readMotion({ duration: 2, ikChains: [spec(k, over)] }, art), re);
  refuses({ groups: ['upper', 'fore'], lengths: [40, 30] }, /3 to 6/);
  refuses({ groups: ['upper', 'hand', 'fore'] }, /nested in the one before/);
  refuses({ lengths: [40, 30] }, /one length per bone/);
  refuses({ keys: [{ time: 1, target: [0, 0] }, { time: 0.5, target: [1, 1] }] }, /strictly increasing/);
  refuses({ keys: [{ time: 0, target: [0, 0] }] }, /2–40/);
  refuses({ groups: ['upper', 'fore', 'nope'] }, /named, untransformed groups/);
});

test('unsupported chain easing falls back to linear and reports its location', () => {
  const k = [{ time: 0, target: [100, 140] as [number, number], ease: 'linear' }, { time: 1, target: [120, 100] as [number, number] }];
  const messages: string[] = [];
  const fluent = spec(k) as unknown as Parameters<typeof bakeChain>[0];
  const corrected = bakeChain({ ...fluent, keys: [{ ...k[0], ease: 'wobble' }, k[1]] }, (message) => messages.push(message));
  assert.deepEqual(corrected, bakeChain(fluent));
  assert.deepEqual(messages, ['Unsupported easing at IK chain, key 1; using linear.']);
});

test('layered deformation: one bend is shared along a chain, so it curves instead of folding, with more toward the tip', () => {
  const deform = (curve?: number) => readMotion({ duration: 2, character: { bends: [{ targets: ['upper', 'fore', 'hand'], pivots: [[100, 50], [100, 90], [100, 120]], keys: [{ time: 0, degrees: 0 }, { time: 1, degrees: 60 }], ...(curve ? { curve } : {}) }] } } as never, art);
  const m = deform();
  const vals = m.tracks.map((t) => t.keys.at(-1)!.value as number);
  assert.ok(Math.abs(vals.reduce((a, b) => a + b, 0) - 60) < 0.01, 'the segments add up to the whole bend');
  assert.ok(Math.abs(vals[0] - vals[1]) < 0.01 && Math.abs(vals[1] - vals[2]) < 0.01, 'an even spread by default');
  const tipHeavy = deform(2).tracks.map((t) => t.keys.at(-1)!.value as number);
  assert.ok(tipHeavy[0] < tipHeavy[1] && tipHeavy[1] < tipHeavy[2], 'a higher curve puts more of the bend at the tip');
  assert.ok(Math.abs(tipHeavy.reduce((a, b) => a + b, 0) - 60) < 0.01);
  const rig = rigFor(m);
  const p = poseAt(art, m, rig, 1);
  assert.ok(Math.abs(p[2].degrees - 60) < 0.5, 'the tip segment ends up turned by the whole bend');
  assert.ok(Math.abs(p[0].degrees - 20) < 0.5 && Math.abs(p[1].degrees - 40) < 0.5, 'and the angle builds up down the chain');
  assert.throws(() => readMotion({ duration: 2, character: { bends: [{ targets: ['upper'], pivots: [[0, 0]], keys: [{ time: 0, degrees: 5 }] }] } }, art), /2–12/);
  assert.throws(() => readMotion({ duration: 2, character: { bends: [{ targets: ['upper', 'fore'], pivots: [[0, 0]], keys: [{ time: 0, degrees: 5 }] }] } }, art), /one pivot per segment/);
});
