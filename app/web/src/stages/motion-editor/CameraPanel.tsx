import { CAMERA_PRESETS, ZOOM_LIMITS, cameraPreset, centreSubject, fitSubject, followSubject, fullShot, keepInFrame, reduceZoom, shotAt } from '../../../../shared/src/motion-camera';
import type { CameraPreset, CameraView, Shot, ViewBox } from '../../../../shared/src/motion-camera';
import type { EditorOp, OpMotion } from '../../../../shared/src/motion-ops';
import { Btn, useToast } from '../../ui';
import { NumberField } from './Inspector';
import { fetchChecks, mergedSamples } from './checksApi';
import type { Proposal } from './Proposal';

/** The edit that makes the camera show `shot` now: one steady shot, or a key at the playhead when keying. */
export function shotOps(motion: OpMotion, time: number, box: ViewBox, shot: Shot, keying: boolean): EditorOp[] {
  const round = (x: number) => Math.round(x * 100) / 100;
  const next = { x: round(shot.x), y: round(shot.y), zoom: Math.round(Math.min(ZOOM_LIMITS[1], Math.max(ZOOM_LIMITS[0], shot.zoom)) * 1000) / 1000 };
  if (!keying && (motion.view?.keys.length ?? 0) <= 1) return [{ op: 'view', keys: [{ time: 0, ...next }] }];
  const start = shotAt(motion.view, 0, box);
  return [{ op: 'view-key', time, ...next, start: { x: start.x, y: start.y, zoom: start.zoom } }];
}

export const CAMERA_FIXES = {
  'camera-fit': ['Fit subject', 'One steady shot that holds the subject’s whole movement.'],
  'camera-center': ['Center', 'Centres every camera key on the subject’s movement, keeping each zoom.'],
  'camera-keep': ['Keep in frame', 'Moves, and only if needed widens, the camera so the subject stays inside it.'],
  'camera-follow': ['Fix tracking', 'A smoothed camera that follows the subject.'],
  'camera-reduce-zoom': ['Reduce zoom', 'Zooms every camera key out by a fifth, never past the full picture.'],
} as const;
export type CameraFix = keyof typeof CAMERA_FIXES;

/** A framing fix as a proposal, computed from the subject boxes measured on the saved frames. Subject motion is untouched. */
export async function cameraProposal(fix: CameraFix, path: string, revision: string, motion: OpMotion, box: ViewBox, targets: string[]): Promise<Proposal> {
  let view: CameraView | null = null;
  if (fix === 'camera-reduce-zoom') view = motion.view ? reduceZoom(motion.view, box) : null;
  else {
    const samples = mergedSamples(await fetchChecks(path, { revision, targets }));
    view = fix === 'camera-fit' ? fitSubject(samples, box) : fix === 'camera-center' ? centreSubject(motion.view, samples, box)
      : fix === 'camera-keep' ? keepInFrame(motion.view, samples, box) : followSubject(samples, box, Math.max(1.2, motion.view?.keys[0]?.zoom ?? 1.35));
  }
  if (!view) throw new Error(fix === 'camera-reduce-zoom' ? 'There is no camera to zoom out.' : 'The subject could not be measured (text and linked shapes have no measurable box).');
  return { source: 'camera', title: CAMERA_FIXES[fix][0], explanation: `${CAMERA_FIXES[fix][1]} The subject’s own motion is not changed.`, ops: [{ op: 'view', keys: view.keys }] };
}

export function CameraPanel({ path, revision, motion, time, box, selection, keying, final, disabled, onFinal, onCommit, onPropose, onSeek }: {
  path: string; revision: string; motion: OpMotion; time: number; box: ViewBox; selection: string[]; keying: boolean; final: boolean; disabled: boolean;
  onFinal: (final: boolean) => void; onCommit: (ops: EditorOp[]) => void; onPropose: (p: Proposal) => void; onSeek: (t: number) => void;
}) {
  const { fail } = useToast();
  const shot = shotAt(motion.view, time, box);
  const write = (values: Partial<Shot>) => onCommit(shotOps(motion, time, box, { ...shot, ...values }, keying));
  const here = motion.view?.keys.find((k) => Math.abs(k.time - time) < 5e-3);
  return <>
    <div className="me-segment" role="radiogroup" aria-label="Preview picture">
      <button type="button" role="radio" aria-checked={!final} className={final ? '' : 'on'} onClick={() => onFinal(false)}>Full scene</button>
      <button type="button" role="radio" aria-checked={final} className={final ? 'on' : ''} onClick={() => onFinal(true)}>Final output</button>
    </div>
    <p className="muted small">{final ? 'What the clip renders at the playhead.' : 'The whole artwork. Drag the camera frame to pan; drag its corner to zoom.'}</p>
    <fieldset className="me-set" disabled={disabled}>
      <legend>Camera at {time.toFixed(2)}s{motion.view ? '' : ' · full picture'}</legend>
      <NumberField label="Centre X" value={shot.x} onCommit={(x) => write({ x })} />
      <NumberField label="Centre Y" value={shot.y} onCommit={(y) => write({ y })} />
      <NumberField label="Zoom %" value={shot.zoom * 100} min={ZOOM_LIMITS[0] * 100} max={ZOOM_LIMITS[1] * 100} onCommit={(z) => write({ zoom: z / 100 })} />
      <div className="me-chips">
        <Btn small onClick={() => onCommit(shotOps(motion, time, box, shot, true))}>+ Camera key</Btn>
        <Btn small disabled={!here} onClick={() => onCommit([{ op: 'view-delete', time: here!.time }])}>Delete camera key</Btn>
        <Btn small disabled={!motion.view} onClick={() => onCommit([{ op: 'view', keys: null }])}>Restore full camera</Btn>
      </div>
      {motion.view && <div className="me-chips">{motion.view.keys.map((k) => <button key={k.time} type="button" className={`chip${k === here ? ' on' : ''}`} onClick={() => onSeek(k.time)}>{k.time.toFixed(2)}s · {Math.round(k.zoom * 100)}%</button>)}</div>}
    </fieldset>
    <fieldset className="me-set" disabled={disabled}>
      <legend>Camera moves</legend>
      <div className="me-chips">{(Object.keys(CAMERA_PRESETS) as CameraPreset[]).map((id) => <button key={id} type="button" className="chip"
        onClick={() => onPropose({ source: 'camera', title: CAMERA_PRESETS[id], explanation: 'A camera move over the whole clip, replacing the present camera.', ops: [{ op: 'view', keys: cameraPreset(id, motion.duration, box).keys }] })}>{CAMERA_PRESETS[id]}</button>)}
        <button type="button" className="chip" onClick={() => onPropose({ source: 'camera', title: 'Static full picture', explanation: 'Holds the whole artwork.', ops: [{ op: 'view', keys: [{ time: 0, ...fullShot(box) }] }] })}>Static</button>
      </div>
    </fieldset>
    <fieldset className="me-set" disabled={disabled}>
      <legend>Frame the selection</legend>
      {!selection.length && <p className="muted small">Select the subject to frame.</p>}
      <div className="me-chips">{(Object.keys(CAMERA_FIXES) as CameraFix[]).map((fix) => <Btn key={fix} small title={CAMERA_FIXES[fix][1]} disabled={fix === 'camera-reduce-zoom' ? !motion.view : !selection.length}
        onClick={async () => { try { onPropose(await cameraProposal(fix, path, revision, motion, box, selection)); } catch (e) { fail(e); } }}>{CAMERA_FIXES[fix][0]}</Btn>)}</div>
    </fieldset>
    {motion.view && <p className="muted small">This camera is part of the clip, so the storyboard camera is not applied on top of it in composition.</p>}
  </>;
}
