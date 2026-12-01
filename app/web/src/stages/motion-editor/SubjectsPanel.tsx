import { memo, useEffect, useState } from 'react';
import { Icon } from '../../ui';
import type { Artwork, LayerNode } from './artwork';

const KIND_LABEL: Record<LayerNode['kind'], string> = { character: 'Character', part: 'Body part', background: 'Background', foreground: 'Foreground', environment: 'Environment', layer: 'Layer', shape: 'Shape' };

export const SubjectsPanel = memo(function SubjectsPanel({ artwork, selection, hidden, locked, isolated, advanced, onSelect, onHide, onLock, onIsolate, onCamera, structureDisabled, onStructure }: {
  artwork: Artwork; selection: string[]; hidden: Set<string>; locked: Set<string>; isolated: Set<string> | null; advanced: boolean;
  onSelect: (ids: string[]) => void; onHide: (id: string, hidden: boolean) => void; onLock: (id: string) => void; onIsolate: (id: string) => void; onCamera: () => void;
  /** Order and grouping change the artwork, so they are saved as a new draft that needs approval. */
  structureDisabled: boolean; onStructure: (edit: Record<string, unknown>) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set(artwork.tree.filter((n) => n.kind === 'character').map((n) => n.id)));
  const [multi, setMulti] = useState(false);
  // a layer picked on the preview opens its groups so it can be seen here
  useEffect(() => {
    setOpen((old) => {
      const next = new Set(old);
      for (const id of selection) for (let at = artwork.parents.get(id); at; at = artwork.parents.get(at)) next.add(at);
      return next.size === old.size ? old : next;
    });
  }, [selection, artwork]);
  const q = query.trim().toLowerCase();
  const matches = (n: LayerNode) => !q || `${n.name} ${n.id} ${KIND_LABEL[n.kind]}`.toLowerCase().includes(q);
  const shown = (n: LayerNode): boolean => (advanced || n.tag === 'g' || artwork.parents.get(n.id) === undefined) && (matches(n) || n.children.some(shown));
  const pick = (id: string, additive: boolean) => onSelect(additive ? (selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id]) : [id]);
  const row = (n: LayerNode, depth: number) => {
    if (!shown(n)) return null;
    const kids = n.children.filter(shown), expanded = !!q || open.has(n.id), on = selection.includes(n.id);
    return (
      <li key={n.id} role="treeitem" aria-expanded={kids.length ? expanded : undefined} aria-selected={on}>
        <div className={`me-layer${on ? ' on' : ''}${hidden.has(n.id) ? ' off' : ''}`} style={{ paddingLeft: 4 + depth * 14 }}>
          {kids.length ? <button type="button" className="me-mini" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${n.name}`}
            onClick={() => setOpen((old) => { const next = new Set(old); if (next.has(n.id)) next.delete(n.id); else next.add(n.id); return next; })}>{expanded ? '▾' : '▸'}</button> : <span className="me-mini" />}
          <button type="button" className="me-name" title={`${n.id} · ${KIND_LABEL[n.kind]}`} onClick={(e) => pick(n.id, multi || e.shiftKey || e.metaKey || e.ctrlKey)}>
            <span>{n.name}</span><small>{KIND_LABEL[n.kind]}{n.joint ? ' · joint' : ''}</small>
          </button>
          <button type="button" className="me-mini" aria-pressed={hidden.has(n.id)} title={hidden.has(n.id) ? 'Show (saved: hidden layers are not rendered)' : 'Hide (saved: hidden layers are not rendered)'} aria-label={`Hide ${n.name}`} onClick={() => onHide(n.id, !hidden.has(n.id))}>{hidden.has(n.id) ? '◌' : '●'}</button>
          <button type="button" className={`me-mini${locked.has(n.id) ? ' on' : ''}`} aria-pressed={locked.has(n.id)} title="Lock on this device: it cannot be selected or dragged on the preview" aria-label={`Lock ${n.name}`} onClick={() => onLock(n.id)}><Icon name="lock" small /></button>
          <button type="button" className={`me-mini${isolated?.has(n.id) ? ' on' : ''}`} aria-pressed={!!isolated?.has(n.id)} title="Isolate: fade everything else in this preview only" aria-label={`Isolate ${n.name}`} onClick={() => onIsolate(n.id)}>◎</button>
        </div>
        {expanded && kids.length > 0 && <ul role="group">{kids.map((c) => row(c, depth + 1))}</ul>}
      </li>
    );
  };
  return (
    <div className="me-subjects">
      <input type="search" aria-label="Search layers" placeholder="Search layers" value={query} onChange={(e) => setQuery(e.target.value)} />
      <label className="me-check"><input type="checkbox" checked={multi} onChange={(e) => setMulti(e.target.checked)} /> Select several</label>
      <ul role="tree" aria-label="Subjects and layers" aria-multiselectable="true">
        {/* painted last is in front, so the front-most layer is listed first */}
        {[...artwork.tree].reverse().map((n) => row(n, 0))}
        <li role="treeitem"><div className="me-layer"><span className="me-mini" /><button type="button" className="me-name" onClick={onCamera}><span>Camera</span><small>Framing and safe areas</small></button></div></li>
      </ul>
      {!artwork.tree.some(shown) && <p className="muted small">No layer matches.</p>}
      <fieldset className="me-set" disabled={structureDisabled || !selection.length}>
        <legend>Order and groups (changes the artwork)</legend>
        <div className="me-chips">
          {([['front', 'To front'], ['forward', 'Forward'], ['backward', 'Backward'], ['back', 'To back']] as const).map(([to, label]) =>
            <button key={to} type="button" className="chip" disabled={selection.length !== 1} onClick={() => onStructure({ operation: 'reorder-layer', target: selection[0], to })}>{label}</button>)}
          <button type="button" className="chip" disabled={!selection.length} onClick={() => onStructure({ operation: 'group-layers', targets: selection })}>Group…</button>
          <button type="button" className="chip" disabled={selection.length !== 1 || artwork.nodes.get(selection[0])?.tag !== 'g'} onClick={() => onStructure({ operation: 'ungroup-layer', target: selection[0] })}>Ungroup</button>
        </div>
      </fieldset>
    </div>
  );
});
