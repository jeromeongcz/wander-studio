import { useState } from 'react';
import { Btn, Field } from '../ui';

type Joint = { id: string; target: string; pivot: [number, number] };
type FieldDef = { key: string; label: string; kind: 'target' | 'pivot' | 'num' | 'target2' | 'choice' | 'list'; min?: number; max?: number; step?: number; fallback?: number; optional?: boolean; options?: [string, string][] };
interface Kind { id: string; group: 'Character' | 'Environment' | 'Physics' | 'Contact' | 'Camera'; label: string; hint: string; fields: FieldDef[] }

const T = (label = 'Part (SVG group)'): FieldDef => ({ key: 'target', label, kind: 'target' });
const P: FieldDef = { key: 'pivot', label: 'Pivot (where it turns)', kind: 'pivot' };
const N = (key: string, label: string, min: number, max: number, fallback: number, step = 0.1): FieldDef => ({ key, label, kind: 'num', min, max, step, fallback, optional: true });

const KINDS: Kind[] = [
  { id: 'breathing', group: 'Character', label: 'Breathing', hint: 'The chest rises and settles.', fields: [T('Chest or torso group'), P, N('amount', 'Size', 0.002, 0.06, 0.015, 0.005), N('period', 'Seconds per breath', 1.5, 10, 3.6)] },
  { id: 'blink', group: 'Character', label: 'Blinking', hint: 'The eyes close briefly at repeatable moments.', fields: [T('Eyes group'), P, N('interval', 'Seconds between blinks', 1, 10, 3.5), N('seed', 'Variation seed', 0, 9999, 1, 1)] },
  { id: 'idle', group: 'Character', label: 'Idle standing', hint: 'A slow weight shift and a faint lean while standing still; loops cleanly.', fields: [T('Body group'), P, N('degrees', 'Lean (degrees)', 0.1, 6, 1.2), N('shift', 'Weight shift (px)', 0, 30, 2, 0.5), N('period', 'Seconds per sway', 1.5, 20, 4.5), N('seed', 'Variation seed', 0, 9999, 1, 1)] },
  { id: 'sway', group: 'Environment', label: 'Tree or grass sway', hint: 'Turns about its base, leaning with the wind.', fields: [T('Tree, grass or banner group'), P, N('degrees', 'Sway (degrees)', 0.2, 30, 4), N('period', 'Seconds per sway', 0.5, 60, 3.2), N('wind', 'Wind weight', 0, 1, 1)] },
  { id: 'water', group: 'Environment', label: 'Flowing water', hint: 'Drifts one way and back, with an optional swell.', fields: [T('Water group'), N('flow', 'Flow (px)', 0, 80, 6, 1), N('ripple', 'Swell', 0, 0.1, 0.02, 0.01)] },
  { id: 'clouds', group: 'Environment', label: 'Clouds', hint: 'A slow drift across the sky and back.', fields: [T('Cloud group'), N('travel', 'Travel (px)', 1, 400, 40, 1)] },
  { id: 'fog', group: 'Environment', label: 'Fog', hint: 'Drifts and thickens.', fields: [T('Fog group'), N('travel', 'Drift (px)', 0, 300, 25, 1)] },
  { id: 'fire', group: 'Environment', label: 'Fire flicker', hint: 'Irregular but repeatable flame height.', fields: [T('Flame group'), P, N('flicker', 'Flicker', 0.02, 0.4, 0.12, 0.02), N('seed', 'Variation seed', 0, 9999, 1, 1)] },
  { id: 'glow', group: 'Environment', label: 'Lamp or window glow', hint: 'The light flickers irregularly and always returns to full.', fields: [T('Glow group'), N('flicker', 'Flicker', 0.02, 0.8, 0.25, 0.05), N('seed', 'Variation seed', 0, 9999, 1, 1)] },
  { id: 'daylight', group: 'Environment', label: 'Daylight shade', hint: 'A shade overlay darkens and lightens once per clip, ending as it began.', fields: [T('Shade overlay group')] },
  { id: 'fall', group: 'Environment', label: 'Rain or snow', hint: 'A repeating pattern slides down one tile at a time. Draw the layer as a seamless tile.', fields: [T('Pattern group'), { key: 'tile', label: 'Tile height (px)', kind: 'num', min: 2, max: 4000, step: 1, fallback: 120 }] },
  { id: 'rise', group: 'Environment', label: 'Smoke or steam', hint: 'A repeating pattern rises and fades.', fields: [T('Pattern group'), { key: 'tile', label: 'Tile height (px)', kind: 'num', min: 2, max: 4000, step: 1, fallback: 90 }, N('opacity', 'Starting opacity', 0.1, 1, 0.7)] },
  { id: 'dust', group: 'Contact', label: 'Dust at footfalls', hint: 'A puff at every step, placed where the foot lands. Needs a rig with foot joints.', fields: [T('Dust group (top level)'), N('size', 'Size', 1, 4, 1.5), N('seconds', 'Seconds', 0.15, 3, 0.5)] },
  { id: 'splash', group: 'Contact', label: 'Splash at footfalls', hint: 'A puff that rises and fades at every step (puddles, water).', fields: [T('Splash group (top level)'), N('rise', 'Rise (px)', 0, 300, 30, 1), N('seconds', 'Seconds', 0.15, 3, 0.5)] },
  { id: 'shadow', group: 'Contact', label: 'Contact shadow', hint: 'A shadow under the body that shrinks and fades when it leaves the ground.', fields: [T('Shadow group (top level)'), N('fall', 'Falloff', 0, 1, 0.5, 0.1), N('opacity', 'Opacity', 0.05, 1, 0.5, 0.05)] },
  { id: 'reflection', group: 'Contact', label: 'Reflection in water', hint: 'A mirrored copy of another part’s moving and turning about the waterline. Draw the reflection as its own group.', fields: [T('Reflection group (top level)'), { key: 'source', label: 'Reflected part (already moving)', kind: 'target2' }, { key: 'waterline', label: 'Waterline y', kind: 'num', min: -10000, max: 10000, step: 1 }, N('ripple', 'Ripple (0 = none)', 0, 0.12, 0, 0.01)] },
  { id: 'cast_shadow', group: 'Contact', label: 'Cast shadow', hint: 'A shadow group that moves with another part, offset along the light.', fields: [T('Shadow group (top level)'), { key: 'source', label: 'Casting part (already moving)', kind: 'target2' }, N('ox', 'Offset x', -500, 500, 12, 1), N('oy', 'Offset y', -500, 500, 6, 1)] },
  { id: 'vegetation', group: 'Contact', label: 'Vegetation bends as someone passes', hint: 'Turns away from the body while it is near and springs back.', fields: [T('Grass or bush group'), P, { key: 'x', label: 'Where it grows (x)', kind: 'num', min: -10000, max: 10000, step: 1 }, N('radius', 'Reach (px)', 5, 1000, 60, 1), N('degrees', 'Bend (degrees)', 1, 45, 14, 1)] },
  { id: 'parallax', group: 'Camera', label: 'Depth parallax / camera shot', hint: 'Layers travel by their depth, so a flat drawing reads as deep. Pick top-level groups for the far, middle and near layers; leave unused ones empty.', fields: [
    { key: 'bg', label: 'Far layer (background)', kind: 'target2', optional: true }, { key: 'mid', label: 'Middle layer', kind: 'target2', optional: true }, { key: 'fg', label: 'Near layer (foreground)', kind: 'target2', optional: true },
    { key: 'shot', label: 'Shot', kind: 'choice', optional: true, options: [['', 'Custom (set travel below)'], ['establishing', 'Establishing — slow wide drift'], ['push_in', 'Push in'], ['pull_back', 'Pull back'], ['handheld', 'Handheld']] },
    N('travel', 'Travel (share of the picture)', 0, 0.5, 0.1, 0.01),
    { key: 'direction', label: 'Direction', kind: 'choice', optional: true, options: [['left_to_right', 'Left to right'], ['right_to_left', 'Right to left'], ['up', 'Up'], ['down', 'Down']] }] },
  { id: 'spring', group: 'Physics', label: 'Follow-through spring', hint: 'A part trails its driver, overshoots and settles (hair, a cape). The driver must already turn.', fields: [T('Trailing part'), { key: 'follow', label: 'Driver (already turning)', kind: 'target2' }, N('stiffness', 'Stiffness', 2, 40, 14, 1), N('damping', 'Damping', 0.05, 1.5, 0.35, 0.05), N('gain', 'Gain', 0, 3, 1), N('windStrength', 'Wind (0 = none)', 0, 1, 0, 0.1)] },
  { id: 'drop', group: 'Physics', label: 'Drop and bounce', hint: 'Falls under gravity, lands, bounces lower each time and rests.', fields: [T('Falling part'), { key: 'from', label: 'Height (px)', kind: 'num', min: 1, max: 4000, step: 1, fallback: 300 }, N('start', 'Starts at (s)', 0, 60, 0), N('restitution', 'Bounciness', 0, 0.9, 0.45, 0.05)] },
  { id: 'attach', group: 'Physics', label: 'Attach to a moving part', hint: 'A held prop repeats its driver’s turning and moving exactly.', fields: [T('Held part'), { key: 'to', label: 'Driver (already moving)', kind: 'target2' }] },
  { id: 'particles', group: 'Environment', label: 'Particles (fireflies, sparks, dust)', hint: 'Each listed group wanders on its own small loop and twinkles. Draw one group per particle.', fields: [{ key: 'list', label: 'Particle groups (comma separated)', kind: 'list' }, N('reach', 'Reach (px)', 1, 400, 24, 1), N('seed', 'Variation seed', 0, 9999, 1, 1)] },
  { id: 'throw', group: 'Physics', label: 'Throw (projectile)', hint: 'Leaves its drawn place at the given speeds, falls, lands on the chosen surface (or the floor), bounces and rests.', fields: [T('Thrown part'), { key: 'vx', label: 'Speed across (px/s)', kind: 'num', min: -3000, max: 3000, step: 10, fallback: 150 }, { key: 'vy', label: 'Speed up (px/s)', kind: 'num', min: -3000, max: 3000, step: 10, fallback: 200 }, { key: 'onTop', label: 'Lands on (group)', kind: 'target2', optional: true }] },
  { id: 'separate', group: 'Contact', label: 'Keep two characters apart', hint: 'Nudges the second character away from the first only while their drawn shapes would overlap. The second must not be moved by a solved walk.', fields: [{ key: 'a', label: 'First character', kind: 'target2' }, { key: 'b', label: 'Second character (nudged)', kind: 'target2' }, N('margin', 'Keep this far apart (px)', 0, 200, 6, 1)] },
];

/**
 * Builds the specs for deterministic character, environment and physics motion from plain fields and hands them to the
 * motion editor. Nothing here calls an AI; the result is a new draft revision of the same artwork that you review and approve.
 */
export function ProceduralMotion({ layerIds, joints, busy, onApply, onSavePreset }: { layerIds: string[]; joints: Joint[]; busy: boolean; onApply: (edit: Record<string, unknown>) => void; onSavePreset?: (edit: Record<string, unknown>) => void }) {
  const [kind, setKind] = useState(KINDS[0].id);
  const [values, setValues] = useState<Record<string, string>>({});
  const k = KINDS.find((x) => x.id === kind)!;
  const set = (key: string, v: string) => setValues((cur) => ({ ...cur, [key]: v }));
  const target = values.target ?? '';
  const joint = joints.find((j) => j.target === target);
  const pivot = (): [number, number] | undefined => {
    if (joint) return joint.pivot;
    const x = Number(values.px), y = Number(values.py);
    return values.px !== undefined && values.py !== undefined && Number.isFinite(x) && Number.isFinite(y) ? [x, y] : undefined;
  };
  const needsTarget = k.fields.some((f) => f.key === 'target');
  const layerCount = ['bg', 'mid', 'fg'].filter((x) => values[x]).length;
  const ready = (needsTarget ? !!target : k.id === 'parallax' ? layerCount > 0 : true) && k.fields.every((f) => (f.kind === 'list' ? !!(values[f.key] ?? '').trim() : f.kind === 'pivot' ? !!pivot() : f.kind === 'target2' ? (f.optional || !!values[f.key]) : f.kind === 'choice' ? true : f.optional ? true : f.kind === 'num' ? values[f.key] !== undefined && values[f.key] !== '' || f.fallback !== undefined : !!values[f.key]));

  const build = (): Record<string, unknown> => {
    const num = (f: FieldDef) => (values[f.key] !== undefined && values[f.key] !== '' ? Number(values[f.key]) : f.optional ? undefined : f.fallback);
    if (k.id === 'parallax') {
      const layers = ([['bg', 'background'], ['mid', 'middle'], ['fg', 'foreground']] as const).filter(([key]) => values[key]).map(([key, depth]) => ({ target: values[key], depth }));
      const spec: Record<string, unknown> = { layers };
      if (values.shot) spec.shot = values.shot;
      if (values.travel !== undefined && values.travel !== '') spec.travel = Number(values.travel);
      if (values.direction) spec.direction = values.direction;
      return { operation: 'procedural', camera: { parallax: spec } };
    }
    if (k.id === 'particles') return { operation: 'procedural', environment: { effects: [{ kind: 'particles', targets: (values.list ?? '').split(/[\s,]+/).filter(Boolean), ...(values.reach ? { reach: Number(values.reach) } : {}), ...(values.seed ? { seed: Number(values.seed) } : {}) }] } };
    if (k.id === 'separate') return { operation: 'characters', characters: [{ kind: 'separate', a: values.a, b: values.b, ...(values.margin ? { margin: Number(values.margin) } : {}) }] };
    const base: Record<string, unknown> = { target };
    for (const f of k.fields) {
      if (f.kind === 'num') { const v = num(f); if (v !== undefined) base[f.key] = v; }
      if (f.kind === 'pivot') base.pivot = pivot();
    }
    if (k.group === 'Character') return { operation: 'procedural', character: { [k.id]: base } };
    if (k.id === 'reflection') return { operation: 'interactions', interactions: { reflection: { target, source: values.source, waterline: base.waterline, ...(typeof base.ripple === 'number' && base.ripple > 0 ? { ripple: { amount: base.ripple } } : {}) } } };
    if (k.id === 'cast_shadow') return { operation: 'interactions', interactions: { cast_shadow: { target, source: values.source, offset: [base.ox ?? 12, base.oy ?? 6] } } };
    if (k.group === 'Contact') return { operation: 'interactions', interactions: k.id === 'vegetation' ? { vegetation: [base] } : { [k.id]: base } };
    if (k.group === 'Environment') return { operation: 'procedural', environment: { effects: [{ kind: k.id, ...base }] } };
    if (k.id === 'spring') { const { target: t, windStrength, ...rest } = base as Record<string, unknown>; return { operation: 'physics', physics: [{ kind: 'spring', target: t, follow: { target: values.follow }, ...rest, ...(typeof windStrength === 'number' && windStrength > 0 ? { wind: { strength: windStrength } } : {}) }] }; }
    if (k.id === 'attach') return { operation: 'physics', physics: [{ kind: 'attach', target, to: values.to }] };
    if (k.id === 'throw') { const { onTop: _o, ...rest } = base as Record<string, unknown>; return { operation: 'physics', physics: [{ kind: 'throw', ...rest, ...(values.onTop ? { onTop: values.onTop } : {}) }] }; }
    return { operation: 'physics', physics: [{ kind: 'drop', ...base }] };
  };

  return (
    <details className="stack" aria-label="Procedural motion">
      <summary>Add procedural motion (breathing, wind, water, physics…)</summary>
      <p className="muted small" style={{ margin: 0 }}>Fixed rules, no AI: the same choices always give the same motion, and every effect loops cleanly or settles. It is added to this clip as a draft you review; the artwork is not redrawn.</p>
      <div className="row gap wrap">
        <Field label="Effect">
          <select value={kind} onChange={(e) => { setKind(e.target.value); setValues({}); }}>
            {(['Character', 'Environment', 'Physics', 'Contact', 'Camera'] as const).map((g) => <optgroup key={g} label={g}>{KINDS.filter((x) => x.group === g).map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</optgroup>)}
          </select>
        </Field>
        {k.fields.map((f) => f.kind === 'choice' ? (
          <Field key={f.key} label={f.label}>
            <select value={values[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)}>{(f.options ?? []).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </Field>
        ) : f.kind === 'target' || f.kind === 'target2' ? (
          <Field key={f.key} label={f.label}>
            <select value={values[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)}>
              <option value="">{f.optional ? 'None' : 'Choose a group…'}</option>
              {layerIds.map((id) => <option key={id} value={id}>{id}</option>)}
            </select>
          </Field>
        ) : f.kind === 'list' ? (
          <Field key={f.key} label={f.label}><input aria-label={f.label} value={values[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)} placeholder="spark1, spark2, spark3" /></Field>
        ) : f.kind === 'pivot' ? (
          joint ? <span key="pivot" className="muted small">Pivot from rig joint {joint.id}: {joint.pivot.join(', ')}</span> : (
            <span key="pivot" className="row gap">
              <Field label="Pivot x"><input type="number" value={values.px ?? ''} onChange={(e) => set('px', e.target.value)} /></Field>
              <Field label="Pivot y"><input type="number" value={values.py ?? ''} onChange={(e) => set('py', e.target.value)} /></Field>
            </span>
          )
        ) : (
          <Field key={f.key} label={f.label}><input type="number" min={f.min} max={f.max} step={f.step} placeholder={String(f.fallback)} value={values[f.key] ?? ''} onChange={(e) => set(f.key, e.target.value)} /></Field>
        ))}
      </div>
      <p className="muted small" style={{ margin: 0 }}>{k.hint}</p>
      <div className="row gap wrap"><Btn small kind="primary" disabled={busy || !ready} onClick={() => onApply(build())}>Add {k.label.toLowerCase()}</Btn>{onSavePreset && <Btn small disabled={busy || !ready} onClick={() => onSavePreset(build())} title="Keep these settings in the preset library to reuse on other scenes">Save as preset…</Btn>}</div>
    </details>
  );
}
