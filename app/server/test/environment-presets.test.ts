import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion } from '../src/animation/model.ts';
import { compileEnvironment, loopPeriod } from '../src/animation/environment-presets.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600">
  <g id="sky"><g id="clouds"><path d="M20 40h80v20h-80z" fill="#fff"/></g></g>
  <g id="trees"><g id="oak"><path d="M180 300h20v200h-20z" fill="#352"/></g><g id="grass"><path d="M0 500h400v100H0z" fill="#3a3"/></g></g>
  <g id="river"><path d="M0 420h400v60H0z" fill="#38c"/></g><g id="fog"><path d="M0 300h400v120H0z" fill="#ddd"/></g>
  <g id="flame"><path d="M300 440l10-40 10 40z" fill="#f90"/></g><g id="rain"><path d="M50 0v1200" stroke="#9cf"/></g><g id="smoke"><path d="M320 380h20v40h-20z" fill="#999"/></g>
</svg>`;
const art = parseArtwork(svg);
const duration = 6;
const spec = (over: Record<string, unknown> = {}) => ({
  wind: { strength: 0.8, direction: 1 },
  effects: [
    { kind: 'sway', target: 'oak', pivot: [190, 500], degrees: 5, seed: 1 },
    { kind: 'sway', target: 'grass', pivot: [200, 600], degrees: 2, seed: 2, wind: 0.3 },
    { kind: 'water', target: 'river', flow: 8, ripple: 0.03, pivot: [200, 420], seed: 3 },
    { kind: 'clouds', target: 'clouds', travel: 60, seed: 4 },
    { kind: 'fog', target: 'fog', seed: 5 },
    { kind: 'fire', target: 'flame', pivot: [310, 440], seed: 6 },
    { kind: 'fall', target: 'rain', tile: 120 },
    { kind: 'rise', target: 'smoke', tile: 90, opacity: 0.7 },
  ],
  ...over,
});
const tracks = () => compileEnvironment(spec(), duration);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

test('every effect loops seamlessly: first and last keys match (or differ by exactly one pattern tile) and the whole clip loops', () => {
  for (const t of tracks()) {
    const first = t.keys[0].value, last = t.keys.at(-1)!.value;
    const tiled = t.target === 'rain' || t.target === 'smoke'; // sawtooth effects: each cycle restarts where the last one ended, hidden by the pattern repeating (smoke is fully faded then)
    if (t.target === 'smoke' && t.property === 'opacity') assert.equal(t.keys.at(-1)!.value, 0, 'smoke has faded out exactly when its cycle restarts');
    if (!tiled) assert.ok(same(first, last), `${t.target} ${t.property}: ${JSON.stringify(first)} vs ${JSON.stringify(last)}`);
    assert.equal(t.keys[0].time, 0);
    assert.equal(t.keys.at(-1)!.time, duration);
    assert.ok(t.keys.length <= 80, `${t.target} stays within the key limit: ${t.keys.length}`);
    assert.ok(t.keys.every((k, i, all) => i === 0 || k.time > all[i - 1].time), `${t.target} keys strictly increase`);
  }
  const m = readMotion({ duration, environment: spec() }, art);
  const at = (t: number) => drawFrame(art, m, t, 400, 600);
  // untiled effects look identical at the start and end of the clip; tiled ones differ by exactly a tile, which the pattern repeats
  const strip = (s: string) => s.replace(/<g id="(rain|smoke)"[^>]*>/g, '<g id="$1">');
  assert.equal(strip(at(0)), strip(at(duration)));
});

test('a falling pattern slides exactly one tile per cycle, so each cycle ends where it began', () => {
  const rain = tracks().find((t) => t.target === 'rain')!;
  const { cycles } = loopPeriod(duration, 1.4, 2);
  assert.equal(rain.keys.length, cycles * 2);
  const ends = rain.keys.filter((_, i) => i % 2 === 1).map((k) => (k.value as number[])[1]);
  assert.ok(ends.every((v) => v === 120));
  assert.equal((rain.keys[0].value as number[])[1], 0);
  assert.ok((tracks().find((t) => t.target === 'smoke' && t.property === 'translate')!.keys.at(-1)!.value as number[])[1] === -90, 'smoke rises');
});

test('effects are independent and repeatable: same seed, same tracks; another seed shifts only that effect', () => {
  assert.ok(same(tracks(), tracks()));
  const other = compileEnvironment(spec({ effects: spec().effects.map((e) => (e.target === 'oak' ? { ...e, seed: 99 } : e)) }), duration);
  const a = tracks();
  const changed = a.filter((t, i) => !same(t, other[i])).map((t) => t.target);
  assert.deepEqual(changed, ['oak']);
  // two trees with different seeds do not sway in lockstep
  const pair = compileEnvironment({ effects: [{ kind: 'sway', target: 'oak', pivot: [0, 0], seed: 1 }, { kind: 'sway', target: 'grass', pivot: [0, 0], seed: 2 }] }, duration);
  assert.notDeepEqual(pair[0].keys.map((k) => k.value), pair[1].keys.map((k) => k.value));
});

test('wind drives sway: stronger wind moves more and leans downwind; weight 0 means a calm tree', () => {
  const amp = (strength: number, weight = 1, direction = 1) => {
    const t = compileEnvironment({ wind: { strength, direction }, effects: [{ kind: 'sway', target: 'oak', pivot: [190, 500], degrees: 6, wind: weight, seed: 1 }] }, duration)[0];
    const v = t.keys.map((k) => k.value as number);
    return { span: Math.max(...v) - Math.min(...v), mean: v.reduce((n, x) => n + x, 0) / v.length };
  };
  assert.ok(amp(1).span > amp(0.2).span * 1.8, 'a gale sways more than a breeze');
  assert.ok(amp(1, 0).span < amp(1, 1).span, 'a sheltered tree sways less');
  assert.ok(amp(1, 1, 1).mean > 0 && amp(1, 1, -1).mean < 0, 'it leans the way the wind blows');
});

test('periods are fitted to the clip, including long clips, so loops stay seamless and within limits', () => {
  assert.deepEqual(loopPeriod(6, 3.2), { period: 3, cycles: 2 });
  const long = loopPeriod(60, 1);
  assert.ok(long.cycles * 8 + 1 <= 78 && Math.abs(long.period * long.cycles - 60) < 1e-9);
  const m = readMotion({ duration: 60, environment: { effects: [{ kind: 'sway', target: 'oak', pivot: [190, 500], period: 0.5 }] } }, art);
  assert.ok(m.tracks[0].keys.length <= 80);
});

test('effects play in real frames: sway rotates, clouds move, fog fades, fire changes height', () => {
  const m = readMotion({ duration, environment: spec() }, art);
  const t = (id: string, time: number) => parseArtwork(drawFrame(art, m, time, 400, 600)).ids.get(id)?.attr;
  const rot = (time: number) => Number(/rotate\(([-\d.]+)/.exec(t('oak', time)!.transform ?? '')?.[1] ?? 0);
  assert.ok(new Set([0.5, 1, 1.5, 2, 2.5].map(rot).map((v) => v.toFixed(2))).size > 2, 'the tree moves over time');
  assert.notEqual(t('clouds', 1)?.transform, t('clouds', 4)?.transform);
  assert.notEqual(t('fog', 0.4)?.opacity, t('fog', 2.2)?.opacity);
  assert.notEqual(t('flame', 0.5)?.transform, t('flame', 1.7)?.transform);
});

test('bad specs are refused clearly', () => {
  const refuses = (environment: unknown, re: RegExp) => assert.throws(() => readMotion({ duration, environment }, art), re);
  refuses({ effects: [] }, /1–24/);
  refuses({ effects: [{ kind: 'tornado', target: 'oak' }] }, /one of/);
  refuses({ effects: [{ kind: 'sway', target: 'oak' }] }, /pivot/);
  refuses({ effects: [{ kind: 'sway', target: 'oak', pivot: [0, 0], degrees: 90 }] }, /sway angle/);
  refuses({ effects: [{ kind: 'sway', target: 'ghost', pivot: [0, 0] }] }, /./);
  refuses({ effects: [{ kind: 'sway', target: 'oak', pivot: [0, 0] }, { kind: 'sway', target: 'oak', pivot: [0, 0] }] }, /already has/);
  refuses({ effects: [{ kind: 'fall', target: 'rain' }] }, /tile/);
  refuses({ effects: [{ kind: 'fog', target: 'fog', opacity: [0.9, 0.2] }] }, /lower value first/);
  refuses({ wind: { strength: 3 }, effects: [{ kind: 'clouds', target: 'clouds' }] }, /wind strength/);
  assert.deepEqual(compileEnvironment(undefined, 5), []);
});

test('environment effects coexist with character presets and other motion without disturbing them', () => {
  const base = readMotion({ duration, cycles: [{ target: 'oak', property: 'opacity', from: 1, to: 0.9, period: 2 }] }, art);
  const both = readMotion({ duration, cycles: [{ target: 'oak', property: 'opacity', from: 1, to: 0.9, period: 2 }], environment: { effects: [{ kind: 'clouds', target: 'clouds' }] } }, art);
  assert.equal(both.tracks.length, base.tracks.length + 1);
  assert.deepEqual(both.tracks.find((x) => x.target === 'oak'), base.tracks.find((x) => x.target === 'oak'));
});

import { addProcedural } from '../src/animation/motion-editor.ts';
test('procedural motion is added next to a clip’s own tracks and validated; it refuses empty or conflicting requests', () => {
  const base = readMotion({ duration, tracks: [{ target: 'oak', property: 'rotate', pivot: [190, 500], keys: [{ time: 0, value: 0 }, { time: 6, value: 3 }] }] }, art);
  const before = JSON.stringify(base);
  const next = addProcedural(art, base, undefined, duration, { environment: { effects: [{ kind: 'clouds', target: 'clouds' }] }, character: { blink: { target: 'sky', pivot: [10, 10] } } });
  assert.equal(next.tracks.length, 3);
  assert.deepEqual(next.tracks[0], base.tracks[0]);
  assert.equal(JSON.stringify(base), before);
  assert.equal(addProcedural(art, undefined, undefined, 4, { environment: { effects: [{ kind: 'clouds', target: 'clouds' }] } }).duration, 4, 'works on a scene with no motion yet');
  assert.throws(() => addProcedural(art, base, undefined, duration, {}), /Choose what to add/);
  assert.throws(() => addProcedural(art, base, undefined, duration, { environment: { effects: [{ kind: 'sway', target: 'oak', pivot: [0, 0] }] } }), /./, 'a part already turning cannot be given a second rotate track');
});

const creatureArt = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600"><g id="deer"><path d="M0 0h20v12H0z" fill="#a73"/></g><g id="birdA"><path d="M0 0h10v6H0z" fill="#333"/></g><g id="birdB"><path d="M0 0h10v6H0z" fill="#333"/></g><g id="birdC"><path d="M0 0h10v6H0z" fill="#333"/></g><g id="lamp"><circle r="12" fill="#fe9"/></g><g id="shade"><rect width="400" height="600" fill="#003"/></g></svg>`);
const at = (m: ReturnType<typeof readMotion>, id: string, t: number) => parseArtwork(drawFrame(creatureArt, m, t, 400, 600)).ids.get(id)?.attr ?? {};
const pos = (m: ReturnType<typeof readMotion>, id: string, t: number) => (/translate\(([-\d.]+) ([-\d.]+)\)/.exec(at(m, id, t).transform ?? '') ?? []).slice(1).map(Number);

test('a creature walks its path and back, returns to where it began, and faces the way it goes', () => {
  const spec = { effects: [{ kind: 'creature', target: 'deer', path: [[0, 0], [120, 0], [160, -10]], gait: 'walk', bob: 4, mirror: 'birdA', period: 6 }] };
  const m = readMotion({ duration: 6, environment: spec }, creatureArt);
  const xs = Array.from({ length: 61 }, (_, i) => pos(m, 'deer', i / 10)[0]);
  assert.ok(Math.max(...xs) > 100 && Math.min(...xs) < 20, `it covers the path: ${Math.min(...xs)}..${Math.max(...xs)}`);
  assert.ok(Math.abs(xs[0] - xs.at(-1)!) < 1, 'the clip loops: it ends where it began');
  const shown = (id: string, t: number) => at(m, id, t).display !== 'none';
  const facing = new Set(Array.from({ length: 60 }, (_, i) => `${shown('deer', i / 10 + 0.05)}/${shown('birdA', i / 10 + 0.05)}`));
  assert.deepEqual([...facing].sort(), ['false/true', 'true/false'], 'the art faces right going out and its mirror shows coming back, never both or neither');
  assert.deepEqual(pos(m, 'birdA', 2.2), pos(m, 'deer', 2.2), 'the mirrored copy travels with it');
  assert.throws(() => readMotion({ duration: 6, environment: { effects: [{ kind: 'creature', target: 'deer', path: [[0, 0], [50, 0]], mirror: 'ghost' }] } }, creatureArt), /./);
  assert.throws(() => readMotion({ duration: 6, environment: { effects: [{ kind: 'creature', target: 'deer', path: [[0, 0]] }] } }, creatureArt), /2–8 points/);
  assert.throws(() => readMotion({ duration: 6, environment: { effects: [{ kind: 'creature', target: 'deer', path: [[0, 0], [5, 5]], gait: 'swim' }] } }, creatureArt), /walk, fly or hop/);
});

test('a crowd varies by member but is repeatable: same seed, same crowd; each bird differs', () => {
  const crowd = (seed: number) => readMotion({ duration: 8, environment: { effects: [{ kind: 'creatures', targets: ['birdA', 'birdB', 'birdC'], path: [[0, 0], [200, -30]], gait: 'fly', seed }] } }, creatureArt);
  const a = crowd(3), b = crowd(3), c = crowd(4);
  assert.equal(JSON.stringify(a.tracks), JSON.stringify(b.tracks));
  assert.notEqual(JSON.stringify(a.tracks), JSON.stringify(c.tracks));
  assert.equal(a.tracks.length, 3);
  const keysOf = (id: string) => JSON.stringify(a.tracks.find((t) => t.target === id)!.keys);
  assert.ok(new Set([keysOf('birdA'), keysOf('birdB'), keysOf('birdC')]).size === 3, 'no two birds fly in lockstep');
  assert.ok(a.tracks.every((t) => t.keys.length <= 80));
  assert.throws(() => readMotion({ duration: 8, environment: { effects: [{ kind: 'creatures', targets: [], path: [[0, 0], [1, 1]] }] } }, creatureArt), /1–12/);
});

test('lamp glow flickers and returns to full; daylight darkens and lightens once per clip, ending where it began', () => {
  const m = readMotion({ duration: 8, environment: { effects: [{ kind: 'glow', target: 'lamp', flicker: 0.4, seed: 2 }, { kind: 'daylight', target: 'shade', opacity: [0, 0.6] }] } }, creatureArt);
  const glow = m.tracks.find((t) => t.target === 'lamp')!;
  assert.equal(glow.keys[0].value, 1); assert.equal(glow.keys.at(-1)!.value, 1);
  assert.ok(glow.keys.some((k) => (k.value as number) < 0.8), 'it dims irregularly');
  const op = (t: number) => Number(at(m, 'shade', t).opacity);
  assert.ok(Math.abs(op(0) - 0) < 0.01 && Math.abs(op(8) - 0) < 0.01, 'the same light at both ends');
  assert.ok(Math.abs(op(4) - 0.6) < 0.01, `darkest at the middle: ${op(4)}`);
  assert.throws(() => readMotion({ duration: 8, environment: { effects: [{ kind: 'daylight', target: 'shade', opacity: [0.9, 0.1] }] } }, creatureArt), /lower value first/);
});

const tentacle = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
  <g id="t1"><rect x="100" y="100" width="12" height="40"/><g id="t2"><rect x="100" y="140" width="10" height="40"/><g id="t3"><rect x="100" y="180" width="8" height="40"/></g></g></g>
  <g id="f1"><circle cx="300" cy="100" r="3"/></g><g id="f2"><circle cx="320" cy="120" r="3"/></g><g id="f3"><circle cx="340" cy="90" r="3"/></g></svg>`);
const rotAt = (m: ReturnType<typeof readMotion>, id: string, t: number) => Number(/rotate\(([-\d.]+)/.exec(parseArtwork(drawFrame(tentacle, m, t, 400, 400)).ids.get(id)?.attr.transform ?? '')?.[1] ?? 0);

test('a chain bends along its length: each segment is later and wider than the one before, and the clip loops', () => {
  const chain = { effects: [{ kind: 'chain', targets: ['t1', 't2', 't3'], pivots: [[106, 100], [105, 140], [104, 180]], degrees: 10, lag: 0.15, period: 2 }] };
  const m = readMotion({ duration: 6, environment: chain }, tentacle);
  assert.equal(m.tracks.length, 3);
  const peak = (id: string) => Math.max(...Array.from({ length: 60 }, (_, i) => Math.abs(rotAt(m, id, i / 10))));
  assert.ok(peak('t3') > peak('t2') && peak('t2') > peak('t1'), `tip swings widest: ${peak('t1')} ${peak('t2')} ${peak('t3')}`);
  const firstPeak = (id: string) => { let best = 0, at = 0; for (let i = 0; i <= 20; i++) { const v = Math.abs(rotAt(m, id, i / 10)); if (v > best) { best = v; at = i; } } return at; };
  assert.ok(firstPeak('t2') !== firstPeak('t1') || firstPeak('t3') !== firstPeak('t2'), 'the segments are out of step with each other');
  assert.equal(rotAt(m, 't2', 0), rotAt(m, 't2', 6), 'the first and last frames match, so it loops');
  assert.deepEqual(readMotion({ duration: 6, environment: chain }, tentacle), m, 'deterministic');
  assert.throws(() => readMotion({ duration: 6, environment: { effects: [{ kind: 'chain', targets: ['t1', 't2'], pivots: [[0, 0]] }] } }, tentacle), /one pivot per segment/);
  assert.throws(() => readMotion({ duration: 6, environment: { effects: [{ kind: 'chain', targets: ['t1'], pivots: [[0, 0]] }] } }, tentacle), /2–12/);
});

test('particles each wander on their own loop and twinkle; the same seed gives the same swarm', () => {
  const swarm = (seed: number) => readMotion({ duration: 8, environment: { effects: [{ kind: 'particles', targets: ['f1', 'f2', 'f3'], reach: 30, opacity: [0.2, 1], seed }] } }, tentacle);
  const a = swarm(5);
  assert.equal(a.tracks.length, 6, 'a position track and a twinkle track for each');
  const pos = (m: ReturnType<typeof readMotion>, id: string) => m.tracks.find((t) => t.target === id && t.property === 'translate')!.keys.map((k) => JSON.stringify(k.value)).join();
  assert.notEqual(pos(a, 'f1'), pos(a, 'f2'), 'each moves differently');
  assert.deepEqual(swarm(5), a);
  assert.notEqual(pos(swarm(6), 'f1'), pos(a, 'f1'), 'another seed, another swarm');
  const tw = a.tracks.find((t) => t.target === 'f1' && t.property === 'opacity')!.keys.map((k) => k.value as number);
  assert.ok(Math.min(...tw) >= 0.2 - 1e-6 && Math.max(...tw) <= 1 + 1e-6 && Math.max(...tw) - Math.min(...tw) > 0.5, 'twinkles between its limits');
  const t0 = a.tracks.find((t) => t.target === 'f1' && t.property === 'translate')!.keys;
  assert.deepEqual(t0[0].value, t0.at(-1)!.value, 'returns to where it began');
  assert.ok(t0.every((k) => Math.abs((k.value as number[])[0]) <= 30.01 && Math.abs((k.value as number[])[1]) <= 30.01), 'stays within its reach');
  assert.throws(() => readMotion({ duration: 8, environment: { effects: [{ kind: 'particles', targets: [] }] } }, tentacle), /1–24/);
});


test('a creature\'s limbs swing in time with its steps, about their own joints, and loop with the path', () => {
  const limbArt = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600"><g id="beast"><path d="M0 0h20v12H0z"/><g id="legA"><path d="M2 12h3v10H2z"/></g><g id="legB"><path d="M14 12h3v10h-3z"/></g></g></svg>`);
  const spec = { effects: [{ kind: 'creature', target: 'beast', path: [[0, 0], [120, 0]], gait: 'walk', period: 6, limbs: [{ target: 'legA', pivot: [3, 12], degrees: 30 }, { target: 'legB', pivot: [15, 12], degrees: 30 }] }] };
  const m = readMotion({ duration: 6, environment: spec }, limbArt);
  const a = m.tracks.find((x) => x.target === 'legA')!, b = m.tracks.find((x) => x.target === 'legB')!;
  const vals = (tr: typeof a) => tr.keys.map((k) => k.value as number);
  assert.ok(Math.max(...vals(a).map(Math.abs)) > 20 && Math.max(...vals(a).map(Math.abs)) <= 30.01, 'swings about its limit');
  assert.deepEqual(a.pivot, [3, 12]);
  assert.equal(a.keys[0].value, a.keys.at(-1)!.value, 'loops with the path');
  assert.notDeepEqual(vals(a), vals(b), 'the two legs are out of step');
  assert.deepEqual(readMotion({ duration: 6, environment: spec }, limbArt), m, 'deterministic');
  assert.throws(() => readMotion({ duration: 6, environment: { effects: [{ ...spec.effects[0], limbs: [] }] } }, limbArt), /1–8 limbs/);
});
