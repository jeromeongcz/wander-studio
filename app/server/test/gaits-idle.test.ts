import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { footContacts, inspectMotion } from '../src/animation/pose.ts';

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="placement" transform="translate(40 160)"><g id="walker">
  <g id="leftThigh"><path d="M-13 142L13 143L10 196L-9 197Z" fill="#62847b"/><g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#789"/><g id="leftFoot"><path d="M-5 232L24 237L22 244L-7 244Z" fill="#283137"/></g></g></g>
  <g id="rightThigh"><path d="M-7 142L20 145L16 197L-5 199Z" fill="#365858"/><g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#4b6866"/><g id="rightFoot"><path d="M-2 232L25 237L22 244L-4 244Z" fill="#171c21"/></g></g></g>
  <g id="pelvis"><path d="M-14 120h30v24h-30z" fill="#456"/></g><g id="head"><circle cx="0" cy="100" r="18" fill="#fdb"/></g></g></g></svg>`;
const art = parseArtwork(svg);
const base = { root: 'walker', left: { upper: 'leftThigh', lower: 'leftShin', foot: 'leftFoot', hip: [0, 150], thigh: 45, shin: 42 },
  right: { upper: 'rightThigh', lower: 'rightShin', foot: 'rightFoot', hip: [4, 150], thigh: 45, shin: 42 }, groundY: 230, start: 0.2, steps: 4, stepSeconds: 0.55, stepLength: 20, lift: 8, bob: 1.5, armSwing: 10 };
const rigSpec = { joints: [{ id: 'hip', target: 'pelvis', pivot: [0, 130] },
  { id: 'leftHip', target: 'leftThigh', pivot: [0, 150] }, { id: 'leftKnee', target: 'leftShin', pivot: [0, 195], parent: 'leftHip' }, { id: 'leftFoot', target: 'leftFoot', pivot: [0, 237], parent: 'leftKnee' },
  { id: 'rightHip', target: 'rightThigh', pivot: [4, 150] }, { id: 'rightKnee', target: 'rightShin', pivot: [4, 195], parent: 'rightHip' }, { id: 'rightFoot', target: 'rightFoot', pivot: [4, 237], parent: 'rightKnee' }] };
const go = (gait: string | undefined, duration = 3) => {
  const m = readMotion({ duration, walk: { ...base, ...(gait ? { gait } : {}) } }, art);
  return { m, rig: readRig(rigSpec, art, m)! };
};

test('a jog is the same planted-foot walk made quicker, longer and higher, and the feet still do not slide', () => {
  const walk = go('walk'), jog = go('jog');
  const walkEnd = Math.max(...walk.m.tracks.flatMap((t) => t.keys.map((k) => k.time)).filter((t) => t < 3));
  const jogEnd = Math.max(...jog.m.tracks.flatMap((t) => t.keys.map((k) => k.time)).filter((t) => t < 3));
  assert.ok(jogEnd < walkEnd, `the jog's steps finish sooner: ${jogEnd} vs ${walkEnd}`);
  const w = footContacts(art, walk.m, walk.rig), j = footContacts(art, jog.m, jog.rig);
  const span = (c: { x: number }[]) => c.at(-1)!.x - c[0].x;
  assert.ok(j.contacts.length >= 3);
  assert.ok(span(j.contacts) / j.contacts.length > span(w.contacts) / w.contacts.length * 0.95, 'longer strides');
  const r = inspectMotion(art, jog.m, jog.rig);
  assert.ok(r.max_slip_px < 0.75, `planted feet hold: ${r.max_slip_px}`);
  assert.equal(r.findings.filter((f) => f.severity === 'error').length, 0, JSON.stringify(r.findings));
  const lift = (g: ReturnType<typeof go>) => Math.max(...g.m.tracks.filter((t) => t.target === 'leftThigh').flatMap((t) => t.keys.map((k) => Math.abs(k.value as number))));
  assert.ok(lift(jog) > lift(walk), 'the knees come up higher');
});

test('a stroll is slower and shorter; an unknown gait is refused; leaving the gait out changes nothing', () => {
  const stroll = go('stroll', 4), walk = go('walk', 4);
  assert.ok(Math.max(...stroll.m.tracks.flatMap((t) => t.keys.map((k) => k.time)).filter((t) => t < 4)) > Math.max(...walk.m.tracks.flatMap((t) => t.keys.map((k) => k.time)).filter((t) => t < 4)), 'slower');
  assert.throws(() => readMotion({ duration: 3, walk: { ...base, gait: 'sprint' } }, art), /walk, stroll, jog or run/);
  assert.equal(JSON.stringify(go(undefined).m), JSON.stringify(go('walk').m), 'a plain walk and gait "walk" are identical');
  assert.ok(inspectMotion(art, stroll.m, stroll.rig).max_slip_px < 0.75);
});

test('idle standing loops seamlessly, leans a little, answers with the head, and differs by seed', () => {
  const idle = (seed: number) => readMotion({ duration: 9, character: { idle: { target: 'pelvis', pivot: [0, 140], degrees: 1.5, shift: 3, head: { target: 'head', pivot: [0, 120] }, seed } } }, art);
  const a = idle(1);
  assert.equal(a.tracks.length, 3);
  for (const t of a.tracks) { assert.deepEqual(t.keys[0].value, t.keys.at(-1)!.value, `${t.target} ${t.property} loops`); assert.ok(t.keys.length <= 80); }
  const body = a.tracks.find((t) => t.target === 'pelvis' && t.property === 'rotate')!;
  const head = a.tracks.find((t) => t.target === 'head')!;
  const span = (t: typeof body) => Math.max(...t.keys.map((k) => k.value as number)) - Math.min(...t.keys.map((k) => k.value as number));
  assert.ok(span(body) > 2 && span(body) < 3.5, `a faint lean: ${span(body)}`);
  assert.ok(span(head) > span(body), 'the head tilts more, the other way');
  const at = (t: typeof body, i: number) => t.keys[i].value as number;
  assert.ok(at(body, 4) * at(head, 4) <= 0 + 1e-6 || Math.abs(at(body, 4)) < 0.2, 'opposite sign (the head keeps level)');
  assert.equal(JSON.stringify(idle(1).tracks), JSON.stringify(a.tracks), 'repeatable');
  assert.notEqual(JSON.stringify(idle(2).tracks), JSON.stringify(a.tracks), 'another seed starts elsewhere in the cycle');
  const f0 = drawFrame(art, a, 0, 360, 640), f9 = drawFrame(art, a, 9, 360, 640);
  assert.equal(f0, f9, 'the first and last frames are identical');
  assert.throws(() => readMotion({ duration: 9, character: { idle: { target: 'pelvis' } } }, art), /pivot/);
  assert.throws(() => readMotion({ duration: 9, character: { idle: { target: 'pelvis', pivot: [0, 0], degrees: 30 } } }, art), /idle lean/);
});
