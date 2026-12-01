// One list of checks for a clip (ME-10), merged from the pose, shape, rig-coverage and visibility inspections. Every
// category appears: Passed only when it was actually examined and nothing was found, Not applicable (with the reason)
// when it cannot be examined. Fixes are named only when a deterministic correction exists for the finding; otherwise the
// reason is given. Nothing here changes motion.
import { shotAt, shotBox } from '../../../shared/src/motion-camera.ts';
import { segmentWindows } from '../../../shared/src/motion-segments.ts';
import { returnsToStart } from '../../../shared/src/motion-controls.ts';
import { viewBoxOf } from './model.ts';
import type { Drawing, Motion, Rig } from './model.ts';
import { inspectMotion as inspectPose, poseAt } from './pose.ts';
import type { MotionFinding } from './pose.ts';
import { inspectShapes } from './shape-inspect.ts';
import type { CoverageReport } from './rig-coverage.ts';
import type { SubjectSeries, Visibility } from './measure.ts';

export const CATEGORIES = {
  data: 'Motion data', easing: 'Easing', 'rig-plan': 'Rig coverage against the plan', 'joint-relations': 'Joint relations', 'joint-limits': 'Joint limits',
  visibility: 'Motion visibility', framing: 'Framing', clipping: 'Clipping', shake: 'Shaking', abrupt: 'Abrupt motion', mechanical: 'Mechanical motion', weight: 'Anticipation and follow-through',
  'foot-sliding': 'Foot sliding', ground: 'Ground contact', balance: 'Balance', overlap: 'Layer overlap', 'layer-order': 'Layer order', loop: 'Loop',
} as const;
export type Category = keyof typeof CATEGORIES;
export type Status = 'passed' | 'info' | 'warning' | 'error' | 'na';
export type Fix = 'smooth' | 'arc' | 'loop' | 'visibility-up' | 'visibility-down' | 'clamp' | 'anticipation' | 'follow-through' | 'camera-fit' | 'camera-keep' | 'camera-center' | 'camera-reduce-zoom';
export interface Check { id: string; category: Category; status: Status; message: string; target?: string; property?: string; time?: number; fixes?: Fix[]; unavailable?: string }

const NO_SOLVER: Partial<Record<Category, string>> = {
  'foot-sliding': 'Planted feet are solved from their original walk or joint definition; shifting keys by rule would not hold them. Edit that definition, or ask AI for a correction.',
  ground: 'Ground contact depends on the whole leg pose, which cannot be re-solved by rule. Move the keys yourself, or ask AI for a correction.',
  balance: 'Balance depends on the whole pose. Adjust the keys yourself, or ask AI for a correction.',
  overlap: 'Separating parts changes the performance or the artwork, so there is no safe rule. Change a path yourself, or ask AI for a correction.',
  'layer-order': 'Layer order is part of the approved artwork. Reorder it in the Artwork step.',
  'rig-plan': 'Joints are part of the artwork rig. Change the rig in the Artwork step or revise the Animation Direction.',
};
const FOOT = /foot|ankle|paw|hoof|toe/i;
const round = (x: number) => Number(x.toFixed(2));

export interface CheckInput {
  drawing: Drawing; motion: Motion; rig?: Rig; coverage: CoverageReport; easingWarnings: string[];
  series: SubjectSeries[]; visibility: Visibility[];
}

export function runChecks({ drawing, motion, rig, coverage, easingWarnings, series, visibility }: CheckInput): Check[] {
  const found: Check[] = [];
  const add = (c: Omit<Check, 'id'> & { id?: string }) => found.push({ ...c, id: c.id ?? `${c.category}:${found.length}`, ...(!c.fixes && c.status !== 'passed' && c.status !== 'na' && NO_SOLVER[c.category] ? { unavailable: NO_SOLVER[c.category] } : {}) });
  const joint = (name: string) => rig?.joints.find((j) => j.id === name || j.target === name);
  const trackOf = (target: string | undefined, property: string) => (motion.tracks.some((t) => t.target === target && t.property === property) ? property : undefined);
  const examined = new Set<Category>(['data', 'easing']);
  const skipped = new Map<Category, string>();
  const names = (ids: string[]) => ids.join(', ');

  for (const w of easingWarnings) add({ category: 'easing', status: 'warning', message: w });

  if (coverage.planned) {
    examined.add('rig-plan');
    for (const f of coverage.findings) {
      const category: Category = f.id.startsWith('parent:') || f.id.startsWith('pivot:') ? 'joint-relations' : /^(min|max):/.test(f.id) ? 'joint-limits' : 'rig-plan';
      add({ category, status: f.severity === 'error' ? 'error' : f.severity === 'warn' ? 'warning' : 'info', message: f.message, id: `plan:${f.id}`, ...(category !== 'rig-plan' ? { unavailable: NO_SOLVER['rig-plan'] } : {}) });
    }
  } else skipped.set('rig-plan', 'The Animation Direction plans no joints for this scene.');

  const feet = rig?.joints.filter((j) => FOOT.test(j.id) || FOOT.test(j.target)) ?? [];
  if (rig?.joints.length) {
    examined.add('joint-relations');
    if (rig.joints.some((j) => j.min !== undefined || j.max !== undefined)) examined.add('joint-limits');
    else skipped.set('joint-limits', 'No joint has a limit.');
    for (const c of ['abrupt', 'shake', 'weight', 'mechanical', 'overlap'] as const) examined.add(c);
    const pose = inspectPose(drawing, motion, rig);
    const map: Record<string, Category> = { offscreen: 'framing', slide: 'foot-sliding', balance: 'balance', jump: 'abrupt', snap: 'abrupt', jitter: 'shake', 'no-anticipation': 'weight', 'no-follow-through': 'weight', 'straight-path': 'mechanical', 'constant-speed': 'mechanical', collide: 'overlap', limit: 'joint-limits' };
    for (const f of pose.findings) {
      const [kind, name] = f.id.split(':');
      const category = map[kind];
      if (!category || category === 'framing') continue; // framing is judged from full shapes and the camera below
      const target = joint(name)?.target ?? (drawing.ids.has(name) ? name : undefined);
      const property = kind === 'snap' || kind === 'limit' || kind.startsWith('no-') ? 'rotate' : 'translate';
      const fixes: Fix[] | undefined = category === 'abrupt' || category === 'shake' ? ['smooth'] : kind === 'no-anticipation' ? ['anticipation'] : kind === 'no-follow-through' ? ['follow-through']
        : category === 'mechanical' ? ['arc'] : category === 'joint-limits' ? ['clamp'] : undefined;
      add({ id: `pose:${f.id}`, category, status: status(f), message: f.message, target, property: trackOf(target, property), time: f.at, ...(fixes && trackOf(target, property) ? { fixes } : {}) });
    }
    if (feet.length) {
      for (const c of ['foot-sliding', 'ground', 'balance'] as const) examined.add(c);
      ground(drawing, motion, rig, feet.map((f) => f.id), add);
    }
  } else for (const c of ['joint-relations', 'joint-limits'] as const) skipped.set(c, 'This scene has no rig.');
  if (!feet.length) for (const c of ['foot-sliding', 'ground', 'balance'] as const) skipped.set(c, rig ? 'No foot joints were found.' : 'This scene has no rig.');

  // constant-speed slides, abrupt jumps and shaking for every moving layer, rigged or not
  if (motion.tracks.length) for (const c of ['mechanical', 'loop'] as const) examined.add(c);
  for (const t of motion.tracks.filter((x) => x.property === 'translate' && !/^(walk|ik)-/.test(x.id ?? ''))) {
    if (found.some((f) => f.category === 'mechanical' && f.target === t.target)) continue;
    const straight = t.keys.slice(1).every((k) => !k.via && !k.curve && (!k.ease || k.ease === 'linear'));
    const first = t.keys[0].value as number[];
    const far = Math.max(...t.keys.map((k) => Math.hypot((k.value as number[])[0] - first[0], (k.value as number[])[1] - first[1])));
    if (straight && far > 0.08 * Math.hypot(...drawing.size)) add({ category: 'mechanical', status: 'info', target: t.target, property: 'translate', time: t.keys[0].time, message: `${t.target} moves in straight lines at constant speed, which can look mechanical.`, fixes: ['arc', 'smooth'] });
  }

  const canvas = viewBoxOf(drawing), canvasArea = canvas[2] * canvas[3];
  for (const v of visibility) {
    examined.add('visibility');
    if (v.rating === 'No visible motion') add({ category: 'visibility', status: 'warning', target: v.target, time: 0, message: `${v.target}: no visible motion${v.note ? ' (it is never in the picture)' : ''}.`, ...(!v.note && motion.tracks.some((t) => t.target === v.target) ? { fixes: ['visibility-up'] as Fix[] } : { unavailable: 'There are no keys on this layer to strengthen. Add keys or a Main Motion preset.' }) });
    else if (v.rating === 'Subtle') add({ category: 'visibility', status: 'info', target: v.target, time: 0, message: `${v.target}: subtle motion (travels ${v.travel_percent}% of the picture, turns ${v.rotation_degrees}°).`, ...(motion.tracks.some((t) => t.target === v.target) ? { fixes: ['visibility-up'] as Fix[] } : {}) });
    else if (v.rating === 'Excessive') add({ category: 'visibility', status: 'warning', target: v.target, message: `${v.target}: very fast motion (up to ${v.peak_travel_percent_per_second}% of the picture or ${v.peak_degrees_per_second}° per second).`, ...(motion.tracks.some((t) => t.target === v.target) ? { fixes: ['visibility-down', 'smooth'] as Fix[] } : { unavailable: 'The speed comes from a segment or the camera. Lengthen it or lower its intensity.' }) });
  }

  for (const s of series) {
    // scenery that only the camera moves past is framed by choice; framing is judged for layers that move by themselves
    if (!motion.segments?.[s.target] && !motion.tracks.some((t) => t.target === s.target)) continue;
    const boxes = s.samples.filter((x) => x.box);
    if (!boxes.length) continue;
    const first = boxes[0].box!;
    if ((first.x1 - first.x0) * (first.y1 - first.y0) > 0.6 * canvasArea) continue; // a backdrop is meant to overrun the picture
    for (const c of ['framing', 'clipping'] as const) examined.add(c);
    const subject = motion.segments?.[s.target], windows = subject ? segmentWindows(subject, motion.duration) : {};
    // arriving or leaving is intended: an Intro or Outro, or a stretch that begins or ends fully outside the picture
    const away = (x: typeof s.samples[number]) => !x.box || x.onscreen <= 0.02;
    let from = 0, to = s.samples.length - 1;
    while (from < s.samples.length && away(s.samples[from])) from++;
    while (to >= 0 && away(s.samples[to])) to--;
    const entering = from > 0, leaving = to < s.samples.length - 1;
    while (entering && from < s.samples.length && s.samples[from].onscreen < 0.98) from++;
    while (leaving && to >= 0 && s.samples[to].onscreen < 0.98) to--;
    const body = s.samples.slice(from, to + 1).filter((x) => x.box && !(windows.intro && x.time <= windows.intro.end) && !(windows.outro && x.time >= windows.outro.start));
    if (s.samples.every(away)) { add({ category: 'framing', status: 'warning', target: s.target, time: 0, message: `${s.target} is never in the picture.`, fixes: ['camera-fit'] }); continue; }
    const cut = body.find((x) => x.onscreen < 0.9);
    if (cut) add({ category: 'clipping', status: 'warning', target: s.target, property: trackOf(s.target, 'translate'), time: cut.time, message: `${s.target} is cut off at ${cut.time.toFixed(1)}s (${Math.round(cut.onscreen * 100)}% shows).`, fixes: ['camera-fit', 'camera-keep', 'camera-center', ...(motion.view ? ['camera-reduce-zoom' as Fix] : [])] });
    else {
      const close = body.find((x) => {
        const w = shotBox(shotAt(motion.view, x.time, canvas), canvas), mx = (w.x1 - w.x0) * 0.05, my = (w.y1 - w.y0) * 0.05;
        return x.box!.x0 < w.x0 + mx || x.box!.x1 > w.x1 - mx || x.box!.y0 < w.y0 + my || x.box!.y1 > w.y1 - my;
      });
      if (close) add({ category: 'framing', status: 'info', target: s.target, time: close.time, message: `${s.target} enters the outer 5% of the picture at ${close.time.toFixed(1)}s.`, fixes: ['camera-fit', 'camera-keep'] });
      if (entering || leaving) add({ category: 'framing', status: 'info', target: s.target, time: entering ? 0 : motion.duration, message: `${s.target} ${entering && leaving ? 'enters and leaves' : entering ? 'enters' : 'leaves'} the picture; this is treated as intended.` });
    }
  }

  const shapes = inspectShapes(drawing, motion);
  if (new Set(motion.tracks.map((t) => t.target)).size > 1) for (const c of ['overlap', 'layer-order'] as const) examined.add(c);
  else if (!examined.has('overlap')) for (const c of ['overlap', 'layer-order'] as const) skipped.set(c, 'Fewer than two layers move.');
  if (!examined.has('layer-order')) skipped.set('layer-order', 'Fewer than two layers move.');
  for (const f of shapes) {
    const [kind, a] = f.id.split(':');
    if (kind === 'overlap' || kind === 'layer-order') add({ id: `shape:${f.id}`, category: kind, status: status(f), message: f.message, target: a, time: f.at });
  }

  for (const t of motion.tracks) {
    if (t.property === 'visibility' || returnsToStart(t as never) || typeof t.keys[0].value === 'string') continue;
    const subject = motion.segments?.[t.target];
    if (subject?.intro || subject?.outro) continue;
    add({ category: 'loop', status: 'info', target: t.target, property: t.property, time: motion.duration, message: `${t.target} ${t.property} does not end where it began, so a repeat would jump.`, fixes: ['loop'] });
  }
  if (Object.values(motion.segments ?? {}).some((s) => s.intro || s.outro) && !found.some((f) => f.category === 'loop')) { examined.delete('loop'); skipped.set('loop', 'The clip uses an Intro or Outro, so it is not meant to loop.'); }

  for (const category of Object.keys(CATEGORIES) as Category[]) {
    if (found.some((f) => f.category === category)) continue;
    if (examined.has(category)) add({ category, status: 'passed', message: category === 'data' ? 'The motion is valid for this artwork and rig.' : category === 'easing' ? 'Every easing name and curve is supported.' : `Nothing found in the sampled frames${category === 'visibility' ? ` (${names(visibility.map((v) => `${v.target}: ${v.rating}`))})` : ''}.` });
    else add({ category, status: 'na', message: skipped.get(category) ?? 'Nothing in this clip can be examined for this.' });
  }
  const rank: Record<Status, number> = { error: 0, warning: 1, info: 2, passed: 3, na: 4 };
  return found.sort((a, b) => rank[a.status] - rank[b.status]);
}

const status = (f: MotionFinding): Status => (f.severity === 'error' ? 'error' : f.severity === 'warn' ? 'warning' : 'info');

/** Feet against the floor they stand on in the first frame. */
function ground(drawing: Drawing, motion: Motion, rig: Rig, feet: string[], add: (c: Omit<Check, 'id'> & { id?: string }) => void) {
  const count = Math.max(2, Math.ceil(motion.duration * 12));
  const series = Array.from({ length: count + 1 }, (_, i) => { const t = (motion.duration * i) / count; return { t, pose: poseAt(drawing, motion, rig, t).filter((p) => feet.includes(p.id)) }; });
  const floor = Math.max(...series[0].pose.map((p) => p.y)), tolerance = drawing.size[1] * 0.01;
  const sunk = series.flatMap((s) => s.pose.filter((p) => p.y > floor + tolerance).map((p) => ({ t: s.t, p })))[0];
  if (sunk) add({ category: 'ground', status: 'warning', target: rig.joints.find((j) => j.id === sunk.p.id)?.target, time: round(sunk.t), message: `${sunk.p.id} goes below where it first stood at ${sunk.t.toFixed(1)}s.` });
  const air = series.find((s) => s.pose.every((p) => p.y < floor - tolerance));
  if (air) add({ category: 'ground', status: 'info', time: round(air.t), message: `Every foot is off the floor at ${air.t.toFixed(1)}s. That is right for a jump, not for a walk.` });
}
