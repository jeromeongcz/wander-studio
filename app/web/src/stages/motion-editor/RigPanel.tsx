import { motionProtection, valueAt } from '../../../../shared/src/motion-ops';
import type { OpMotion } from '../../../../shared/src/motion-ops';
import { askText } from '../../ask';
import { Btn, Pill } from '../../ui';
import type { Artwork, RigJoint } from './artwork';
import { NumberField } from './Inspector';

export type RigChange = Record<string, unknown>;

/** A number that may be left empty, meaning no limit. */
function Limit({ label, value, onCommit }: { label: string; value?: number; onCommit: (v: number | null) => void }) {
  return <label className="me-field"><span>{label}</span>
    <input key={String(value)} type="number" min={-720} max={720} placeholder="none" defaultValue={value ?? ''}
      onBlur={(e) => { const text = e.target.value.trim(), next = text === '' ? null : Number(text); if (next !== (value ?? null) && (next === null || Number.isFinite(next))) onCommit(next); }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  </label>;
}

/** The rig as a hierarchy: select joints and character roots, read their state, and in Advanced edit them. */
export function RigPanel({ artwork, motion, joints, time, selection, advanced, disabled, centreFor, onSelect, onKeyMode, onChange }: {
  artwork: Artwork; motion: OpMotion; joints: RigJoint[]; time: number; selection: string[]; advanced: boolean; disabled: boolean;
  centreFor: (id: string) => [number, number] | null; onSelect: (ids: string[]) => void; onKeyMode: () => void; onChange: (change: RigChange) => void;
}) {
  const protection = motionProtection(motion.tracks, artwork.isWithin);
  const one = selection.length === 1 ? selection[0] : null;
  const joint = joints.find((j) => j.target === one);
  const name = (id: string) => artwork.nodes.get(id)?.name ?? id;
  const angle = (j: RigJoint) => (valueAt(motion, j.target, 'rotate', time) as number) + (motion.layers?.[j.target]?.rotate ?? 0);
  const rows = (parent: string | undefined, depth: number): React.ReactNode => joints.filter((j) => (j.parent && joints.some((x) => x.id === j.parent) ? j.parent : undefined) === parent).map((j) => <li key={j.id}>
    <div className={`me-layer${j.target === one ? ' on' : ''}`} style={{ paddingLeft: depth * 14 }}>
      <button type="button" onClick={() => { onSelect([j.target]); onKeyMode(); }}>
        <b>{j.id}{!j.parent && <> <Pill tone="info">root</Pill></>}{protection.inChain(j.target) && <> <Pill tone="neutral">solved</Pill></>}</b>
        <small>{name(j.target)} · {angle(j).toFixed(0)}°{j.min !== undefined || j.max !== undefined ? ` of ${j.min ?? '−∞'}° to ${j.max ?? '∞'}°` : ''}</small>
      </button>
      {!j.parent && <button type="button" className="me-mini" title="Select the whole character" aria-label={`Select the character of ${j.id}`} onClick={() => onSelect([artwork.parents.get(j.target) ?? j.target])}>⤒</button>}
    </div>
    <ul>{rows(j.id, depth + 1)}</ul>
  </li>);
  const addJoint = async () => {
    const pivot = one && centreFor(one);
    if (!one || !pivot) return;
    const id = await askText({ title: 'Name the new joint', message: 'The joint turns this layer about its middle; adjust the pivot afterwards. The rig change needs artwork approval again.', confirm: 'Add joint', value: one });
    if (!id?.trim()) return;
    let parent: RigJoint | undefined;
    for (let at = artwork.parents.get(one); at && !parent; at = artwork.parents.get(at)) parent = joints.find((j) => j.target === at);
    onChange({ op: 'add', id: id.trim(), target: one, pivot, ...(parent ? { parent: parent.id } : {}) });
  };

  return <>
    {joints.length ? <ul className="me-joints">{rows(undefined, 0)}</ul> : <p className="muted small">This scene has no rig.</p>}
    <p className="muted small">Drag a joint dot on the preview to turn it, within its limits. Solved walk and IK chains keep their motion.</p>
    {!advanced ? <p className="muted small">Switch to Advanced to edit pivots, limits and the hierarchy.</p> : <>
      {joint ? <fieldset className="me-set" disabled={disabled}>
        <legend>Joint {joint.id}</legend>
        <NumberField label="Pivot X" value={joint.pivot[0]} disabled={protection.inChain(joint.target)} onCommit={(x) => onChange({ op: 'set', joint: joint.id, pivot: [x, joint.pivot[1]] })} />
        <NumberField label="Pivot Y" value={joint.pivot[1]} disabled={protection.inChain(joint.target)} onCommit={(y) => onChange({ op: 'set', joint: joint.id, pivot: [joint.pivot[0], y] })} />
        <Limit key={`min${joint.id}`} label="Lowest angle °" value={joint.min} onCommit={(min) => onChange({ op: 'set', joint: joint.id, min })} />
        <Limit key={`max${joint.id}`} label="Highest angle °" value={joint.max} onCommit={(max) => onChange({ op: 'set', joint: joint.id, max })} />
        <label className="me-field me-wide"><span>Hangs from</span>
          <select value={joint.parent ?? ''} onChange={(e) => onChange({ op: 'set', joint: joint.id, parent: e.target.value || null })}>
            <option value="">Nothing (root)</option>
            {joints.filter((j) => j.id !== joint.id && artwork.isWithin(joint.target, j.target)).map((j) => <option key={j.id} value={j.id}>{j.id}</option>)}
          </select></label>
        <Btn small kind="ghost" disabled={protection.inChain(joint.target) || joints.some((j) => j.parent === joint.id)} onClick={() => onChange({ op: 'remove', joint: joint.id })}>Remove joint</Btn>
      </fieldset> : <fieldset className="me-set" disabled={disabled}>
        <Btn small disabled={!one || artwork.nodes.get(one)?.tag !== 'g'} onClick={addJoint}>Add a joint to the selected group</Btn>
      </fieldset>}
      <p className="muted small">Rig edits belong to the artwork: each is saved as a new draft and the artwork must be approved again.</p>
    </>}
  </>;
}
