import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { addInteractions } from '../src/animation/motion-editor.ts';
import { footContacts } from '../src/animation/pose.ts';
import { compileInteractions } from '../src/animation/interactions.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640">
  <g id="placement" transform="translate(40 160)"><g id="walker">
    <g id="leftThigh"><path d="M-13 142L13 143L10 196L-9 197Z" fill="#62847b"/><g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#789"/><g id="leftFoot"><path d="M-5 232L24 237L22 244L-7 244Z" fill="#283137"/></g></g></g>
    <g id="rightThigh"><path d="M-7 142L20 145L16 197L-5 199Z" fill="#365858"/><g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#4b6866"/><g id="rightFoot"><path d="M-2 232L25 237L22 244L-4 244Z" fill="#171c21"/></g></g></g>
    <g id="pelvis"><path d="M-14 120h30v24h-30z" fill="#456"/></g></g></g>
  <g id="print1"><ellipse cx="0" cy="0" rx="8" ry="4" fill="#321"/></g><g id="print2"><ellipse cx="0" cy="0" rx="8" ry="4" fill="#321"/></g><g id="print3"><ellipse cx="0" cy="0" rx="8" ry="4" fill="#321"/></g><g id="print4"><ellipse cx="0" cy="0" rx="8" ry="4" fill="#321"/></g>
  <g id="dust"><circle cx="0" cy="0" r="6" fill="#cba"/></g><g id="shadow"><ellipse cx="0" cy="0" rx="30" ry="6" fill="#000"/></g><g id="grass"><path d="M200 380v-40h6z" fill="#3a3"/></g>
</svg>`;
const art = parseArtwork(svg);
const walk = { root: 'walker', left: { upper: 'leftThigh', lower: 'leftShin', foot: 'leftFoot', hip: [0, 150], thigh: 45, shin: 42 },
  right: { upper: 'rightThigh', lower: 'rightShin', foot: 'rightFoot', hip: [4, 150], thigh: 45, shin: 42 }, groundY: 230, start: 0.2, steps: 4, stepSeconds: 0.55, stepLength: 24, lift: 11, bob: 2 };
const motion = readMotion({ duration: 2.6, walk }, art);
const rigSpec = { joints: [
  { id: 'hip', target: 'pelvis', pivot: [0, 130] },
  { id: 'leftHip', target: 'leftThigh', pivot: [0, 150] }, { id: 'leftKnee', target: 'leftShin', pivot: [0, 195], parent: 'leftHip' }, { id: 'leftFoot', target: 'leftFoot', pivot: [0, 237], parent: 'leftKnee' },
  { id: 'rightHip', target: 'rightThigh', pivot: [4, 150] }, { id: 'rightKnee', target: 'rightShin', pivot: [4, 195], parent: 'rightHip' }, { id: 'rightFoot', target: 'rightFoot', pivot: [4, 237], parent: 'rightKnee' },
] };
const rig = readRig(rigSpec, art, motion)!;
const attr = (m: ReturnType<typeof readMotion>, id: string, t: number) => parseArtwork(drawFrame(art, m, t, 360, 640)).ids.get(id)?.attr ?? {};
const tr = (m: ReturnType<typeof readMotion>, id: string, t: number) => (/translate\(([-\d.]+) ([-\d.]+)\)/.exec(attr(m, id, t).transform ?? '') ?? []).slice(1).map(Number);

test('foot contacts come from the real pose: one per step, in time order, on the ground, moving forward', () => {
  const { contacts, feet, ground } = footContacts(art, motion, rig);
  assert.deepEqual(feet.sort(), ['leftFoot', 'rightFoot']);
  assert.ok(contacts.length >= 3 && contacts.length <= 6, `about one landing per step: ${contacts.length}`);
  assert.ok(contacts.every((c, i, a) => i === 0 || c.t >= a[i - 1].t));
  assert.ok(contacts.every((c) => Math.abs(c.y - ground) < 1.5), 'each lands on the ground line');
  assert.ok(contacts.at(-1)!.x > contacts[0].x, 'the walker moves forward');
  assert.deepEqual(footContacts(art, motion, rig), footContacts(art, motion, rig), 'repeatable');
  assert.throws(() => footContacts(art, motion, rig, { feet: ['ghost'] }), /no rig joint called/);
  assert.throws(() => footContacts(art, motion, readRig({ joints: [rigSpec.joints[0]] }, art, motion)!), /No foot joints/);
});

test('footprints appear at each landing, in order, and stay where the foot landed', () => {
  const { tracks, report } = compileInteractions(art, motion, rig, { footprints: { targets: ['print1', 'print2', 'print3', 'print4'] } });
  const { contacts } = footContacts(art, motion, rig);
  assert.equal(report.items[0].kind, 'footprints');
  const m = readMotion({ duration: 2.6, tracks: [...motion.tracks, ...tracks] as never }, art);
  const first = contacts[0];
  assert.equal(attr(m, 'print1', Math.max(0, first.t - 0.1)).opacity, '0', 'hidden before its step');
  assert.ok(Number(attr(m, 'print1', first.t + 0.4).opacity) > 0.8, 'visible after it');
  const [x, y] = tr(m, 'print1', 2.5);
  assert.ok(Math.abs(x - first.x) < 0.5 && Math.abs(y - first.y) < 0.5, `placed where the foot landed: ${x},${y} vs ${first.x},${first.y}`);
  assert.ok(Number(attr(m, 'print2', 2.55).opacity) > 0.8 || contacts.length < 2);
  // fewer contacts than prints: the extra prints stay hidden
  if (contacts.length < 4) assert.equal(attr(m, 'print4', 2.5).opacity, '0');
});

test('dust puffs at every landing: appears, grows and fades, then waits for the next', () => {
  const { tracks } = compileInteractions(art, motion, rig, { dust: { target: 'dust', seconds: 0.4, size: 2 } });
  assert.equal(tracks.length, 3);
  const m = readMotion({ duration: 2.6, tracks: [...motion.tracks, ...tracks] as never }, art);
  const { contacts } = footContacts(art, motion, rig);
  const c = contacts[0];
  assert.ok(Number(attr(m, 'dust', c.t + 0.05).opacity) > 0.5, 'a puff at the landing');
  assert.ok(Number(attr(m, 'dust', c.t + 0.39).opacity) < 0.2, 'fading away');
  assert.equal(attr(m, 'dust', Math.max(0, c.t - 0.05)).opacity, '0', 'nothing before the first landing');
  const [x] = tr(m, 'dust', c.t + 0.1);
  assert.ok(Math.abs(x - c.x) < 1, 'at the landing spot');
  assert.ok(tracks.every((t) => t.keys.length <= 80 && t.keys.every((k, i, a) => i === 0 || k.time > a[i - 1].time)));
});

test('events can come from elsewhere, such as a drop’s impact times, and a splash rises', () => {
  const { tracks, report } = compileInteractions(art, motion, undefined, { source: { events: [{ time: 1, x: 100, y: 500 }, { time: 2, x: 140, y: 500 }] }, splash: { target: 'dust', rise: 40, seconds: 0.5 } });
  assert.equal(report.contacts, 2);
  const m = readMotion({ duration: 2.6, tracks: [...motion.tracks, ...tracks] as never }, art);
  assert.ok(tr(m, 'dust', 1.45)[1] < tr(m, 'dust', 1.02)[1], 'the splash climbs while it fades');
  assert.throws(() => compileInteractions(art, motion, undefined, { dust: { target: 'dust' } }), /rig with foot joints|explicit contact events/);
});

test('a contact shadow shrinks and fades while the body is off the ground, and sits under the feet', () => {
  const jump = readMotion({ duration: 2.6, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 1, value: [0, 0] }, { time: 1.3, value: [0, -60], ease: 'smooth' }, { time: 1.6, value: [0, 0], ease: 'smooth' }, { time: 2.6, value: [0, 0] }] }] }, art);
  const jrig = readRig(rigSpec, art, jump)!;
  const { tracks } = compileInteractions(art, jump, jrig, { shadow: { target: 'shadow', fall: 0.8, opacity: 0.6 } });
  const m = readMotion({ duration: 2.6, tracks: [...jump.tracks, ...tracks] as never }, art);
  const op = (t: number) => Number(attr(m, 'shadow', t).opacity);
  assert.ok(Math.abs(op(0.5) - 0.6) < 0.01, `full strength on the ground: ${op(0.5)}`);
  assert.ok(op(1.3) < 0.3, `faint at the top of the jump: ${op(1.3)}`);
  assert.ok(Math.abs(op(2.4) - 0.6) < 0.01, 'back to full on landing');
  const scale = (t: number) => Number(/scale\(([-\d.]+)/.exec(attr(m, 'shadow', t).transform ?? '')?.[1]);
  assert.ok(scale(1.3) < scale(0.5), 'and smaller');
});

test('vegetation bends away while the body is near and springs back as it passes', () => {
  const { body } = footContacts(art, motion, rig);
  const span = body.at(-1)!.x - body[0].x;
  const mid = body[0].x + span / 2;
  assert.ok(span > 40, `the walker travels: ${span}`);
  const { tracks } = compileInteractions(art, motion, rig, { vegetation: [{ target: 'grass', pivot: [203, 380], x: mid, radius: span / 3, degrees: 20 }] });
  const m = readMotion({ duration: 2.6, tracks: [...motion.tracks, ...tracks] as never }, art);
  const rot = (t: number) => Number(/rotate\(([-\d.]+)/.exec(attr(m, 'grass', t).transform ?? '')?.[1] ?? 0);
  const all = Array.from({ length: 27 }, (_, i) => rot(i * 0.1));
  assert.ok(Math.max(...all.map(Math.abs)) > 8, 'it bends when the walker is near');
  assert.ok(Math.abs(rot(0)) < 0.5 && Math.abs(rot(2.6)) < 0.5, 'and is upright while the walker is far, before and after');
  assert.ok(all.some((v) => v > 2) && all.some((v) => v < -2), 'it leans one way as the walker approaches and the other as it leaves');
  assert.ok(Math.max(...all.map(Math.abs)) <= 20.01, 'never beyond its limit');
});

test('contact effects are added to a saved clip without touching its tracks, and bad requests are refused', () => {
  const before = JSON.stringify(motion);
  const { animation, report } = addInteractions(art, motion, rig, { dust: { target: 'dust' }, shadow: { target: 'shadow' } });
  assert.equal(JSON.stringify(motion), before);
  assert.deepEqual(animation.tracks.slice(0, motion.tracks.length), motion.tracks);
  assert.equal(report.items.length, 2);
  const refuses = (spec: unknown, re: RegExp) => assert.throws(() => compileInteractions(art, motion, rig, spec), re);
  refuses({}, /Choose footprints/);
  refuses('x', /object/);
  refuses({ dust: { target: 'ghost' } }, /not a named SVG group/);
  refuses({ dust: { target: 'walker' } }, /already has|top-level/);
  refuses({ dust: { target: 'dust', size: 9 } }, /dust size/);
  refuses({ footprints: { targets: [] } }, /1–24/);
  refuses({ vegetation: [{ target: 'grass', x: 1 }] }, /pivot/);
  refuses({ shadow: { target: 'shadow', fall: 3 } }, /falloff/);
  assert.throws(() => addInteractions(art, undefined, rig, { dust: { target: 'dust' } }), /Save an animation/);
});

test('a reflection mirrors its source about the waterline, and a cast shadow follows it with an offset', () => {
  const src = readMotion({ duration: 2.6, tracks: [
    { target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 1, value: [30, -20], ease: 'smooth' }, { time: 2.6, value: [60, 0], ease: 'smooth' }] },
    { target: 'pelvis', property: 'rotate', pivot: [10, 100], keys: [{ time: 0, value: 0 }, { time: 2.6, value: 15 }] },
  ] }, art);
  const { tracks, report } = compileInteractions(art, src, undefined, { reflection: { target: 'print1', source: 'walker', waterline: 400 }, cast_shadow: { target: 'shadow', source: 'walker', offset: [12, 6] } });
  assert.deepEqual(report.items.map((i) => i.kind), ['reflection', 'cast_shadow']);
  const refl = tracks.find((t) => t.target === 'print1')!;
  assert.deepEqual(refl.keys.map((k) => k.value), [[0, -0], [30, 20], [60, -0]].map((v) => v.map((n) => (n === 0 ? 0 : n))).map((v) => (v[1] === -0 ? [v[0], 0] : v)), 'up becomes down');
  const shadow = tracks.find((t) => t.target === 'shadow')!;
  assert.deepEqual(shadow.keys.map((k) => k.time), src.tracks[0].keys.map((k) => k.time), 'locked to the source’s timing');
  assert.deepEqual(shadow.keys[1].value, [42, -14]);
  const turned = compileInteractions(art, src, undefined, { reflection: { target: 'print2', source: 'pelvis', waterline: 400 } }).tracks[0];
  assert.equal(turned.property, 'rotate');
  assert.deepEqual(turned.pivot, [10, 700], 'the pivot is mirrored about the waterline');
  assert.equal(turned.keys.at(-1)!.value, -15, 'and it turns the other way');
  const m = readMotion({ duration: 2.6, tracks: [...src.tracks, ...tracks] as never }, art);
  assert.ok(m.tracks.length === 4);
  assert.throws(() => compileInteractions(art, src, undefined, { reflection: { target: 'print3', source: 'print4', waterline: 1 } }), /no moving or turning/);
  assert.throws(() => compileInteractions(art, src, undefined, { cast_shadow: { target: 'shadow', source: 'pelvis' } }), /no moving/);
  assert.throws(() => compileInteractions(art, src, undefined, { reflection: { target: 'print1', source: 'walker', waterline: 'x' } }), /waterline/);
});

test('a cast shadow thrown by a light angle is pushed sideways and stretched by the slant; a high light barely moves it', () => {
  const src = readMotion({ duration: 2.6, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 2.6, value: [60, 0], ease: 'smooth' }] }] }, art);
  const cast = (light: Record<string, unknown>) => compileInteractions(art, src, undefined, { cast_shadow: { target: 'shadow', source: 'walker', light } });
  const low = cast({ angle: 45, height: 100, pivot: [10, 240] });
  const shadow = low.tracks.find((t) => t.target === 'shadow' && t.property === 'translate')!;
  assert.deepEqual(shadow.keys.at(-1)!.value, [160, 0], 'moved 60 by the walker and 100 by a 45 degree light');
  const stretch = low.tracks.find((t) => t.target === 'shadow' && t.property === 'scale')!;
  assert.deepEqual(stretch.keys[0].value, [1.6, 1], 'stretched by 60% of the slant');
  assert.deepEqual(stretch.pivot, [10, 240]);
  const high = cast({ angle: 5, height: 100, pivot: [10, 240] });
  assert.ok((high.tracks.find((t) => t.target === 'shadow' && t.property === 'translate')!.keys.at(-1)!.value as number[])[0] < 70, 'a light almost overhead throws a short shadow');
  const left = cast({ angle: -45, height: 100, pivot: [10, 240] });
  assert.deepEqual(left.tracks.find((t) => t.target === 'shadow' && t.property === 'translate')!.keys.at(-1)!.value, [-40, 0], 'from the right the shadow falls left');
  assert.equal(low.report.items[0].tracks, 2);
  assert.throws(() => cast({ angle: 95, height: 100, pivot: [0, 0] }), /light angle/);
  const m = readMotion({ duration: 2.6, tracks: [...src.tracks, ...low.tracks] as never }, art);
  assert.ok(m.tracks.length >= 3);
});


test('a reflection can ripple: its width wobbles gently about the waterline and the wobble loops', () => {
  const src = readMotion({ duration: 4.8, tracks: [{ target: 'walker', property: 'translate', keys: [{ time: 0, value: [0, 0] }, { time: 4.8, value: [60, 0], ease: 'smooth' }] }] }, art);
  const { tracks } = compileInteractions(art, src, undefined, { reflection: { target: 'print1', source: 'walker', waterline: 400, ripple: { amount: 0.05, period: 2.4, pivot: [30, 400] } } });
  const wobble = tracks.find((x) => x.target === 'print1' && x.property === 'scale')!;
  const widths = wobble.keys.map((k) => (k.value as [number, number])[0]);
  assert.ok(Math.max(...widths) <= 1.0501 && Math.min(...widths) >= 0.9499, 'within the amount');
  assert.ok(Math.max(...widths) - Math.min(...widths) > 0.08, 'and it really wobbles');
  assert.equal(widths[0], widths.at(-1), 'the wobble loops');
  assert.deepEqual(wobble.pivot, [30, 400]);
  assert.ok((wobble.keys.map((k) => (k.value as [number, number])[1])).every((h) => h === 1), 'only the width changes');
  assert.ok(tracks.some((x) => x.target === 'print1' && x.property === 'translate'), 'the mirroring itself is still there');
  assert.throws(() => compileInteractions(art, src, undefined, { reflection: { target: 'print1', source: 'walker', waterline: 400, ripple: { amount: 0.5 } } }), /ripple amount/);
});
