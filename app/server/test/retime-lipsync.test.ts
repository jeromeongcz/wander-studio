import assert from 'node:assert/strict';
import test from 'node:test';
import { drawFrame, parseArtwork, readMotion } from '../src/animation/model.ts';
import { retimeMotion } from '../src/animation/motion-editor.ts';

const source='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><g id="definition"><path d="M2 2L5 6"/></g></defs><g id="arm"><path d="M20 20L28 20"/><g id="forearm"><path d="M28 20L33 20"/></g></g><g id="face"><g id="mouthRest"><path d="M8 8L13 8"/></g><g id="mouthOpen"><path d="M8 8Q10 15 13 8Z"/></g><g id="mouthRound"><path d="M8 8Q10 15 13 8Q12 5 8 8Z"/></g></g><g id="lantern"><path id="flame" d="M20 10L25 20Z"/></g></svg>';
const drawing=parseArtwork(source);
const visemes={groups:{rest:'mouthRest',open:'mouthOpen',round:'mouthRound'},cues:[{start:0.5,end:1,shape:'open'},{start:1,end:1.5,shape:'round'},{start:2,end:2.5,shape:'round'}]};
const shown=(frame:string,group:string)=>new RegExp(`id="${group}"[^>]+display="inline"`).test(frame);

test('retiming the motion carries the mouth shapes with it: every shape changes at the same share of the clip', () => {
  const motion = readMotion({ duration: 3, visemes }, drawing);
  const slower = retimeMotion(drawing, motion, undefined, 4.5); // narration turned out 1.5x longer
  const f = (m: ReturnType<typeof readMotion>, t: number) => drawFrame(drawing, m, t, 64, 64);
  for (const [t, group] of [[0.2, 'mouthRest'], [0.7, 'mouthOpen'], [1.2, 'mouthRound'], [1.7, 'mouthRest'], [2.2, 'mouthRound']] as const) {
    assert.ok(shown(f(motion, t), group), `before: ${group} at ${t}s`);
    assert.ok(shown(f(slower, t * 1.5), group), `after: ${group} at ${t * 1.5}s`);
  }
  assert.equal(slower.duration, 4.5);
  assert.ok(slower.tracks.every((tr) => tr.keys.at(-1)!.time <= 4.5));
});
