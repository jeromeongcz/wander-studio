// Hand edits to the rig (ME-11): joint pivot, limits and parent, adding and removing joints. The result passes the same
// rig validation as any package, so parents must contain their children and the saved motion must stay within limits.
// Solved walk/IK joints keep their pivots, and nothing is left without a parent.
import { bad, readMotion, readRig } from './model.ts';
import type { Drawing, Motion, Rig } from './model.ts';
import { motionProtection } from '../../../shared/src/motion-ops.ts';

type Joint = Rig['joints'][number];

export function editRig(drawing: Drawing, motion: Motion | undefined, rig: Rig | undefined, change: unknown): { rig: Rig | undefined; animation: Motion | undefined; summary: string } {
  if (!change || typeof change !== 'object' || Array.isArray(change)) return bad('Describe the rig change.');
  const c = change as Record<string, unknown>;
  const joints: Joint[] = (rig?.joints ?? []).map((j) => ({ ...j }));
  const within = (node: string, ancestor: string) => { for (let at = drawing.ids.get(node); at; at = at.parent) if (at === drawing.ids.get(ancestor)) return true; return false; };
  const protection = motionProtection(motion?.tracks ?? [], within);
  const find = () => joints.find((j) => j.id === c.joint) ?? bad('That joint does not exist.');
  let animation = motion;
  let summary: string;
  const settings = (joint: Joint) => {
    for (const key of ['min', 'max'] as const) if (c[key] !== undefined) { if (c[key] === null) delete joint[key]; else joint[key] = c[key] as number; }
    if (c.parent !== undefined) {
      if (c.parent === null) delete joint.parent;
      else {
        for (let at = c.parent as string | undefined, n = 0; at; at = joints.find((j) => j.id === at)?.parent, n++) if (at === joint.id || n > joints.length) return bad('A joint cannot hang from itself or its own children.');
        joint.parent = c.parent as string;
      }
    }
    return joint;
  };
  if (c.op === 'set') {
    const joint = find();
    if (c.pivot !== undefined) {
      if (protection.inChain(joint.target)) return bad('This joint is part of a solved walk or joint chain, so its pivot is protected.');
      const old = joint.pivot;
      joint.pivot = c.pivot as [number, number];
      // turns that used the joint's pivot follow it
      if (motion) animation = { ...motion, tracks: motion.tracks.map((t) => (t.target === joint.target && t.property === 'rotate' && t.pivot && t.pivot[0] === old[0] && t.pivot[1] === old[1] ? { ...t, pivot: joint.pivot } : t)) };
    }
    settings(joint);
    summary = `Changed joint ${joint.id}.`;
  } else if (c.op === 'add') {
    if (typeof c.target !== 'string' || joints.some((j) => j.target === c.target)) return bad('Choose a group that has no joint yet.');
    const joint: Joint = { id: c.id as string, target: c.target, pivot: c.pivot as [number, number] };
    joints.push(settings(joint));
    summary = `Added joint ${String(c.id)}.`;
  } else if (c.op === 'remove') {
    const joint = find();
    if (joints.some((j) => j.parent === joint.id)) return bad('Other joints hang from this one. Give them another parent first.');
    if (protection.inChain(joint.target)) return bad('This joint is part of a solved walk or joint chain and cannot be removed.');
    joints.splice(joints.indexOf(joint), 1);
    summary = `Removed joint ${joint.id}.`;
  } else return bad('Add, change or remove a joint.');
  const checkedMotion = animation ? readMotion(animation, drawing) : undefined;
  const next = joints.length ? readRig({ joints }, drawing, checkedMotion ?? { duration: 1, tracks: [] }) : undefined;
  return { rig: next, animation: checkedMotion, summary };
}
