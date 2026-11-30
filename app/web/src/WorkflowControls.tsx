import {useEffect,useState} from 'react';
import {api} from './api';
import {useAsync,useInterval} from './hooks';
import {Btn,Card,Field,Pill} from './ui';

const blank=(profile='balanced')=>({profile,global:{model:'',reasoning:'default'},stages:{} as Record<string,any>,cache:profile==='economy',maxRequests:null as number|null,maxReportedTokens:null as number|null,maxCostUsd:null as number|null,adaptive:profile==='economy',allowAIRepair:false});
const aliases:Record<string,string>={factCheck:'Source-link checks are local; AI research uses Research.',sceneBreakdown:'Scene breakdown shares Storyboard.',characters:'Characters are generated in the Artwork request.',backgrounds:'Backgrounds are generated in the Artwork request.',props:'Props are generated in the Artwork request.',rigging:'Rigging shares the Animation request.',captions:'Caption alignment is local; no AI model is dispatched.',metadata:'Publishing metadata currently uses local templates.'};
export function WorkflowSettingsPanel(){
  const state=useAsync(()=>api.get<any>('/llm/workflow'),[]);
  const [dirty,setDirty]=useState(false);
  const [settings,setSettings]=useState<any>(null),[provider,setProvider]=useState(''),[profile,setProfile]=useState('balanced'),[models,setModels]=useState<any[]>([]),[notice,setNotice]=useState(''),[recommendations,setRecommendations]=useState<any[]>([]);
  const [benchmarkPrompt,setBenchmarkPrompt]=useState(''),[rubric,setRubric]=useState(''),[kind,setKind]=useState('still'),[choices,setChoices]=useState<string[]>([]),[result,setResult]=useState<any>(null);
  useEffect(()=>{if(state.data&&!settings){setSettings(state.data.settings);setProvider(state.data.provider??'');setProfile(state.data.settings.providers[state.data.provider]?.active??'balanced');}},[state.data,settings]);
  useEffect(()=>{const synchronize=async()=>{if(dirty){setNotice('Saved AI settings changed. Your unsaved draft is retained; save deliberately or reopen Settings to load the saved state.');return;}const latest=await api.get<any>('/llm/workflow');setSettings(latest.settings);setProvider(latest.provider??'');setProfile(latest.settings.providers[latest.provider]?.active??'balanced');};const listener=()=>{void synchronize();};window.addEventListener('wander-ai-settings',listener);return()=>window.removeEventListener('wander-ai-settings',listener);},[dirty]);
  const policy=settings?.providers[provider]?.profiles[profile]??blank(profile);
  const change=(patch:any)=>{setDirty(true);setSettings({...settings,providers:{...settings.providers,[provider]:{active:profile,profiles:{...settings.providers[provider]?.profiles,[profile]:{...policy,...patch}}}}});};
  const refresh=async()=>{const m=await api.get<any[]>(`/llm/providers/${provider}/models`);setModels(m);setNotice(m.length?'Available model IDs refreshed. Catalog fallback labels disclose account verification limits.':'No verified model catalog available. Provider default remains unpinned; reasoning controls are disabled.');};
  const recommend=async()=>{const data=await api.get<any>('/llm/recommendations');setRecommendations(data.samples.filter((s:any)=>s.provider===provider));setNotice(data.notice);};
  const apply=()=>{const stages:Record<string,any>={};for(const row of recommendations)if(!stages[row.stage])stages[row.stage]={model:row.model,reasoning:row.reasoning};change({stages});};
  if(!state.data||!settings)return <p>Loading workflow defaults…</p>;
  const assignment=(stage:string,label:string)=>{
    const a=stage==='global'?policy.global:policy.stages[stage]??{};
    const model=models.find(m=>m.id===(a.model||policy.global.model));const reasonings=model?.reasoning??[];
    const update=(patch:any)=>stage==='global'?change({global:{...a,...patch}}):change({stages:{...policy.stages,[stage]:{...a,...patch}}});
    return <div key={stage} className="grid g2"><Field label={label} hint={aliases[stage]??'Exact available ID; blank inherits the stage/global/provider selection.'}>
      <select disabled={!!aliases[stage]} value={a.model??''} onChange={e=>update({model:e.target.value,reasoning:'default'})}><option value="">Inherit provider / global default</option>{a.model&&!models.some(m=>m.id===a.model)&&<option value={a.model}>{a.model} (refresh to verify)</option>}{models.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select>
      </Field><Field label="Reasoning effort" hint={!reasonings.length?'No verified configurable reasoning for this model. Provider default only.':model.source}>
      <select value={a.reasoning??'default'} disabled={!reasonings.length||!!aliases[stage]} onChange={e=>update({reasoning:e.target.value})}><option value="default">Provider default</option>{reasonings.map((r:string)=><option key={r}>{r}</option>)}</select></Field></div>;
  };
  return <Card title="Workflow Model & Reasoning Defaults">
    <p>Save these settings to apply provider-specific workflow defaults to new requests. An explicit generation override wins; otherwise exact defaults here take priority over existing AI step defaults. Artwork still uses the existing SVG generator.</p>
    <div className="row gap"><Field label="Provider"><select value={provider} onChange={e=>{setProvider(e.target.value);setProfile(settings.providers[e.target.value]?.active??'balanced');setModels([]);setRecommendations([]);}}>{state.data.health.map((p:any)=><option key={p.id}>{p.id}</option>)}</select></Field>
    <Field label="Optimization profile"><select value={profile} onChange={e=>setProfile(e.target.value)}>{state.data.profiles.map((p:string)=><option key={p}>{p}</option>)}</select></Field><Btn onClick={refresh}>Refresh Available Models</Btn></div>
    {provider==='openrouter'&&<Pill>Free Only · no paid endpoints or fallback</Pill>}
    {notice&&<p role="status">{notice}</p>}
    {assignment('global','Global provider model')}
    {Object.entries(state.data.stages).map(([stage,label])=>assignment(stage,label as string))}
    <div className="row gap"><Btn onClick={recommend}>Load measured recommendations</Btn><Btn disabled={!recommendations.length} onClick={apply}>Apply Recommended Defaults</Btn><Btn disabled={!recommendations.length} onClick={apply}>Restore Recommended Defaults</Btn></div>
    <p>Recommendations require measured, explicitly approved samples. Profile names do not imply unmeasured model quality, latency or cost. Economy can use request limits and adaptive passes; Quality can retain all configured review passes.</p>
    <div className="form">{(['cache','adaptive','allowAIRepair'] as const).map(k=><label key={k}><input type="checkbox" checked={policy[k]} onChange={e=>change({[k]:e.target.checked})}/>{k==='cache'?'Reuse exact prompt/reference results':k==='adaptive'?'Adaptive passes: skip optional pre-refinement unless selected':'Allow explicit AI syntax repair after local repair fails (may consume tokens)'}</label>)}
    {(['maxRequests','maxReportedTokens','maxCostUsd'] as const).map(k=><Field key={k} label={k}><input type="number" min="0" step={k==='maxCostUsd'?'0.01':'1'} value={policy[k]??''} placeholder="No limit" onChange={e=>change({[k]:e.target.value?Number(e.target.value):null})}/></Field>)}
    <p>Budgets use a UTC calendar day. Token limits compare reported counts; missing usage is unavailable, not zero. Monetary caps require cost reporting. Use a request cap when usage is unavailable.</p>
    <Btn kind="primary" onClick={async()=>{if(!confirm('Save these explicit provider/profile model, reasoning and budget assignments for subsequent jobs?'))return;const next={...settings,providers:{...settings.providers,[provider]:{active:profile,profiles:{...settings.providers[provider]?.profiles,[profile]:policy}}}};await api.put('/llm/workflow',{settings:next,consent:true});setSettings(next);setDirty(false);setNotice('Workflow settings saved.');window.dispatchEvent(new Event('wander-ai-settings'));}}>Save Settings</Btn></div>
    <details><summary>Opt-in controlled model comparison</summary><Field label="Equivalent prompt"><textarea value={benchmarkPrompt} onChange={e=>setBenchmarkPrompt(e.target.value)}/></Field><Field label="Quality rubric"><textarea value={rubric} onChange={e=>setRubric(e.target.value)}/></Field><Field label="Representative fixture"><select value={kind} onChange={e=>setKind(e.target.value)}><option>still</option><option>layered</option><option>text</option></select></Field>
    {models.map(m=><label key={m.id}><input type="checkbox" checked={choices.includes(m.id)} onChange={e=>setChoices(e.target.checked?[...choices,m.id]:choices.filter(x=>x!==m.id))}/>{m.name}</label>)}
    <Btn disabled={choices.length<2||choices.length>4||!benchmarkPrompt||!rubric} onClick={async()=>{if(!confirm(`Run ${choices.length} real provider requests using the same prompt? Saved assignments and assets will be retained.`))return;setResult(await api.post('/llm/benchmarks',{consent:true,prompt:benchmarkPrompt,kind,rubric,candidates:choices.map(model=>({provider,model,reasoning:'default'}))}));}}>Run controlled comparison</Btn>{result&&<><pre>{JSON.stringify(result,null,2)}</pre>{result.results.filter((r:any)=>r.requestId).map((r:any)=><div key={r.requestId} className="row gap"><span>{r.model}</span><Btn onClick={async()=>{await api.post(`/llm/requests/${r.requestId}/feedback`,{event:'approved'});setNotice('Recorded your rubric approval; saved assignments were retained.');}}>Meets rubric: approve</Btn><Btn onClick={async()=>{await api.post(`/llm/requests/${r.requestId}/feedback`,{event:'rejected'});setNotice('Recorded your rejection.');}}>Reject</Btn></div>)}</>}</details>
  </Card>;
}

export function WorkflowHeader(){
  const state=useAsync(()=>api.get<any>('/llm/workflow'),[]);useInterval(state.reload,2000);
  useEffect(()=>{window.addEventListener('wander-ai-settings',state.reload);return()=>window.removeEventListener('wander-ai-settings',state.reload);},[state.reload]);
  const s=state.data;if(!s)return <a href="#/settings">AI settings</a>;
  const current=s.settings.providers[s.provider],active=s.active[0],health=s.health.find((p:any)=>p.id===s.provider);
  return <details className="ai-label workflow-header"><summary>{active?`${active.provider} · ${active.model??'model unavailable'} · ${active.reasoning} · ${active.stage}`:`${s.provider??'No AI selected'} · ${current?.active??'balanced'}`}{s.provider==='openrouter'?' · Free Only':''}{s.activeJobs.length?` · ${s.activeJobs.length} jobs`:''}</summary><div className="workflow-popover">
    <p>{health?.detail??'Connection not checked'}</p>
    <Field label="Quick provider switch"><select value={s.provider??''} onChange={async e=>{if(!confirm(`Use ${e.target.value} for subsequent jobs?`))return;await api.put('/llm/active',{providerId:e.target.value});state.reload();}}><option value="">Select provider</option>{s.health.map((p:any)=><option key={p.id}>{p.id}</option>)}</select></Field>
    <Field label="Quick profile switch"><select value={current?.active??'balanced'} onChange={async e=>{if(!confirm('Apply this saved profile to subsequent requests?'))return;const providers={...s.settings.providers,[s.provider]:{active:e.target.value,profiles:{...current?.profiles,[e.target.value]:current?.profiles?.[e.target.value]??blank(e.target.value)}}};await api.put('/llm/workflow',{settings:{version:1,providers},consent:true});state.reload();}}>{s.profiles.map((p:string)=><option key={p}>{p}</option>)}</select></Field>
    <pre>{JSON.stringify({assignments:current?.profiles?.[current.active]??'provider defaults (model may be unpinned)',activeRequests:s.active,activeJobs:s.activeJobs},null,2)}</pre>
    {s.recent.slice(0,5).map((r:any)=><p key={r.id}>{r.stage} · {r.model??'model unavailable'} · {r.status} · {r.duration_ms?.toFixed(0)??'—'} ms · tokens {r.usage?.totalTokens??'unavailable'} · cost {r.cost_usd??'unavailable'} {r.error_code??''}</p>)}
    <a href="#/settings">Settings → AI Provider</a></div>
  </details>;
}

export function GenerationOverride({onChange}:{onChange:(value:{model?:string;reasoning?:string}|undefined)=>void}){
  const [models,setModels]=useState<any[]>([]),[model,setModel]=useState(''),[reasoning,setReasoning]=useState('default');
  const choose=(next:string,effort='default')=>{setModel(next);setReasoning(effort);onChange(next?{model:next,reasoning:effort}:undefined);};
  return <details><summary>Temporary model and reasoning override</summary><p>This applies only to this confirmed generation.</p><Btn small onClick={async()=>{const active=await api.get<any>('/llm/active');setModels(await api.get<any[]>(`/llm/providers/${active.active}/models`));}}>Refresh Available Models</Btn><Field label="Exact model"><select value={model} onChange={e=>choose(e.target.value)}><option value="">Saved workflow defaults</option>{models.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></Field><Field label="Reasoning effort"><select disabled={!models.find(m=>m.id===model)?.reasoning?.length} value={reasoning} onChange={e=>choose(model,e.target.value)}><option value="default">Provider default</option>{(models.find(m=>m.id===model)?.reasoning??[]).map((r:string)=><option key={r}>{r}</option>)}</select></Field></details>;
}
