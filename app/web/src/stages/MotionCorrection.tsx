import { MOTION_EASINGS } from '../../../shared/src/motion-easing';
import {useEffect,useRef,useState} from 'react';
import {api,ApiError} from '../api';
import { Btn, Field, useToast, AiIcon } from '../ui';
import { ask } from '../ask';

type Props={path:string;revision:string;duration:number;layers:string[];topLayers:string[];targets:string[];setTargets:(ids:string[])=>void;mode:'engine'|'ai';setMode:(mode:'engine'|'ai')=>void;brief:string;setBrief:(v:string)=>void;working:boolean;aiAvailable:boolean;onAI:()=>Promise<void>;onApplied:()=>void;onUndo?:()=>Promise<void>};
export function MotionCorrectionPanel(p:Props){
  const {fail,push}=useToast();
  const [scope,setScope]=useState('selected'),[operation,setOperation]=useState('adjust'),[intensity,setIntensity]=useState(1.5),[displacement,setDisplacement]=useState(1),[rotation,setRotation]=useState(1),[speed,setSpeed]=useState(1),[duration,setDuration]=useState(''),[easing,setEasing]=useState(''),[margin,setMargin]=useState(5),[depths,setDepths]=useState<Record<string,string>>({}),[offscreen,setOffscreen]=useState<string[]>([]),[overlaps,setOverlaps]=useState(''),[preview,setPreview]=useState<any>(null),[busy,setBusy]=useState(false),[sample,setSample]=useState(2),[ack,setAck]=useState(false);
  const active=useRef<AbortController|null>(null);
  const reset=()=>{active.current?.abort();active.current=null;setPreview(null);setBusy(false);setAck(false);};
  useEffect(()=>()=>{active.current?.abort();},[p.revision]);
  const candidates=operation==='parallax'?p.topLayers:p.layers;
  const invalidate=reset;
  const pendingWarnings=preview?.after.warnings.some((w:any)=>w.severity==='warning');
  const inspect=async()=>{
    active.current?.abort();const controller=new AbortController();active.current=controller;setBusy(true);setPreview(null);setAck(false);
    try{
      let intentionalOverlaps:unknown;
      if(overlaps.trim()){try{intentionalOverlaps=JSON.parse(overlaps);}catch{throw new Error('Intentional overlap pairs must be a JSON array of layer ID pairs.');}}
      const selected=scope==='scene'&&operation==='adjust'?undefined:p.targets;
      const selectedDepths=Object.fromEntries(p.targets.map(id=>[id,depths[id]]));
      const parameters={revision:p.revision,action:'preview',mode:'engine',scope:operation==='adjust'?scope:'selected',targets:selected,
        operation:operation==='adjust'?'adjust':'preset',...(operation==='adjust'?{intensity,displacement,rotation,speed,...(duration?{motionDuration:Number(duration)}:{}),...(easing?{easing}: {})}:{preset:operation,intensity,...(operation==='parallax'?{depths:selectedDepths}:{})}),
        safeMargin:margin/100,intentionalOffscreen:offscreen,intentionalOverlaps};
      const result=await api.post<any>(`${p.path}/motion/correction`,parameters,{signal:controller.signal});
      if(!controller.signal.aborted)setPreview(result);
    }catch(error){if(!controller.signal.aborted)fail(error);}
    finally{if(active.current===controller){active.current=null;setBusy(false);}}
  };
  const image=(side:'before'|'after')=>{const frame=preview?.[side].frames[sample];return frame?<figure><figcaption>{side==='before'?'Original revision':'Local correction preview'} · {frame.time.toFixed(2)}s</figcaption><img alt={side==='before'?'Original motion at the selected time':'Proposed local motion at the same time'} src={`data:image/png;base64,${frame.png}`} style={{maxWidth:'100%',height:224,objectFit:'contain'}}/></figure>:null;};
  return <div className="stack">
    <div className="row gap wrap" role="group" aria-label="Motion correction mode">
      <label><input type="radio" name={`motion-mode-${p.path}`} checked={p.mode==='engine'} onChange={()=>{reset();p.setMode('engine');}}/> Animation Engine · local, zero AI calls</label>
      <label><input type="radio" name={`motion-mode-${p.path}`} checked={p.mode==='ai'} onChange={()=>{reset();p.setMode('ai');}}/> AI Assisted · explicit provider request</label>
    </div>
    <p className="hint">Corrections preserve original artwork and revisions. Apply creates a new draft for approval. Scene duration remains {p.duration.toFixed(2)} seconds.</p>
    <Field label="Scope"><select value={scope} disabled={busy||p.working} onChange={e=>{setScope(e.target.value);invalidate();}}><option value="selected">Selected layers / character groups</option><option value="scene">Scene-wide numeric motion</option></select></Field>
    {scope==='selected'&&<div className="row gap wrap">{candidates.slice(0,120).map(id=><label key={id}><input type="checkbox" checked={p.targets.includes(id)} disabled={busy||p.working||(!p.targets.includes(id)&&p.targets.length>=6)} onChange={e=>{p.setTargets(e.target.checked?[...p.targets,id]:p.targets.filter(x=>x!==id));invalidate();}}/><code>{id}</code></label>)}</div>}
    {p.mode==='ai'?<>
      <p>Semantic instructions, gesture redesign and AI intensity enhancement all use the saved Motion Correction &amp; Enhancement process assignment, including temporary overrides and budget/free-only rules.</p>
      <Field label="Correction instructions"><textarea rows={3} maxLength={3000} value={p.brief} onChange={e=>p.setBrief(e.target.value)}/></Field>
      {scope==='scene'&&<p className="notice warn">AI correction is limited to six explicitly selected targets. Choose selected-layer scope; scene-wide correction is available locally.</p>}
      <Btn disabled={p.working||!p.aiAvailable||scope!=='selected'||!p.targets.length} onClick={p.onAI}><AiIcon /> Confirm AI-assisted correction</Btn>
    </>:<>
      <Field label="Local operation"><select value={operation} disabled={busy||p.working} onChange={e=>{setOperation(e.target.value);if(e.target.value!=='adjust'){setScope('selected');p.setTargets([]);}invalidate();}}><option value="adjust">Adjust existing motion</option><option value="float">Add secondary float</option><option value="sway">Add rigged sway</option><option value="parallax">Add depth-assigned parallax</option></select></Field>
      <div className="form">
        <Field label="Motion intensity (0–6×)"><input type="number" min="0" max="6" step="0.1" value={intensity} disabled={busy} onChange={e=>{setIntensity(Number(e.target.value));invalidate();}}/></Field>
        {operation==='adjust'&&<>
          <Field label="Displacement factor (0–6×)"><input type="number" min="0" max="6" step="0.1" value={displacement} disabled={busy} onChange={e=>{setDisplacement(Number(e.target.value));invalidate();}}/></Field>
          <Field label="Rotation amplitude (0–6×)"><input type="number" min="0" max="6" step="0.1" value={rotation} disabled={busy} onChange={e=>{setRotation(Number(e.target.value));invalidate();}}/></Field>
          <Field label="Speed (0.25–4×)" hint="Faster motion finishes earlier and holds. Slower motion must still fit the scene clock."><input type="number" min="0.25" max="4" step="0.25" value={speed} disabled={busy||!!duration} onChange={e=>{setSpeed(Number(e.target.value));invalidate();}}/></Field>
          <Field label="Motion segment duration (optional)" hint="Changes eligible motion timing; never extends the scene or retimes audio/dialogue."><input type="number" min="0.1" max={p.duration} step="0.1" value={duration} disabled={busy} onChange={e=>{setDuration(e.target.value);setSpeed(1);invalidate();}}/></Field>
          <Field label="Keyframe smoothing / easing"><select value={easing} disabled={busy} onChange={e=>{setEasing(e.target.value);invalidate();}}><option value="">Keep existing easing</option>{MOTION_EASINGS.map(e=><option key={e}>{e}</option>)}</select></Field>
        </>}
        {operation==='parallax'&&p.targets.map(id=><Field key={id} label={`Depth: ${id}`}><select value={depths[id]??''} onChange={e=>{setDepths({...depths,[id]:e.target.value});invalidate();}}><option value="">Assign depth plane</option><option value="background">Background</option><option value="middle">Middle ground</option><option value="foreground">Foreground</option></select></Field>)}
        <Field label="Safe margin (%)"><input type="number" min="0" max="25" value={margin} disabled={busy} onChange={e=>{setMargin(Number(e.target.value));invalidate();}}/></Field>
      </div>
      <details><summary>Intentional framing and overlap</summary><p>These declarations change diagnostic severity. They do not clamp, recenter or alter motion.</p>{p.layers.map(id=><label key={id}><input type="checkbox" checked={offscreen.includes(id)} onChange={e=>{setOffscreen(e.target.checked?[...offscreen,id]:offscreen.filter(x=>x!==id));invalidate();}}/> Allow intentional off-screen motion: {id}</label>)}<Field label="Intentional overlap pairs (JSON)"><textarea rows={2} value={overlaps} onChange={e=>{setOverlaps(e.target.value);invalidate();}} placeholder='[["hand","prop"]]'/></Field></details>
      <div className="row gap wrap"><Btn disabled={busy||p.working||(scope==='selected'&&!p.targets.length)} onClick={inspect}>Preview local correction</Btn>{busy&&<Btn onClick={reset}>Cancel preview</Btn>}<Btn disabled={!preview&&!busy} onClick={reset}>Reset preview</Btn>{p.onUndo&&<Btn disabled={busy||p.working} onClick={p.onUndo}>Undo latest applied motion</Btn>}</div>
      {preview&&<>
        <div className="grid g2">{image('before')}{image('after')}</div>
        <Field label="Comparison sample"><input type="range" min="0" max={preview.after.frames.length-1} step="1" value={sample} onChange={e=>setSample(Number(e.target.value))}/></Field>
        <p>Observed changed-pixel fraction: {(preview.before.visibility.changedPixelFraction*100).toFixed(2)}% → {(preview.after.visibility.changedPixelFraction*100).toFixed(2)}%. This is a sampled motion observation, not a quality score.</p>
        {preview.after.warnings.map((w:any,i:number)=><p key={i} className={w.severity==='warning'?'notice warn':'hint'}>{w.code} · {w.targets.join(', ')} · {w.time.toFixed(2)}s: {w.message}</p>)}
        <p className="hint">Inspected {preview.after.coverage.inspected}/{preview.after.coverage.requested} targets at {preview.after.times.length} times. Paths, filters, masks and references may require closer review; this is not continuous collision validation.</p>
        <details><summary>Applied limits and skipped tracks</summary><pre>{JSON.stringify(preview.report,null,2)}</pre></details>
        {pendingWarnings&&<label><input type="checkbox" checked={ack} onChange={e=>setAck(e.target.checked)}/> I reviewed the sampled framing/overlap warnings and accept intentional intersections.</label>}
        <Btn kind="primary" disabled={p.working||busy||(pendingWarnings&&!ack)} onClick={async()=>{if(!await ask({ title: 'Apply this preview?', confirm: 'Apply', message: 'Apply this exact preview as a new motion draft? The original revision and approved assets stay in history.' }))return;try{await api.post(`${p.path}/motion/correction`,{action:'apply',mode:'engine',previewToken:preview.previewToken,confirm:true,acknowledgeWarnings:ack});reset();p.onApplied();push('ok','Motion correction saved as a draft. Review and approve it before rendering.');}catch(e){if(e instanceof ApiError&&e.code==='STALE')reset();throw e;}}}>Apply preview as new draft</Btn>
      </>}
    </>}
  </div>;
}
