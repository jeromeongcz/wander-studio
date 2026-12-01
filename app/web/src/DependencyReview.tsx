import { useState } from 'react';
import { api } from './api';
import { Btn, ErrorBox, Modal, Pill, useToast, AiIcon } from './ui';
import { useAsync } from './hooks';
import { ask } from './ask';

export function DependencyReview({projectId,onChanged,onClose}:{projectId:string;onChanged:()=>void;onClose:()=>void}) {
  const graph=useAsync(()=>api.get<any>(`/projects/${projectId}/dependencies`),[projectId]);
  const [selected,setSelected]=useState<string[]>([]);
  const {push}=useToast();
  const revalidateResource=async(r:any)=>{
    if(!await ask({ title: 'Keep this component?', confirm: 'Keep as draft', message: `Retain this ${r.component} against current direction as a new draft for review? Old versions remain in history; skipped motion stays stale and the draft must be rendered again.` }))return;
    const board=await api.get<any>(`/artifacts/${r.artifactId}`);
    const index=board.content.scenes.findIndex((scene:any)=>scene.scene_id===r.sceneId);
    await api.post(`/artifacts/${r.artifactId}/animated-svg/${index}/revalidate`,{revision:r.version,snapshot:graph.data.snapshot,components:[r.component]});
    refresh();
  };
  const refresh=()=>{setSelected([]);graph.reload();onChanged();};
  const affected=new Set(selected);
  if(graph.data) for(let pass=0;pass<graph.data.nodes.length;pass++)for(const edge of graph.data.edges)if(affected.has(edge.source))affected.add(edge.target);
  const act=async(regenerate:boolean)=>{
    const protectedAssets=graph.data.nodes.filter((a:any)=>selected.includes(a.id)&&a.protected);
    if(regenerate && !await ask({ title: 'Regenerate artwork?', confirm: 'Regenerate', ai: true, message: `Regenerate ${selected.length} selected scene artwork asset(s)? ${protectedAssets.length} approved or manual asset(s) require replacement. Previous versions and unselected assets are retained; skipped dependents stay stale.` }))return;
    await api.post(`/projects/${projectId}/dependencies/${regenerate?'regenerate':'revalidate'}`,{ids:selected,snapshot:graph.data.snapshot,reopen:regenerate});
    push('ok',regenerate?'Selected artwork queued':'Selected content revalidated. Submit for review and approve it again.');refresh();
  };
  return <Modal title="Asset dependencies and recovery" wide onClose={onClose}>
    <p>Choose assets to retain and revalidate, or regenerate selected still artwork. Unselected stale assets stay stale. Use each stage’s existing generation controls for script, narration, layered artwork, rigging, motion and rendering.</p>
    {graph.error && <ErrorBox error={graph.error} retry={graph.reload}/>}
    {graph.data && <>
      <div className="stack">{graph.data.nodes.map((a:any)=><label key={a.id} className="row gap">
        <input type="checkbox" disabled={!a.current_version_id} checked={selected.includes(a.id)} onChange={e=>setSelected(e.target.checked?[...selected,a.id]:selected.filter(id=>id!==a.id))}/>
        <span>{a.label}</span><Pill tone={a.stale?'warn':'good'}>{a.stale?'stale':'current'}</Pill>{a.protected&&<Pill>approved / manual</Pill>}
      </label>)}</div>
      <p className="muted small">{graph.data.resources.length} linked media, character reference, rigging, motion and render resources tracked. Monitoring and revalidation use no AI requests.</p>
      <details><summary>Resource fingerprints</summary>{graph.data.resources.map((r:any)=><p key={r.id}><code>{r.id}</code> · {r.kind} · {r.stale?'stale':'current'} · {r.fingerprint.slice(0,12)} {['artwork','rig','motion'].includes(r.component)&&<Btn small onClick={()=>revalidateResource(r)}>Retain and revalidate {r.component}</Btn>}</p>)}</details>
      {!!selected.length && <p>{selected.length} selected; {affected.size-selected.length} dependent artifact(s) may need revision: {graph.data.nodes.filter((a:any)=>affected.has(a.id)&&!selected.includes(a.id)).map((a:any)=>a.label).join(', ') || 'none'}. Unaffected assets retain their content and approval.</p>}
      <div className="row gap"><Btn disabled={!selected.length} onClick={()=>act(false)}>Retain and revalidate selected</Btn>
      <Btn disabled={!selected.length||selected.some(id=>graph.data.nodes.find((a:any)=>a.id===id)?.kind!=='scene_asset')} onClick={()=>act(true)}><AiIcon /> Regenerate selected still artwork</Btn></div>
    </>}
  </Modal>;
}
