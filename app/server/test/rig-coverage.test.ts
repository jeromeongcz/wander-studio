import assert from 'node:assert/strict';
import test from 'node:test';
import { rigCoverage } from '../src/animation/rig-coverage.ts';
import type { Joint } from '../src/studios/animation-direction.ts';
import type { Rig } from '../src/animation/model.ts';

// a small character, 100 px wide and 200 px tall in rig coordinates
const rig: Rig = { joints: [
  { id: 'Torso', target: 'torso', pivot: [50, 100] },
  { id: 'Head', target: 'head', pivot: [50, 20], parent: 'Torso' },
  { id: 'Shoulder', target: 'arm', pivot: [80, 60], parent: 'Torso', min: -90, max: 90 },
  { id: 'Foot', target: 'foot', pivot: [40, 200], parent: 'Torso' },
  { id: 'Tail', target: 'tail', pivot: [0, 150], parent: 'Torso' },
] };
const plan = (over: Partial<Joint>[] = []): Joint[] => {
  const base: Joint[] = [
    // pivots are 0..1 across the rig's own extent (x from the tail to the shoulder, y from the head to the foot)
    { name: 'torso', pivot_x: 0.62, pivot_y: 0.44 },
    { name: 'head', parent: 'torso', pivot_x: 0.62, pivot_y: 0 },
    { name: 'shoulder', parent: 'torso', pivot_x: 1, pivot_y: 0.22, min_deg: -60, max_deg: 60 },
  ];
  return base.map((j, i) => ({ ...j, ...(over[i] ?? {}) }));
};

test('a rig that matches the plan passes; extra rig joints are only mentioned', () => {
  const r = rigCoverage(plan(), rig);
  assert.deepEqual({ planned: r.planned, matched: r.matched, missing: r.missing }, { planned: 3, matched: 3, missing: [] });
  assert.equal(r.passed, true);
  assert.deepEqual(r.extra.sort(), ['Foot', 'Tail']);
  assert.deepEqual(r.findings.map((f) => [f.severity, f.id]), [['info', 'extra']]);
});

test('missing joints, a missing rig, and an empty plan are each reported plainly', () => {
  const missing = rigCoverage([...plan(), { name: 'Elbow', parent: 'shoulder', pivot_x: 0.9, pivot_y: 0.4 }], rig);
  assert.deepEqual(missing.missing, ['Elbow']);
  assert.equal(missing.passed, false);
  assert.ok(missing.findings.some((f) => f.id === 'missing:elbow' && f.severity === 'error'));
  const none = rigCoverage(plan(), undefined);
  assert.equal(none.passed, false);
  assert.equal(none.findings[0].id, 'no-rig');
  const unplanned = rigCoverage(undefined, rig);
  assert.equal(unplanned.passed, true);
  assert.equal(unplanned.findings[0].id, 'no-plan');
  assert.equal(rigCoverage(plan(), { joints: [] }).findings[0].id, 'no-rig');
});

test('parents, pivots and angle limits are compared, with the right severity', () => {
  const parent = rigCoverage(plan([{}, { parent: 'shoulder' }]), rig);
  assert.ok(parent.findings.some((f) => f.id === 'parent:head' && f.severity === 'warn'));
  assert.equal(parent.passed, true, 'a different parent is a warning');
  const pivot = rigCoverage(plan([{}, { pivot_y: 0.9 }]), rig);
  assert.ok(pivot.findings.some((f) => f.id === 'pivot:head'), 'a pivot far from where it was planned');
  assert.ok(!rigCoverage(plan([{}, { pivot_y: 0.1 }]), rig).findings.some((f) => f.id.startsWith('pivot:')), 'a small difference is within tolerance');
  const limits = rigCoverage(plan([{}, {}, { min_deg: -120, max_deg: 120 }]), rig);
  assert.deepEqual(limits.findings.filter((f) => f.severity === 'error').map((f) => f.id).sort(), ['max:shoulder', 'min:shoulder']);
  assert.equal(limits.passed, false);
  assert.ok(rigCoverage(plan([{}, {}, { min_deg: -60, max_deg: 60 }]), rig).passed, 'a rig that allows more than the plan needs is fine');
  const unlimited = rigCoverage(plan([{ min_deg: -10 }]), rig);
  assert.ok(unlimited.findings.some((f) => f.id === 'min:torso' && f.message.includes('no limit')), 'a joint with no limit cannot honour a planned one');
});

test('names match regardless of case or spacing, and findings are sorted errors first', () => {
  const r = rigCoverage([{ name: '  TORSO ', pivot_x: 0.62, pivot_y: 0.44 }, { name: 'ghost', pivot_x: 0, pivot_y: 0 }], rig);
  assert.equal(r.matched, 1);
  assert.equal(r.findings[0].severity, 'error');
  assert.deepEqual(r.findings.map((f) => f.severity), [...r.findings.map((f) => f.severity)].sort((a, b) => ({ error: 0, warn: 1, info: 2 } as Record<string, number>)[a] - ({ error: 0, warn: 1, info: 2 } as Record<string, number>)[b]));
});
