// Secondary motion for hair and clothing (V3-CHAR-03): finds the loose parts of a character (hair, cape, scarf, skirt,
// tail...) inside the artwork and proposes a follow-through spring for each, driven by the nearest enclosing part that
// already turns. Fixed rules, no AI. The result is a physics spec, applied by the ordinary physics edit (a new draft
// revision); parts that cannot be driven are listed, not guessed.
import type { Drawing, DrawingElement, Motion } from './model.ts';

const LOOSE: { rx: RegExp; label: string; stiffness: number; damping: number; gain: number }[] = [
  { rx: /hair|ponytail|braid|fringe|bangs/i, label: 'hair', stiffness: 16, damping: 0.3, gain: 1.5 },
  { rx: /cape|cloak|scarf|shawl|mantle|banner|flag/i, label: 'cloth', stiffness: 10, damping: 0.28, gain: 1.6 },
  { rx: /skirt|dress|coat|robe|sleeve|apron/i, label: 'clothing', stiffness: 12, damping: 0.35, gain: 1.2 },
  { rx: /tail|antenna|feather|ribbon/i, label: 'tail', stiffness: 14, damping: 0.3, gain: 1.4 },
];

export interface SecondarySuggestion { physics: Record<string, unknown>[]; applied: string[]; skipped: string[] }

export function suggestSecondary(drawing: Drawing, motion: Motion | undefined, wind?: number): SecondarySuggestion {
  const out: SecondarySuggestion = { physics: [], applied: [], skipped: [] };
  const tracks = motion?.tracks ?? [];
  const idOf = (el: DrawingElement) => [...drawing.ids.entries()].find(([, e]) => e === el)?.[0];
  for (const [id, el] of drawing.ids) {
    if (el.tag !== 'g') continue;
    const kind = LOOSE.find((l) => l.rx.test(id));
    if (!kind) continue;
    if (tracks.some((t) => t.target === id && t.property === 'rotate')) { out.skipped.push(`${id}: it already has its own turning motion`); continue; }
    let driver: string | undefined;
    for (let p = el.parent; p && !driver; p = p.parent) {
      const pid = idOf(p);
      if (pid && tracks.some((t) => t.target === pid && t.property === 'rotate' && t.pivot)) driver = pid;
    }
    if (!driver) { out.skipped.push(`${id}: no part around it turns (with a pivot) to follow, so it has nothing to trail`); continue; }
    if (out.physics.length >= 12) { out.skipped.push(`${id}: at most 12 parts at a time`); continue; }
    out.physics.push({ kind: 'spring', target: id, follow: { target: driver }, stiffness: kind.stiffness, damping: kind.damping, gain: kind.gain, ...(wind && wind > 0 ? { wind: { strength: Math.min(1, wind), seed: out.physics.length + 1 } } : {}) });
    out.applied.push(`${id} (${kind.label}) follows ${driver}`);
  }
  return out;
}
