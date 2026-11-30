import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { addPhysics } from '../src/animation/motion-editor.ts';
import { simulatePhysics } from '../src/animation/physics.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600">
  <g id="body"><path d="M150 200h100v200h-100z" fill="#456"/><g id="cape"><path d="M140 210h20v120h-20z" fill="#a33"/></g><g id="lantern"><path d="M260 300h14v20h-14z" fill="#fc6"/></g></g>
  <g id="ball"><circle cx="60" cy="500" r="20" fill="#e44"/></g><g id="hat"><path d="M160 180h80v20h-80z" fill="#222"/></g>
</svg>`;
const art = parseArtwork(svg);
const duration = 6;
// the body turns 20 degrees, quickly, at t=1
const base = readMotion({ duration, tracks: [{ target: 'body', property: 'rotate', pivot: [200, 400], keys: [{ time: 0, value: 0 }, { time: 1, value: 0 }, { time: 1.2, value: 20, ease: 'smooth' }, { time: 6, value: 20 }] }] }, art);
const rotation = (m: ReturnType<typeof readMotion>, id: string, t: number) => Number(/rotate\(([-\d.]+)/.exec(parseArtwork(drawFrame(art, m, t, 400, 600)).ids.get(id)?.attr.transform ?? '')?.[1] ?? 0);

test('a spring makes a part trail its driver, overshoot, and settle back to rest', () => {
  const { tracks, report } = simulatePhysics(art, base, [{ kind: 'spring', target: 'cape', follow: { target: 'body' }, stiffness: 12, damping: 0.3 }]);
  const cape = tracks[0];
  assert.equal(cape.property, 'rotate');
  assert.deepEqual(cape.pivot, [200, 400], 'turns about its driver’s pivot unless told otherwise');
  const at = (t: number) => (cape.keys.reduce((best, k) => (Math.abs(k.time - t) < Math.abs(best.time - t) ? k : best)).value as number);
  assert.equal(at(0.5), 0, 'at rest before the driver moves');
  const early = Math.min(...cape.keys.filter((k) => k.time > 1 && k.time < 1.8).map((k) => k.value as number));
  assert.ok(early < -3, `it lags behind the quick turn: ${early}`);
  const late = Math.max(...cape.keys.filter((k) => k.time > 1.8 && k.time < 3).map((k) => k.value as number));
  assert.ok(late > 0.2, `then overshoots the other way: ${late}`);
  assert.ok(Math.abs(at(5.8)) < 0.6, `and settles: ${at(5.8)}`);
  assert.ok(report.items[0].max_displacement! > 3);
  assert.ok(cape.keys.length <= 80);
});

test('gain, stiffness and limit shape the follow-through; the same spec always gives the same tracks', () => {
  const peak = (extra: Record<string, unknown>) => Math.max(...simulatePhysics(art, base, [{ kind: 'spring', target: 'cape', follow: { target: 'body' }, ...extra }]).tracks[0].keys.map((k) => Math.abs(k.value as number)));
  const one = peak({ gain: 1, limit: 90 }), two = peak({ gain: 2, limit: 90 });
  assert.ok(two > one * 1.8 && two < one * 2.2, `double gain, about double lag: ${one} -> ${two}`);
  assert.ok(peak({ stiffness: 40, limit: 90 }) < peak({ stiffness: 6, limit: 90 }), 'a stiffer spring lags less');
  assert.ok(peak({ gain: 3, limit: 5 }) <= 5 + 1e-9, 'the limit is never exceeded');
  const a = JSON.stringify(simulatePhysics(art, base, [{ kind: 'spring', target: 'cape', follow: { target: 'body' } }]).tracks);
  assert.equal(a, JSON.stringify(simulatePhysics(art, base, [{ kind: 'spring', target: 'cape', follow: { target: 'body' } }]).tracks));
});

test('a dropped object falls under gravity, lands on the ground, bounces lower each time and comes to rest', () => {
  const { tracks, report } = simulatePhysics(art, { duration, tracks: [] }, [{ kind: 'drop', target: 'ball', from: 490, start: 0.5, gravity: 980, restitution: 0.5 }]);
  const item = report.items[0];
  assert.equal(item.kind, 'drop');
  const first = item.impacts![0];
  assert.ok(Math.abs(first.time - 1.5) < 0.02, `a 490 px fall at 980 px/s² takes one second: lands at ${first.time}`);
  assert.ok(Math.abs(first.speed - 980) < 15, `impact speed about g·t: ${first.speed}`);
  const second = item.impacts![1];
  assert.ok(Math.abs(second.speed - first.speed * 0.5) < 25, `loses half its speed per bounce: ${second.speed}`);
  assert.ok(item.impacts!.every((im, i, all) => i === 0 || im.speed < all[i - 1].speed), 'each bounce is lower');
  assert.ok(item.rest_time !== null && item.rest_time! < duration, `it comes to rest: ${item.rest_time}`);
  const ys = tracks[0].keys.map((k) => (k.value as number[])[1]);
  assert.ok(ys.every((y) => y <= 1e-9), 'ground contact: it never goes below the ground');
  assert.equal(ys[0], -490, 'it starts high');
  assert.equal(ys.at(-1), 0, 'and ends resting');
  assert.ok(tracks[0].keys.length <= 78);
  const m = readMotion({ duration, tracks: tracks as never }, art);
  const y = (t: number) => Number(/translate\(([-\d.]+) ([-\d.]+)\)/.exec(parseArtwork(drawFrame(art, m, t, 400, 600)).ids.get('ball')?.attr.transform ?? '')?.[2]);
  assert.ok(Math.abs(y(1.0) - -(490 - 0.5 * 980 * 0.25)) < 6, `mid-fall height at 0.5 s: ${y(1.0)}`);
  assert.ok(y(5.5) === 0, 'at rest at the end');
});

test('attachments repeat the driver exactly, so a held prop moves with the hand', () => {
  const { tracks, report } = simulatePhysics(art, base, [{ kind: 'attach', target: 'lantern', to: 'body' }]);
  assert.equal(report.items[0].copied_tracks, 1);
  assert.deepEqual(tracks[0].keys, base.tracks[0].keys);
  assert.deepEqual(tracks[0].pivot, base.tracks[0].pivot);
  const m = addPhysics(art, base, undefined, [{ kind: 'attach', target: 'lantern', to: 'body' }]).animation;
  assert.ok(Math.abs(rotation(m, 'lantern', 3) - rotation(m, 'body', 3)) < 1e-6, 'the prop turns with its driver');
});

test('physics is added to a saved clip without touching its own tracks, and is validated like any motion', () => {
  const before = JSON.stringify(base);
  const { animation, report } = addPhysics(art, base, undefined, [
    { kind: 'spring', target: 'cape', follow: { target: 'body' } }, { kind: 'drop', target: 'ball', from: 200 }, { kind: 'attach', target: 'lantern', to: 'body' },
  ]);
  assert.equal(JSON.stringify(base), before);
  assert.equal(animation.tracks.length, 4);
  assert.deepEqual(animation.tracks[0], base.tracks[0]);
  assert.equal(report.items.length, 3);
});

test('bad physics is refused clearly', () => {
  const refuses = (spec: unknown, re: RegExp, motion = base) => assert.throws(() => simulatePhysics(art, motion, spec), re);
  refuses([], /1–12/);
  refuses([{ kind: 'orbit', target: 'cape' }], /spring, a drop, a throw or an attach/);
  refuses([{ kind: 'spring', target: 'cape', follow: { target: 'hat' } }], /no rotate motion to follow/);
  refuses([{ kind: 'spring', target: 'cape', follow: { target: 'body' }, stiffness: 500 }], /spring stiffness/);
  refuses([{ kind: 'spring', target: 'cape', follow: { target: 'body' }, damping: 0 }], /spring damping/);
  refuses([{ kind: 'spring', target: 'body', follow: { target: 'body' } }], /already has a rotate track/);
  refuses([{ kind: 'spring', target: 'ghost', follow: { target: 'body' } }], /not a named SVG group/);
  refuses([{ kind: 'drop', target: 'ball', from: 0 }], /drop height/);
  refuses([{ kind: 'drop', target: 'ball', from: 100, restitution: 1.5 }], /bounce/);
  refuses([{ kind: 'drop', target: 'ball', from: 100, start: 99 }], /drop start/);
  refuses([{ kind: 'attach', target: 'lantern', to: 'hat' }], /nothing|no turning or moving motion/.source ? /no turning or moving motion/ : /./);
  assert.throws(() => addPhysics(art, undefined, undefined, [{ kind: 'drop', target: 'ball', from: 100 }]), /Save an animation/);
  refuses(Array.from({ length: 13 }, (_, i) => ({ kind: 'drop', target: 'ball', from: 10 + i })), /1–12/);
});

test('simulation is bounded: many items and long clips finish quickly with capped keys', () => {
  const long = readMotion({ duration: 60, tracks: [{ target: 'body', property: 'rotate', pivot: [200, 400], keys: [{ time: 0, value: 0 }, { time: 30, value: 15 }, { time: 60, value: 0 }] }] }, art);
  const t0 = Date.now();
  const { tracks } = simulatePhysics(art, long, [{ kind: 'spring', target: 'cape', follow: { target: 'body' } }, { kind: 'drop', target: 'ball', from: 400, restitution: 0.7 }]);
  assert.ok(Date.now() - t0 < 2000, `finished fast: ${Date.now() - t0} ms`);
  assert.ok(tracks.every((t) => t.keys.length <= 78));
  readMotion({ duration: 60, tracks: [...long.tracks, ...tracks] as never }, art);
});

test('a drop still in the air when the clip ends stops there instead of snapping to the ground', () => {
  const { tracks, report } = simulatePhysics(art, { duration: 0.5, tracks: [] }, [{ kind: 'drop', target: 'ball', from: 490 }]);
  assert.equal(report.items[0].impacts!.length, 0);
  assert.equal(report.items[0].rest_time, null);
  const last = tracks[0].keys.at(-1)!.value as number[];
  assert.ok(last[1] < -300 && last[1] > -490, `still falling at 0.5 s: ${last[1]}`);
});

test('wind moves a spring-driven part even when its driver is still; stronger wind moves it further; same seed, same gusts', () => {
  const still = readMotion({ duration, tracks: [{ target: 'body', property: 'rotate', pivot: [200, 400], keys: [{ time: 0, value: 0 }, { time: duration, value: 0 }] }] }, art);
  const run = (wind?: Record<string, unknown>) => simulatePhysics(art, still, [{ kind: 'spring', target: 'cape', follow: { target: 'body' }, ...(wind ? { wind } : {}) }]).tracks[0].keys.map((k) => k.value as number);
  const calm = run(), breeze = run({ strength: 0.3, seed: 4 }), gale = run({ strength: 1, seed: 4 });
  assert.ok(Math.max(...calm.map(Math.abs)) < 0.001, 'no wind and a still driver: no movement');
  const mean = (a: number[]) => a.slice(Math.floor(a.length / 2)).reduce((x, y) => x + y, 0) / (a.length - Math.floor(a.length / 2));
  assert.ok(mean(breeze) > 1, `a steady lean downwind once it settles: ${mean(breeze)}`);
  assert.ok(mean(gale) > mean(breeze) * 2, 'a stronger wind leans further');
  assert.deepEqual(run({ strength: 0.3, seed: 4 }), breeze, 'deterministic');
  assert.notDeepEqual(run({ strength: 0.3, seed: 5 }), breeze, 'a different seed gives different gusts');
  assert.ok(run({ strength: 0.3, direction: -1 }).every((v) => v <= 0.01) || mean(run({ strength: 0.3, direction: -1 })) < -1, 'the other direction leans the other way');
  assert.throws(() => run({ strength: 2 }), /wind strength/);
});

const yard = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600" width="400" height="600">
  <g id="ledge"><rect x="120" y="400" width="160" height="30" fill="#555"/></g>
  <g id="ball"><circle cx="60" cy="300" r="20" fill="#e44"/></g>
  <g id="arm"><rect x="100" y="95" width="50" height="10" fill="#456"/></g>
  <g id="lantern"><rect x="145" y="95" width="10" height="16" fill="#fc6"/></g></svg>`);
const still = readMotion({ duration: 5, tracks: [{ target: 'ledge', property: 'opacity', keys: [{ time: 0, value: 1 }, { time: 5, value: 1 }] }] }, yard);

test('a thrown ball flies, lands on the surface its shape meets, bounces and comes to rest; with nothing under it, it lands on the floor', () => {
  const onLedge = simulatePhysics(yard, still, [{ kind: 'throw', target: 'ball', vx: 180, vy: 250, onTop: 'ledge' }]);
  const keys = onLedge.tracks[0].keys.map((k) => ({ t: k.time, v: k.value as [number, number] }));
  const last = keys.at(-1)!.v;
  assert.ok(Math.abs(last[1] - 80) < 0.5, `it rests on the ledge: the ball's bottom (320) meets the ledge top (400): offset ${last[1]}`);
  assert.ok(last[0] > 150, `it travelled across: ${last[0]}`);
  const impacts = (onLedge.report.items[0] as { impacts: { time: number; speed: number }[] }).impacts;
  assert.ok(impacts.length >= 2, 'it bounced');
  assert.ok(impacts[1].speed < impacts[0].speed, 'each bounce is weaker');
  assert.ok(keys.every((k) => k.v[1] <= 80.5), 'and never sinks below the ledge');
  const noLedge = simulatePhysics(yard, still, [{ kind: 'throw', target: 'ball', vx: 40, vy: 100 }]);
  const end = noLedge.tracks[0].keys.at(-1)!.value as [number, number];
  assert.ok(Math.abs(end[1] - 280) < 0.5, `with nothing under it, it falls to the picture floor (320 to 600): ${end[1]}`);
  // a ball thrown so that it clears the ledge sideways does not land on it
  const miss = simulatePhysics(yard, still, [{ kind: 'throw', target: 'ball', vx: 900, vy: 0, onTop: 'ledge' }]);
  assert.ok((miss.tracks[0].keys.at(-1)!.value as [number, number])[1] > 100, 'it misses the ledge and falls past it');
  assert.deepEqual(simulatePhysics(yard, still, [{ kind: 'throw', target: 'ball', vx: 180, vy: 250, onTop: 'ledge' }]).tracks, onLedge.tracks, 'deterministic');
  assert.throws(() => simulatePhysics(yard, still, [{ kind: 'throw', target: 'ball', vx: 1, onTop: 'nope' }]), /cannot be measured/);
  assert.throws(() => simulatePhysics(yard, still, [{ kind: 'throw', target: 'ball', vx: 99999 }]), /throw speed across/);
});

test('an attached prop can orbit its driver\'s pivot instead of just copying its turn, so it stays in the hand', () => {
  const swing = readMotion({ duration: 4, tracks: [{ target: 'arm', property: 'rotate', pivot: [100, 100], keys: [{ time: 0, value: 0 }, { time: 2, value: 90 }, { time: 4, value: 0 }] }] }, yard);
  const { tracks, report } = simulatePhysics(yard, swing, [{ kind: 'attach', target: 'lantern', to: 'arm', orbit: true }]);
  const at = (prop: string, t: number) => tracks.find((x) => x.property === prop)!.keys.reduce((best, k) => (Math.abs(k.time - t) < Math.abs(best.time - t) ? k : best)).value;
  assert.equal(at('rotate', 2), 90, 'it turns with the arm');
  const d = at('translate', 2) as [number, number];
  // the lantern's centre is (150, 103); the arm pivot is (100, 100): turned 90 degrees clockwise about it, the centre moves to (97, 150), a shift of (-53, 47)
  assert.ok(Math.abs(d[0] - (-53)) < 0.6 && Math.abs(d[1] - 47) < 0.6, `swung round the shoulder: ${d}`);
  assert.deepEqual(at('translate', 0), [0, 0], 'at rest it sits where it was drawn');
  assert.equal(report.items[0].kind, 'attach');
  const plain = simulatePhysics(yard, swing, [{ kind: 'attach', target: 'lantern', to: 'arm' }]);
  assert.deepEqual(plain.tracks.map((x) => x.property), ['rotate'], 'without orbit it only copies the turn (the old behaviour)');
  assert.throws(() => simulatePhysics(yard, readMotion({ duration: 2, tracks: [{ target: 'arm', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 1, value: [5, 0] }] }] }, yard), [{ kind: 'attach', target: 'lantern', to: 'arm', orbit: true }]), /turning track with a pivot/);
});
