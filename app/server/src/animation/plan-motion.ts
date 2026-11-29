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

export function suggestFromPlan(drawing: Drawing, plan: SceneDirection | undefined): PlanMotionSuggestion {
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
