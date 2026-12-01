import {useEffect,useState} from 'react';
import {api} from './api';
import {useAsync,useInterval} from './hooks';
import {Btn,Field} from './ui';

const PROFILES=['economy','balanced','quality','custom'];

export function WorkflowHeader(){
  const state=useAsync(()=>api.get<any>('/llm/workflow'),[]);const config=useAsync(()=>api.get<{aiProfile:string}>('/llm/config'),[]);useInterval(state.reload,2000);
  useEffect(()=>{const reload=()=>{state.reload();config.reload();};window.addEventListener('wander-ai-settings',reload);return()=>window.removeEventListener('wander-ai-settings',reload);},[state.reload,config.reload]);
  const s=state.data;if(!s)return <a href="#/settings">AI settings</a>;
  const profile=config.data?.aiProfile??'balanced',active=s.active[0],health=s.health.find((p:any)=>p.id===s.provider);
  return <details className="ai-label workflow-header"><summary>{active?`${active.provider} · ${active.model??'model unavailable'} · ${active.reasoning} · ${active.stage}`:`${s.provider??'No AI selected'} · ${profile}`}{s.provider==='openrouter'?' · Free Only':''}{s.activeJobs.length?` · ${s.activeJobs.length} jobs`:''}</summary><div className="workflow-popover">
    <p>{health?.detail??'Connection not checked'}</p>
    <Field label="Quick provider switch"><select value={s.provider??''} onChange={async e=>{if(!confirm(`Use ${e.target.value} for subsequent jobs?`))return;await api.put('/llm/active',{providerId:e.target.value});window.dispatchEvent(new Event('wander-llm-changed'));}}><option value="">Select provider</option>{s.health.map((p:any)=><option key={p.id}>{p.id}</option>)}</select></Field>
    <Field label="Quick profile switch"><select value={profile} onChange={async e=>{if(!confirm('Apply this profile to subsequent requests?'))return;await api.put('/llm/config',{aiProfile:e.target.value});window.dispatchEvent(new Event('wander-llm-changed'));}}>{PROFILES.map(p=><option key={p}>{p}</option>)}</select></Field>
    <pre>{JSON.stringify({activeRequests:s.active,activeJobs:s.activeJobs},null,2)}</pre>
    {s.recent.slice(0,5).map((r:any)=><p key={r.id}>{r.stage} · {r.model??'model unavailable'} · {r.status} · {r.duration_ms?.toFixed(0)??'—'} ms · tokens {r.usage?.totalTokens??'unavailable'} · cost {r.cost_usd??'unavailable'} {r.error_code??''}</p>)}
    <a href="#/settings">Settings → AI Provider</a></div>
  </details>;
}

export function GenerationOverride({onChange}:{onChange:(value:{model?:string;reasoning?:string}|undefined)=>void}){
  const [models,setModels]=useState<any[]>([]),[model,setModel]=useState(''),[reasoning,setReasoning]=useState('default');
  const choose=(next:string,effort='default')=>{setModel(next);setReasoning(effort);onChange(next?{model:next,reasoning:effort}:undefined);};
  return <details><summary>Temporary model and reasoning override</summary><p>This applies only to this confirmed generation.</p><Btn small onClick={async()=>{const active=await api.get<any>('/llm/active');setModels(await api.get<any[]>(`/llm/providers/${active.active}/models`));}}>Refresh Available Models</Btn><Field label="Exact model"><select value={model} onChange={e=>choose(e.target.value)}><option value="">Saved step settings</option>{models.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></Field><Field label="Reasoning effort"><select disabled={!models.find(m=>m.id===model)?.reasoning?.length} value={reasoning} onChange={e=>choose(model,e.target.value)}><option value="default">Provider default</option>{(models.find(m=>m.id===model)?.reasoning??[]).map((r:string)=><option key={r}>{r}</option>)}</select></Field></details>;
}
