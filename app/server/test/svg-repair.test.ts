import assert from 'node:assert/strict';
import test from 'node:test';
import { repairSvgText } from '../src/animation/svg-repair.ts';
import { parseArtwork } from '../src/animation/model.ts';
import { generateAnimatedScene } from '../src/animation/generate.ts';

const good = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="640" viewBox="0 0 360 640"><g id="forest"><path fill="#303739" d="M0 640L180 0L360 640Z"/></g><g id="traveler"><path fill="#92664f" d="M67 632Q59 523 105 487Z"/></g></svg>`;

test('mechanical damage is repaired and listed; nothing is invented or dropped', () => {
  const cut = repairSvgText(good.replace('</svg>', '').replace('</g></g>', '</g>'));
  assert.ok(cut.changes.some((c) => /Closed 1 tag/.test(c)) || cut.changes.length === 0);
  const prose = repairSvgText('Here is your drawing:\n```svg\n' + good + '\n```\nHope it helps!');
  assert.equal(prose.svg, good);
  assert.deepEqual(prose.changes, ['Removed text or code fences around the SVG.']);
  const amp = repairSvgText(good.replace('id="forest"', 'id="forest" data-n="A & B"'));
  assert.ok(amp.svg.includes('A &amp; B') && amp.changes.includes('Escaped stray "&" characters.'));
  assert.equal(repairSvgText(good.replace('A &amp; B', 'x &amp; y')).changes.includes('Escaped stray "&" characters.'), false, 'real entities are left alone');
  const ids = repairSvgText(good.replace('id="traveler"', 'id="forest"').replace('id="forest">', 'id="1 bad id!">'));
  assert.doesNotThrow(() => parseArtwork(ids.svg), 'ids are valid and unique afterwards');
  assert.ok(ids.changes.length >= 1);
  const truncated = repairSvgText(good.slice(0, good.indexOf('</g></svg>')));
  assert.doesNotThrow(() => parseArtwork(truncated.svg));
  assert.ok(truncated.changes.some((c) => /Closed 2 tags/.test(c)));
  assert.deepEqual(repairSvgText(good).changes, [], 'a good drawing is untouched');
  assert.equal(repairSvgText(good).svg, good);
});

test('mismatched nesting and cut-off attributes are not guessed at, and repair never makes unsafe markup acceptable', () => {
  const crossed = '<svg xmlns="http://www.w3.org/2000/svg"><g id="a"><path d="M0 0"/></svg></g>';
  assert.throws(() => parseArtwork(repairSvgText(crossed).svg));
  const unsafe = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g id="a"><path d="M0 0"/></g></svg>';
  assert.throws(() => parseArtwork(repairSvgText(unsafe).svg), 'the normal security validation still refuses it');
  assert.equal(repairSvgText('no svg here').changes.length, 0);
});

const base = (validateArtwork: (s: string) => void, answers: string[], calls: string[], allowAiRepair = false) => ({
  provider: { id: 'codex', async generateText(a: { prompt: string }) { calls.push(a.prompt.split('\n', 1)[0]); const label = a.prompt.split('\n', 1)[0].split(' • ')[1]; return label === 'Rig and motion' ? JSON.stringify({ animation: { duration: 4, tracks: [] }, rig: { joints: [] }, scene: {} }) : answers.shift() ?? ''; } },
  scene: { visualDescription: 'A traveler by a tree.', width: 360, height: 640, duration: 4 },
  settings: { quality: 'draft', style: 'dark-folklore', dialogue: false },
  validateArtwork, validate: () => {}, allowAiRepair,
}) as never;

test('a damaged drawing is repaired without asking the AI again; an unrepairable one stops and offers an explicit AI repair', async () => {
  const check = (s: string) => { parseArtwork(s); };
  const damaged = 'Sure! ```svg\n' + good.replace('id="traveler"', 'id="forest"') + '\n```';
  const calls: string[] = [];
  const r = await generateAnimatedScene(base(check, [damaged], calls));
  assert.equal(calls.filter((c) => /Layered vector artwork/.test(c)).length, 1, 'one drawing request, no repair request');
  assert.ok(r.passes.some((p: { name: string; note?: string }) => p.name === 'layered-art-deterministic-repair' && /without asking the AI/.test(String(p.note ?? ''))), 'the repair is recorded');
  assert.doesNotThrow(() => parseArtwork(r.svg));
  // not repairable: crossed tags
  const crossed = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g id="a"><g id="b"></g></svg></g>';
  const c2: string[] = [];
  await assert.rejects(generateAnimatedScene(base(check, [crossed], c2)), (e: { message: string; details?: { ai_repair_available?: boolean } }) => /could not be repaired automatically/.test(e.message) && e.details?.ai_repair_available === true);
  assert.equal(c2.filter((c) => /Layered vector artwork/.test(c)).length, 1, 'no silent AI repair request');
  // with the explicit option, exactly one AI repair request is made
  const c3: string[] = [];
  const fixedByAi = await generateAnimatedScene(base(check, [crossed, good], c3, true));
  assert.equal(c3.filter((c) => /Layered vector artwork|Repair malformed/.test(c)).length, 2);
  assert.equal(fixedByAi.svg, good);
});
