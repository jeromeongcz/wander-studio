// Plan to motion (V3-ENV-01 / V3-CAM-01): turns what the Animation Direction planned (environment motion, wind, depth layers,
// camera) into ready-to-apply procedural specs for the scene's own artwork, by matching the plan's words to the artwork's
// named groups. Fixed rules only, no AI. A suggestion is only a proposal; applying it is an ordinary motion edit that creates
// a new draft revision. Anything that cannot be matched, or needs a pivot only the person can place, is listed, not guessed.
import type { Drawing } from './model.ts';
import { groupBounds } from './bounds.ts';
import type { SceneDirection } from '../studios/animation-direction.ts';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const stem = (s: string) => norm(s).replace(/(ies)$/, 'y').replace(/s$/, '');

export interface PlanMotionSuggestion {
  environment?: { wind?: { strength: number }; effects: Record<string, unknown>[] };
  camera?: { parallax: { layers: { target: string; depth: string | number }[]; travel: number; direction: string } };
  /** character interactions for the `characters` motion edit */
  characters?: Record<string, unknown>[];
  applied: string[];
  unmatched: string[];
  needs_pivot: { target: string; why: string }[];
}

/** The named group a plan word refers to: an exact name first, then a name that contains it (or it contains), never a guess among equals. */
export function matchGroup(drawing: Drawing, word: string, topLevel = false): string | null {
  const w = stem(word);
  if (!w) return null;
  const groups = [...drawing.ids.entries()].filter(([, el]) => el.tag === 'g' && (!topLevel || el.parent === drawing.root)).map(([id]) => ({ id, n: stem(id) }));
  const exact = groups.filter((g) => g.n === w);
  if (exact.length === 1) return exact[0].id;
  if (exact.length > 1) return null;
  const near = groups.filter((g) => g.n.length >= 3 && (g.n.includes(w) || w.includes(g.n)));
  return near.length === 1 ? near[0].id : null;
}

const KIND_WORDS: [RegExp, string][] = [
  [/fire|flame|campfire|bonfire/, 'fire'], [/cloud/, 'clouds'], [/fog|mist|haze/, 'fog'], [/river|water|stream|pond|lake|ripple|wave|sea|ocean/, 'water'],
  [/glow|flicker|lamp|lantern|candle|window|torch/, 'glow'], [/sway|rustle|wind|blow|swing|tree|grass|leaf|leaves|bush|reed/, 'sway'],
];

export function suggestFromPlan(drawing: Drawing, plan: SceneDirection | undefined, duration = 6): PlanMotionSuggestion {
  const out: PlanMotionSuggestion = { applied: [], unmatched: [], needs_pivot: [] };
  if (!plan || plan.mode !== 'animated') { out.unmatched.push('This scene is not planned as animated.'); return out; }
  const effects: Record<string, unknown>[] = [];
  const used = new Set<string>();
  for (const em of plan.environment_motion ?? []) {
    const text = `${em.element} ${em.motion}`.toLowerCase();
    const target = matchGroup(drawing, em.element);
    const kind = KIND_WORDS.find(([rx]) => rx.test(text))?.[1];
    const label = `${em.element}: ${em.motion}`;
    if (!target) { out.unmatched.push(`${label} (no single artwork group is named like "${em.element}")`); continue; }
    if (!kind) { out.unmatched.push(`${label} (no environment effect matches these words)`); continue; }
    if (used.has(`${kind}:${target}`)) continue;
    used.add(`${kind}:${target}`);
    if (kind === 'sway' || kind === 'fire') {
      // these turn or stretch about the base: the bottom centre of the group's own shapes, when it can be measured
      const box = groupBounds(drawing, target);
      if (!box) { out.needs_pivot.push({ target, why: `${label}: this turns about its base, but the shapes in "${target}" cannot be measured (rotations, arcs or text), so place the pivot at its base in Procedural motion` }); continue; }
      effects.push({ kind, target, pivot: [Math.round((box.x0 + box.x1) / 2), Math.round(box.y1)] });
      out.applied.push(`${label} → ${kind} on "${target}", pivot at its base`);
      continue;
    }
    effects.push(kind === 'water' ? { kind, target } : kind === 'glow' ? { kind, target } : { kind, target });
    out.applied.push(`${label} → ${kind} on "${target}"`);
  }
  if (effects.length) {
    const wind = plan.physics?.wind;
    out.environment = { ...(typeof wind === 'number' ? { wind: { strength: Math.min(1, Math.max(0, wind)) } } : {}), effects };
  }
  // interactions between two named things: approach, reach or pass, placed in the actor's own beat when the plan has one
  const chars: Record<string, unknown>[] = [];
  const armOf = (actor: string): { arm: string; pivot: [number, number] } | null => {
    const root = drawing.ids.get(actor);
    if (!root) return null;
    const found: string[] = [];
    const walk = (el: typeof root) => { for (const c of el.children) { if (typeof c === 'string') continue; const id = [...drawing.ids.entries()].find(([, e]) => e === c)?.[0]; if (c.tag === 'g' && id && /arm|hand/i.test(id)) found.push(id); walk(c); } };
    walk(root);
    if (found.length !== 1) return null;
    const ab = groupBounds(drawing, found[0]), body = groupBounds(drawing, actor);
    if (!ab || !body) return null;
    const cx = (body.x0 + body.x1) / 2;
    return { arm: found[0], pivot: [Math.round(Math.abs(ab.x0 - cx) < Math.abs(ab.x1 - cx) ? ab.x0 : ab.x1), Math.round((ab.y0 + ab.y1) / 2)] };
  };
  for (const it of plan.interactions ?? []) {
    const label = `${it.actor} ${it.action} ${it.target}`;
    const actor = matchGroup(drawing, it.actor), target = matchGroup(drawing, it.target ?? '');
    if (!actor || !target || actor === target) { out.unmatched.push(`${label} (the actor and the target must each match one artwork group)`); continue; }
    const beat = plan.beats?.find((b) => norm(b.actor) === norm(it.actor));
    const start = Math.min(duration - 0.2, Math.max(0, beat?.start ?? 0)), end = Math.min(duration, Math.max(start + 0.5, beat?.end ?? duration * 0.5));
    const text = it.action.toLowerCase();
    if (/pass|cross|swap/.test(text)) { chars.push({ kind: 'pass', a: actor, b: target, start, end }); out.applied.push(`${label} → pass`); }
    else if (/reach|hand|give|grab|pick|point|offer|touch/.test(text)) {
      const arm = armOf(actor);
      if (!arm) { out.unmatched.push(`${label} (needs exactly one arm or hand group inside "${actor}" that can be measured)`); continue; }
      chars.push({ kind: 'reach', actor, arm: arm.arm, target, start, end, pivot: arm.pivot }); out.applied.push(`${label} → ${arm.arm} reaches`);
    } else if (/approach|walk|go|move|meet|toward|towards|run/.test(text)) { chars.push({ kind: 'approach', actor, target, start, end }); out.applied.push(`${label} → approach`); }
    else out.unmatched.push(`${label} (no interaction matches these words: approach, reach or pass)`);
  }
  if (chars.length) out.characters = chars.slice(0, 8);
  const layers: { target: string; depth: string | number }[] = [];
  for (const l of plan.layers ?? []) {
    const target = matchGroup(drawing, l.name, true);
    if (!target) { out.unmatched.push(`depth layer "${l.name}" (no single top-level group is named like it)`); continue; }
    if (layers.some((x) => x.target === target)) continue;
    if (effects.some((e) => e.target === target && e.kind !== 'glow')) { out.unmatched.push(`depth layer "${l.name}" (it already moves as an environment effect, and one part cannot have two moving tracks of the same kind)`); continue; }
    layers.push({ target, depth: l.depth });
  }
  const move = plan.camera?.movement;
  if (layers.length && move && move !== 'static') {
    const travel = { subtle: 0.05, medium: 0.1, strong: 0.2 }[plan.camera?.intensity ?? 'medium'];
    out.camera = { parallax: { layers, travel, direction: /right_to_left|pan_left|left/.test(move) ? 'right_to_left' : 'left_to_right' } };
    out.applied.push(`${layers.length} depth layer(s) with the plan's ${move} camera → parallax`);
  } else if (layers.length) out.unmatched.push('Depth layers are planned but the camera is static, so no parallax was suggested.');
  return out;
}

const PARTS: [RegExp, RegExp][] = [
  [/arm|hand|wave|reach|raise|lift|hold|grab|point|offer|carry/, /arm|hand|shoulder|elbow|wrist|palm/i],
  [/head|nod|shake|look|turn|tilt|glance/, /head|neck|skull/i],
  [/walk|step|run|jog|stroll|stride|kick|leg|foot|hop|jump/, /leg|foot|thigh|shin|knee|ankle|hip|paw|hoof/i],
  [/eye|blink|wink|glance|look|stare/, /eye|pupil|lid/i],
  [/smile|frown|speak|talk|say|mouth|laugh|sing/, /mouth|lip|jaw|face/i],
  [/breath|chest|sigh|inhale/, /chest|torso|body|ribs/i],
  [/tail|wag/, /tail/i],
];
export interface ActionRigMap { actor: string; text: string; start?: number; end?: number; joints: string[]; note: string | null }

/**
 * Which rig joints each planned action probably involves, from the words of the plan (V3-CHAR-02). A report only: the plan says what
 * happens, not which way a joint turns for this artwork, so no motion is generated from it; the mapping tells the person which joint
 * to animate or which gesture to add, and lists actions no rig joint matches.
 */
export function mapActionsToRig(plan: SceneDirection | undefined, joints: { id: string; target: string }[]): ActionRigMap[] {
  if (!plan) return [];
  const items = [
    ...(plan.beats ?? []).map((b) => ({ actor: b.actor, text: b.action, start: b.start, end: b.end })),
    ...(plan.gestures ?? []).map((g) => ({ actor: g.actor, text: g.gesture, start: g.start, end: g.end })),
    ...(plan.expressions ?? []).map((x) => ({ actor: x.actor, text: `${x.expression} face`, start: x.at, end: undefined as number | undefined })),
  ];
  return items.map((it) => {
    const words = it.text.toLowerCase();
    const found = new Set<string>();
    for (const [wordRx, partRx] of PARTS) if (wordRx.test(words)) for (const j of joints) if (partRx.test(`${j.id} ${j.target}`)) found.add(j.id);
    // a joint named in the action itself always counts
    for (const j of joints) if (norm(words).includes(norm(j.id)) && norm(j.id).length > 2) found.add(j.id);
    return { actor: it.actor, text: it.text, ...(it.start !== undefined ? { start: it.start } : {}), ...(it.end !== undefined ? { end: it.end } : {}), joints: [...found].slice(0, 6), note: found.size ? null : 'No rig joint matches these words. Add a joint for it to the rig, or animate it with a part preset.' };
  });
}
