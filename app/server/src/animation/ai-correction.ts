// AI-assisted motion correction (V3-MOT-COR-04). For instructions the fixed edits cannot express ("make the walk heavier",
// "the wave should come after he turns"), the selected provider is asked for a short list of the SAME local edits the editor
// already has (amplify, smooth, clamp, retime, preset, keyframe, procedural, physics, interactions). Nothing it says is
// trusted: only those operation names and fields are kept, at most four operations, and each one runs through the editor's
// own validation on the real artwork and rig. If any step fails, nothing is saved. A success is one new draft revision.
// Only group names, joint names and motion numbers are sent, never prompts, paths or project names.
import { MOTION_EASING_ENUM } from './easing.ts';
import type { Drawing, Motion, Rig } from './model.ts';
import type { SceneDirection } from '../studios/animation-direction.ts';

export const MAX_OPERATIONS = 4;
const OPERATIONS = ['amplify', 'smooth', 'clamp', 'retime', 'preset', 'keyframe', 'procedural', 'physics', 'interactions', 'characters'] as const;
const FIELDS = ['operation', 'targets', 'multiplier', 'preset', 'duration', 'trackId', 'keyIndex', 'time', 'value', 'ease', 'physics', 'interactions', 'characters', 'character', 'environment', 'camera'];
const cut = (s: unknown, n: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');

export function buildCorrectionPrompt(o: { instruction: string; drawing: Drawing; motion: Motion | undefined; rig: Rig | undefined; plan?: SceneDirection; duration: number }): string {
  const groups = [...o.drawing.ids.entries()].filter(([, el]) => el.tag === 'g').map(([id]) => id).slice(0, 80);
  const tracks = (o.motion?.tracks ?? []).slice(0, 80).map((t) => {
    const nums = t.keys.map((k) => (typeof k.value === 'number' ? k.value : Array.isArray(k.value) ? Math.max(...k.value.map(Math.abs)) : NaN)).filter(Number.isFinite);
    return `${t.id ?? '?'}: ${t.target} ${t.property}, ${t.keys.length} keys, ${t.keys[0]?.time ?? 0}s to ${t.keys.at(-1)?.time ?? 0}s${nums.length ? `, values ${Math.min(...nums).toFixed(2)} to ${Math.max(...nums).toFixed(2)}` : ''}`;
  });
  return [
    'You correct the motion of one animated scene by choosing from a fixed set of local edits. Do not describe how to draw. Reply with edits only.',
    `Scene length: ${o.duration}s. Artwork groups: ${groups.join(', ') || 'none'}.`,
    o.rig?.joints.length ? `Rig joints (group names): ${o.rig.joints.map((j) => j.target).join(', ')}.` : 'This scene has no rig.',
    o.plan?.beats?.length ? `Planned beats: ${o.plan.beats.slice(0, 10).map((b) => `${b.start}-${b.end}s ${cut(b.actor, 30)} ${cut(b.action, 50)}`).join('; ')}.` : '',
    `Existing motion tracks (id: target property):\n${tracks.join('\n') || 'none'}`,
    '',
    `The person's instruction: "${cut(o.instruction, 500)}"`,
    '',
    `Allowed edits, at most ${MAX_OPERATIONS}, each an object with "operation" and its fields:`,
    '- {"operation":"amplify","targets":["group"],"multiplier":1.5}  (multiplier is one of 1.5, 2, 4, 5, 6)',
    '- {"operation":"smooth","targets":["group"]} and {"operation":"clamp","targets":["group"]}',
    '- {"operation":"retime","duration":6.5}  (new total seconds; stretches or shrinks every key time)',
    '- {"operation":"preset","preset":"float|sway|parallax|breathing|blink","targets":["group"]}',
    '- {"operation":"keyframe","trackId":"<id from the list>","keyIndex":0,"time":1.2,"value":12,"ease":"smooth"}  (change one key; give only what changes)',
    '- {"operation":"procedural","character":{...},"environment":{...},"camera":{...}} and {"operation":"physics","physics":[...]} for larger additions',
    `For any ease field, use exactly one of ${MOTION_EASING_ENUM}, or omit it to keep the existing easing.`,
    'Use only group names and track ids listed above. If the instruction cannot be done with these edits, reply {"operations":[],"reason":"why"}.',
    'Reply with ONLY one JSON object: {"operations":[...],"reason":"one short sentence"}',
  ].filter(Boolean).join('\n');
}

/** The operations an answer asks for, reduced to the allowed shape. Throws (changing nothing) when there is nothing usable. */
export function parseCorrectionAnswer(answer: string): { operations: Record<string, unknown>[]; reason: string } {
  const text = answer.replace(/```(?:json)?/gi, '');
  const from = text.indexOf('{'), to = text.lastIndexOf('}');
  if (from < 0 || to <= from) throw new Error('The AI did not answer with a list of edits. Nothing was changed.');
  let parsed: unknown;
  try { parsed = JSON.parse(text.slice(from, to + 1)); } catch { throw new Error('The AI’s answer could not be read. Nothing was changed.'); }
  const root = parsed as { operations?: unknown; reason?: unknown };
  if (!root || !Array.isArray(root.operations)) throw new Error('The AI’s answer had no list of edits. Nothing was changed.');
  const reason = cut(root.reason, 240);
  if (!root.operations.length) throw new Error(`The AI found no edit that does this${reason ? `: ${reason}` : ''}. Nothing was changed.`);
  if (root.operations.length > MAX_OPERATIONS) throw new Error(`The AI asked for ${root.operations.length} edits; at most ${MAX_OPERATIONS} are allowed in one correction. Nothing was changed.`);
  const operations = root.operations.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Edit ${i + 1} was not an object. Nothing was changed.`);
    const op = raw as Record<string, unknown>;
    if (!(OPERATIONS as readonly unknown[]).includes(op.operation)) throw new Error(`Edit ${i + 1} (“${cut(op.operation, 30)}”) is not one of the allowed edits. Nothing was changed.`);
    return Object.fromEntries(Object.entries(op).filter(([k]) => FIELDS.includes(k)));
  });
  return { operations, reason };
}
