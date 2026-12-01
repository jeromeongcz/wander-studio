import { configureRepairRecorder } from './local-repair.ts';
import { createHash,randomUUID } from 'node:crypto';
import { Engine,EngineError,canonical } from './engine.ts';
import { policyFor,resolveAssignment,validateAssignment,type Assignment,type ModelInfo,type WorkflowSettings,type WorkflowStage } from './workflow.ts';
import type { TextLLMProvider,LLMTokenUsage } from './providers/llm/types.ts';

const RAW=Symbol('raw-provider');
const hash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
export class AIRuntime {
  configurationHash:(id:string)=>string=()=>'';
  engine:Engine;settings:WorkflowSettings|undefined;
  catalogs=new Map<string,ModelInfo[]>();
  private active=new Map<string,unknown>();
  constructor(engine:Engine){this.engine=engine;
    engine.aiOutcome=(id,event,version)=>this.feedbackOutput(id.startsWith('asset:')?id:`artifact:${id}:${version}`,event);
    engine.db.exec('CREATE TABLE IF NOT EXISTS ai_local_repairs(id TEXT PRIMARY KEY,kind TEXT,changes_json TEXT,before_hash TEXT,after_hash TEXT,created_at TEXT)');
    configureRepairRecorder(e=>{engine.db.prepare('INSERT INTO ai_local_repairs VALUES (?,?,?,?,?,?)').run(randomUUID(),e.kind,JSON.stringify(e.changes),e.beforeHash,e.afterHash,new Date().toISOString());});
    engine.db.exec(`CREATE TABLE IF NOT EXISTS ai_requests(id TEXT PRIMARY KEY,provider TEXT NOT NULL,model TEXT,requested_model TEXT,reasoning TEXT,stage TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,status TEXT NOT NULL,usage_json TEXT,cost_usd REAL,duration_ms REAL,cpu_us REAL,rss_bytes REAL,error_code TEXT,cache_hit INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ai_response_cache(cache_key TEXT PRIMARY KEY,output TEXT NOT NULL,output_hash TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_benchmarks(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,spec_json TEXT NOT NULL,result_json TEXT);
      CREATE TABLE IF NOT EXISTS ai_output_requests(output_key TEXT NOT NULL,request_id TEXT NOT NULL REFERENCES ai_requests(id),PRIMARY KEY(output_key,request_id));
      CREATE TABLE IF NOT EXISTS ai_job_requests(job_id TEXT NOT NULL,request_id TEXT NOT NULL REFERENCES ai_requests(id),stage TEXT NOT NULL,PRIMARY KEY(job_id,request_id));
      CREATE TABLE IF NOT EXISTS ai_feedback(request_id TEXT NOT NULL REFERENCES ai_requests(id),event TEXT NOT NULL,created_at TEXT NOT NULL);`);
    engine.db.prepare("UPDATE ai_requests SET status='interrupted',finished_at=? WHERE status='running'").run(new Date().toISOString());
  }
  status(){return {active:[...this.active.values()],recent:this.engine.db.prepare('SELECT * FROM ai_requests ORDER BY started_at DESC LIMIT 50').all().map((r:any)=>({...r,usage:r.usage_json?JSON.parse(r.usage_json):null,usage_json:undefined,feedback:this.engine.db.prepare('SELECT event,COUNT(*) AS count FROM ai_feedback WHERE request_id=? GROUP BY event').all(r.id)})),catalogs:Object.fromEntries(this.catalogs),budgetWindow:'UTC calendar day; reported token/cost thresholds, not a provider billing guarantee'};}
  feedback(id:string,event:string){
    if(!['approved','rejected','validated','validation_failure','correction','retry'].includes(event))throw new EngineError('VALIDATION','Invalid feedback');
    if(['validated','validation_failure'].includes(event)&&(this.engine.db.prepare('SELECT status FROM ai_requests WHERE id=?').get(id) as any)?.status!=='succeeded')return;
    if(this.engine.db.prepare('SELECT 1 FROM ai_feedback WHERE request_id=? AND event=?').get(id,event))return;
    this.engine.db.prepare('INSERT INTO ai_feedback VALUES (?,?,?)').run(id,event,new Date().toISOString());
  }
  linkOutput(key:string,requests:string[]){for(const id of new Set(requests))this.engine.db.prepare('INSERT OR IGNORE INTO ai_output_requests VALUES (?,?)').run(key,id);}
  feedbackOutput(key:string,event:string){for(const row of this.engine.db.prepare("SELECT r.id FROM ai_requests r JOIN ai_output_requests o ON o.request_id=r.id WHERE o.output_key=? AND r.status='succeeded'").all(key) as {id:string}[])this.feedback(row.id,event);}
  recordJobRequest(job:string,id:string,stage:string){this.engine.db.prepare('INSERT OR IGNORE INTO ai_job_requests VALUES (?,?,?)').run(job,id,stage);}
  requestsForJob(job:string,prefix=''):string[]{return (this.engine.db.prepare(`WITH RECURSIVE lineage(id) AS (SELECT ? UNION SELECT j.retry_of FROM jobs j JOIN lineage l ON j.id=l.id WHERE j.retry_of IS NOT NULL) SELECT a.request_id,a.stage FROM ai_job_requests a JOIN lineage l ON a.job_id=l.id`).all(job) as {request_id:string;stage:string}[]).filter(r=>r.stage.startsWith(prefix)).map(r=>r.request_id);}
  wrap(provider:TextLLMProvider,stage:WorkflowStage='research',pinnedSettings=this.settings,forcedOverride?:Assignment):TextLLMProvider {
    provider=(provider as any)[RAW]??provider;
    const configurationHash=this.configurationHash(provider.id),policy=policyFor(pinnedSettings,provider.id),catalog=structuredClone(this.catalogs.get(provider.id)??[]);
    const run=async(args:Parameters<TextLLMProvider['generateText']>[0],visionImages?:readonly Uint8Array[])=>{
      const task=args.workflowStage??stage;
      const override = args.workflowOverride ?? forcedOverride;
      const strict = !!pinnedSettings?.providers[provider.id] || !!args.workflowOverride;
      const resolved = resolveAssignment(policy,task,override,args.model);
      // A blank or 'default' workflow effort inherits the step's effort (args). Only a one-off override of 'default' asks for the provider's own.
      // Vision adapters have no verified effort control, so under saved workflow settings they get an effort only when one is set there.
      const explicit = !!resolved.reasoning && resolved.reasoning !== 'default';
      const keep = !explicit && (override?.reasoning === 'default' || !!visionImages && !!pinnedSettings?.providers[provider.id]);
      const assignment = {...resolved, reasoning: explicit ? resolved.reasoning : keep ? 'default' : args.reasoning};
      if(strict&&!catalog.length&&(policy.global.model||policy.stages[task]?.model||override?.model)){
        if(!provider.listModels)throw new EngineError('MODEL_UNAVAILABLE','Model discovery is unavailable. Verify the configured model before generation.');
        const discovered=await provider.listModels();catalog.push(...discovered);this.catalogs.set(provider.id,discovered);
      }
      if (strict && (policy.global.model || policy.stages[task]?.model || override?.model || override?.reasoning)) validateAssignment(resolved,catalog,!!(policy.global.model||policy.stages[task]?.model||override?.model));
      if(visionImages&&assignment.reasoning&&assignment.reasoning!=='default')throw new EngineError('VALIDATION','This vision adapter has no verified reasoning control; use provider default');
      args.signal?.throwIfAborted();
      const key=hash({images:visionImages?.map(x=>hash(Buffer.from(x).toString('base64'))),configurationHash,provider:provider.id,model:assignment.model??null,reasoning:assignment.reasoning,stage:task,prompt:args.prompt,tools:args.tools??'',temperature:args.temperature??null,limit:args.maxOutputTokens??null});
      const cached=policy.cache&&!args.skipCache&&!args.tools?this.engine.db.prepare('SELECT * FROM ai_response_cache WHERE cache_key=?').get(key) as any:undefined;
      if(cached){if(hash(cached.output)!==cached.output_hash)throw new EngineError('CHECKPOINT_INVALID','Cached response failed integrity verification');args.onChunk?.(cached.output);return cached.output;}
      const day=new Date().toISOString().slice(0,10);
      const spent=this.engine.db.prepare('SELECT COUNT(*) AS calls,COALESCE(SUM(json_extract(usage_json,\'$.totalTokens\')),0) AS tokens,COALESCE(SUM(cost_usd),0) AS cost FROM ai_requests WHERE provider=? AND started_at>=?').get(provider.id,day) as any;
      if(policy.maxRequests!==null&&spent.calls>=policy.maxRequests||policy.maxReportedTokens!==null&&spent.tokens>=policy.maxReportedTokens||policy.maxCostUsd!==null&&spent.cost>=policy.maxCostUsd)throw new EngineError('AI_BUDGET','Daily AI budget reached; inspect usage or explicitly change the limit');
      if(policy.maxCostUsd!==null&&provider.kind!=='openrouter')throw new EngineError('AI_BUDGET','This adapter cannot enforce a monetary budget because actual cost is unavailable. Use a request limit.');
      const id=randomUUID(),start=performance.now(),cpu=process.cpuUsage(),started=new Date().toISOString();let usage:LLMTokenUsage|undefined;
      this.engine.db.prepare('INSERT INTO ai_requests(id,provider,requested_model,reasoning,stage,started_at,status) VALUES (?,?,?,?,?,?,\'running\')').run(id,provider.id,assignment.model??null,assignment.reasoning??'default',task,started);
      args.onRequest?.(id);
      this.active.set(id,{id,provider:provider.id,model:null,requestedModel:assignment.model??null,reasoning:assignment.reasoning,stage:task,startedAt:started});
      try{
        const invoke:TextLLMProvider['generateText']=visionImages?(a)=>provider.generateVision!({...a,images:visionImages}):provider.generateText.bind(provider);
        const output=await invoke({...args,model:assignment.model,reasoning:assignment.reasoning,onExecution:info=>{this.engine.db.prepare('UPDATE ai_requests SET model=?,reasoning=? WHERE id=?').run(info.model,info.reasoning??assignment.reasoning??'default',id);this.active.set(id,{id,provider:provider.id,model:info.model,reasoning:info.reasoning??assignment.reasoning,stage:task,startedAt:started});args.onExecution?.(info);},onUsage:u=>{usage={...u,...(u.totalTokens===undefined&&u.inputTokens!==undefined&&u.outputTokens!==undefined?{totalTokens:u.inputTokens+u.outputTokens}:{})};args.onUsage?.(usage);}});
        args.signal?.throwIfAborted();
        if(policy.cache&&!args.tools&&output.length<=2_000_000)this.engine.db.prepare('INSERT OR REPLACE INTO ai_response_cache VALUES (?,?,?,?)').run(key,output,hash(output),new Date().toISOString());
        this.engine.db.prepare("UPDATE ai_requests SET status='succeeded' WHERE id=?").run(id);return output;
      }catch(e){this.engine.db.prepare("UPDATE ai_requests SET status='failed',error_code=? WHERE id=?").run((e as any).code??'PROVIDER_ERROR',id);throw e;}
      finally{const used=process.cpuUsage(cpu);this.engine.db.prepare('UPDATE ai_requests SET finished_at=?,usage_json=?,cost_usd=?,duration_ms=?,cpu_us=?,rss_bytes=? WHERE id=?').run(new Date().toISOString(),usage?JSON.stringify(usage):null,usage?.costUsd??null,performance.now()-start,used.user+used.system,process.memoryUsage().rss,id);this.active.delete(id);}
    };
    return {...provider,[RAW]:provider,workflowPolicy:policy,reportFeedback:(id,event)=>this.feedback(id,event),generateText:run,generateVision:provider.generateVision?args=>run({...args,workflowStage:args.workflowStage??'inspection'},args.images):undefined} as TextLLMProvider;
  }
  async benchmark(provider:(id:string)=>TextLLMProvider,spec:any,signal?:AbortSignal){
    if(spec?.consent!==true||!Array.isArray(spec.candidates)||spec.candidates.length<2||spec.candidates.length>4||typeof spec.prompt!=='string'||spec.prompt.length>30000||!['still','layered','text'].includes(spec.kind))throw new EngineError('VALIDATION','Explicitly opt in with 2–4 candidates, an equivalent prompt and a representative fixture kind');
    const id=randomUUID();this.engine.db.prepare('INSERT INTO ai_benchmarks VALUES (?,?,?,NULL)').run(id,new Date().toISOString(),canonical(spec));
    const results=[];
    for(const candidate of spec.candidates){signal?.throwIfAborted();const start=performance.now();let requestId:string|undefined;try{const p=this.wrap(provider(candidate.provider),'artwork');const request={prompt:spec.prompt,workflowOverride:{model:candidate.model,reasoning:candidate.reasoning},workflowStage:(spec.kind==='text'?'script':'artwork') as WorkflowStage,skipCache:true,signal,onRequest:(id:string)=>{requestId=id;}};
      const images=spec.references?.map((ref:any)=>Buffer.from(ref.base64,'base64'));
      if(images?.length&&(spec.imageConsent!==true||images.length>2||images.some((b:Buffer)=>b.length>200*1024)||!p.generateVision))throw new EngineError('VALIDATION','Reference comparison requires image consent, up to two small images and a verified vision adapter');
      const output=images?.length?await p.generateVision!({...request,images}):await p.generateText(request);
      let validation:{valid:boolean;error?:string}={valid:true};
      if(spec.kind!=='text'){try{const {checkSvg}=await import('./research/sketch.ts');checkSvg(output,{w:1080,h:1920});}catch(e){validation={valid:false,error:(e as Error).message};if(requestId)this.feedback(requestId,'validation_failure');}}
      if(requestId&&validation.valid)this.feedback(requestId,'validated');
      results.push({...candidate,requestId,durationMs:performance.now()-start,output,validation,approved:null,rubric:spec.rubric??null});}catch(e){results.push({...candidate,durationMs:performance.now()-start,error:(e as any).code??'PROVIDER_ERROR'});}}
    this.engine.db.prepare('UPDATE ai_benchmarks SET result_json=? WHERE id=?').run(canonical(results),id);return {id,results,notice:'Controlled prompt comparison; quality requires your rubric and approval. Process CPU/RSS measurements are shared-process samples.'};
  }
}
