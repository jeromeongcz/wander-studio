import { EngineError, canonical } from './engine.ts';

export const WORKFLOW_STAGES = {
  research:'Research', factCheck:'Fact-checking', script:'Script writing / refinement', sceneBreakdown:'Scene breakdown',
  storyboard:'Storyboard', visualDirection:'Visual direction', artwork:'Still / layered artwork', characters:'Characters',
  backgrounds:'Backgrounds', props:'Props', rigging:'Rigging', motionPlanning:'Motion planning', animation:'Animation',
  inspection:'Visual / motion inspection', motionCorrection:'Motion Correction & Enhancement', minorCorrection:'Minor corrections', complexCorrection:'Complex corrections',
  captions:'Caption assistance', metadata:'Metadata',
} as const;
export type WorkflowStage=keyof typeof WORKFLOW_STAGES;
export const PROFILES=['economy','balanced','quality','custom'] as const;
export type QualityProfile=typeof PROFILES[number];
export interface Assignment {model?:string;reasoning?:string}
export interface ModelInfo {id:string;name:string;reasoning?:string[];vision?:boolean;contextWindow?:number;free?:boolean;source?:string;discoveredAt?:string;deprecated?:boolean}
export interface WorkflowPolicy {
  profile:QualityProfile; global:Assignment; stages:Partial<Record<WorkflowStage,Assignment>>;
  cache:boolean; maxRequests:number|null; maxReportedTokens:number|null; maxCostUsd:number|null;
  adaptive:boolean; allowAIRepair:boolean;
}
export interface WorkflowSettings {version:1; providers:Record<string,{active:QualityProfile;profiles:Partial<Record<QualityProfile,WorkflowPolicy>>}>}
export const defaultPolicy=(profile:QualityProfile='balanced'):WorkflowPolicy=>({profile,global:{},stages:{},cache:profile==='economy',maxRequests:null,maxReportedTokens:null,maxCostUsd:null,adaptive:profile==='economy',allowAIRepair:false});
const object=(v:unknown):Record<string,any>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new EngineError('VALIDATION','Expected workflow settings object');return v;};
export function validateWorkflow(value:unknown):WorkflowSettings {
  const v=object(value);if(v.version!==1||Object.keys(v).some(k=>!['version','providers'].includes(k)))throw new EngineError('VALIDATION','Unsupported workflow settings version');
  const providers=object(v.providers);if(Object.keys(providers).length>20)throw new EngineError('VALIDATION','Too many providers');
  for(const [id,provider] of Object.entries(providers)){
    if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id)||!PROFILES.includes(provider.active))throw new EngineError('VALIDATION','Invalid provider/profile');
    for(const [name,raw] of Object.entries(object(provider.profiles))){
      const p=object(raw);if(!PROFILES.includes(name as QualityProfile)||p.profile!==name)throw new EngineError('VALIDATION','Invalid profile');
      if(Object.keys(p).some(k=>!Object.keys(defaultPolicy()).includes(k)))throw new EngineError('VALIDATION','Unknown policy field');
      for(const k of ['cache','adaptive','allowAIRepair'])if(typeof p[k]!=='boolean')throw new EngineError('VALIDATION','Invalid policy switch');
      for(const k of ['maxRequests','maxReportedTokens','maxCostUsd'])if(p[k]!==null&&(!Number.isFinite(p[k])||p[k]<=0||k!=='maxCostUsd'&&!Number.isInteger(p[k])))throw new EngineError('VALIDATION','Budgets must be positive or null');
      for(const [stage,assignment] of Object.entries({global:p.global,...object(p.stages)})){
        if(stage!=='global'&&!(stage in WORKFLOW_STAGES))throw new EngineError('VALIDATION','Unknown workflow stage');
        const a=object(assignment);if(Object.keys(a).some(k=>!['model','reasoning'].includes(k))||Object.values(a).some(x=>typeof x!=='string'||x.length>200||/[\r\n\0]/.test(x)))throw new EngineError('VALIDATION','Invalid model/reasoning assignment');
      }
    }
  }
  return structuredClone(v) as WorkflowSettings;
}
export function policyFor(settings:WorkflowSettings|undefined,provider:string):WorkflowPolicy {
  const p=settings?.providers[provider];return structuredClone(p?.profiles[p.active]??defaultPolicy(p?.active));
}
export function resolveAssignment(policy:WorkflowPolicy,stage:WorkflowStage,override:Assignment={},legacy?:string):Assignment {
  const stageDefault=policy.stages[stage]??{};
  return {model:override.model||stageDefault.model||policy.global.model||legacy,reasoning:override.reasoning??stageDefault.reasoning??policy.global.reasoning??'default'};
}
export function validateAssignment(a:Assignment,catalog:ModelInfo[],requireKnown=false){
  if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).some(k=>!['model','reasoning'].includes(k))||Object.values(a).some(v=>v!==undefined&&(typeof v!=='string'||v.length>200||/[\r\n\0]/.test(v))))throw new EngineError('VALIDATION','Invalid model override');
  const model=catalog.find(m=>m.id===a.model);
  if(a.model&&(requireKnown&&!model||model?.deprecated))throw new EngineError('MODEL_UNAVAILABLE','Selected exact model is unavailable. Refresh available models and explicitly choose another.');
  if(a.reasoning&&a.reasoning!=='default'&&(!model?.reasoning?.includes(a.reasoning)))throw new EngineError('VALIDATION','Selected model has no verified support for this reasoning effort');
}
export const sameWorkflow=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
