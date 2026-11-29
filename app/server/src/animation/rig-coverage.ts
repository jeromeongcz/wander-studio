// Does the rig that was built match the joints the Animation Direction planned for the scene? (V3-CHAR-01) Deterministic and
// read-only: joints are matched by name (case-insensitive), and the report lists what is missing, what disagrees (parent,
// pivot position, angle limits) and what the plan never mentioned. A plan with no joints asks for nothing.
import type { Joint } from '../studios/animation-direction.ts';
import type { Rig } from './model.ts';

export interface CoverageFinding { id: string; severity: 'error' | 'warn' | 'info'; message: string }
export interface CoverageReport { planned: number; matched: number; missing: string[]; extra: string[]; findings: CoverageFinding[]; passed: boolean }

const key = (s: string) => s.trim().toLowerCase();
const TOLERANCE = 0.15; // how far a pivot may sit from the planned place, as a share of the character's size

export function rigCoverage(planned: Joint[] | undefined, rig: Rig | undefined): CoverageReport {
  const plan = planned ?? [];
  const findings: CoverageFinding[] = [];
  if (!plan.length) return { planned: 0, matched: 0, missing: [], extra: [], findings: [{ id: 'no-plan', severity: 'info', message: 'The plan lists no joints for this scene, so there is nothing to compare the rig with.' }], passed: true };
  const joints = rig?.joints ?? [];
  if (!joints.length) return { planned: plan.length, matched: 0, missing: plan.map((j) => j.name), extra: [], findings: [{ id: 'no-rig', severity: 'error', message: `The plan names ${plan.length} joint${plan.length === 1 ? '' : 's'} but the scene has no rig yet.` }], passed: false };
  const byName = new Map(joints.map((j) => [key(j.id), j]));
  // the rig's own extent, so a planned pivot (0..1 across the character) can be compared with a pivot in pixels
  const xs = joints.map((j) => j.pivot[0]), ys = joints.map((j) => j.pivot[1]);
  const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0, h = Math.max(...ys) - y0;
  const missing: string[] = [];
  let matched = 0;
  for (const p of plan) {
    const r = byName.get(key(p.name));
    if (!r) { missing.push(p.name); findings.push({ id: `missing:${key(p.name)}`, severity: 'error', message: `The plan has a joint "${p.name}" but the rig does not.` }); continue; }
    matched++;
    const parent = p.parent ? key(p.parent) : undefined;
    if (parent !== (r.parent ? key(r.parent) : undefined)) findings.push({ id: `parent:${key(p.name)}`, severity: 'warn', message: `"${p.name}" hangs from ${p.parent ? `"${p.parent}"` : 'nothing'} in the plan but from ${r.parent ? `"${r.parent}"` : 'nothing'} in the rig.` });
    if (w > 0 && h > 0 && joints.length > 1) {
      const dx = Math.abs((r.pivot[0] - x0) / w - p.pivot_x), dy = Math.abs((r.pivot[1] - y0) / h - p.pivot_y);
      if (Math.max(dx, dy) > TOLERANCE) findings.push({ id: `pivot:${key(p.name)}`, severity: 'warn', message: `"${p.name}" pivots about ${Math.round(Math.max(dx, dy) * 100)}% of the character's size away from where the plan put it.` });
    }
    // the rig must allow at least the turning the plan asks for, and should not allow far more than it said
    if (p.min_deg !== undefined && (r.min === undefined || r.min > p.min_deg)) findings.push({ id: `min:${key(p.name)}`, severity: 'error', message: `The plan turns "${p.name}" down to ${p.min_deg}° but the rig stops at ${r.min ?? 'no limit'}${r.min === undefined ? '' : '°'}.` });
    if (p.max_deg !== undefined && (r.max === undefined || r.max < p.max_deg)) findings.push({ id: `max:${key(p.name)}`, severity: 'error', message: `The plan turns "${p.name}" up to ${p.max_deg}° but the rig stops at ${r.max ?? 'no limit'}${r.max === undefined ? '' : '°'}.` });
  }
  const planned_ = new Set(plan.map((p) => key(p.name)));
  const extra = joints.filter((j) => !planned_.has(key(j.id))).map((j) => j.id);
  if (extra.length) findings.push({ id: 'extra', severity: 'info', message: `The rig has ${extra.length} joint${extra.length === 1 ? '' : 's'} the plan does not mention: ${extra.slice(0, 6).join(', ')}${extra.length > 6 ? '…' : ''}.` });
  const rank = { error: 0, warn: 1, info: 2 } as const;
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { planned: plan.length, matched, missing, extra, findings, passed: !findings.some((f) => f.severity === 'error') };
}
