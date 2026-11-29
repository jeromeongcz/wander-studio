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
    engine.db.exec(`CREATE TABLE IF NOT EXISTS ai_requests(id TEXT PRIMARY KEY,provider TEXT NOT NULL,model TEXT,reasoning TEXT,stage TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,status TEXT NOT NULL,usage_json TEXT,cost_usd REAL,duration_ms REAL,cpu_us REAL,rss_bytes REAL,error_code TEXT,cache_hit INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ai_response_cache(cache_key TEXT PRIMARY KEY,output TEXT NOT NULL,output_hash TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_benchmarks(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,spec_json TEXT NOT NULL,result_json TEXT);
      CREATE TABLE IF NOT EXISTS ai_feedback(request_id TEXT NOT NULL REFERENCES ai_requests(id),event TEXT NOT NULL,created_at TEXT NOT NULL);`);
    engine.db.prepare("UPDATE ai_requests SET status='interrupted',finished_at=? WHERE status='running'").run(new Date().toISOString());
  }
  status(){return {active:[...this.active.values()],recent:this.engine.db.prepare('SELECT * FROM ai_requests ORDER BY started_at DESC LIMIT 50').all().map((r:any)=>({...r,usage:r.usage_json?JSON.parse(r.usage_json):null,usage_json:undefined})),catalogs:Object.fromEntries(this.catalogs),budgetWindow:'UTC calendar day; reported token/cost thresholds, not a provider billing guarantee'};}
  feedback(id:string,event:string){if(!['approved','rejected','validation_failure','correction','retry'].includes(event))throw new EngineError('VALIDATION','Invalid feedback');this.engine.db.prepare('INSERT INTO ai_feedback VALUES (?,?,?)').run(id,event,new Date().toISOString());}
  wrap(provider:TextLLMProvider,stage:WorkflowStage='research',pinnedSettings=this.settings):TextLLMProvider {
    provider=(provider as any)[RAW]??provider;
    const configurationHash=this.configurationHash(provider.id),policy=policyFor(pinnedSettings,provider.id),catalog=structuredClone(this.catalogs.get(provider.id)??[]);
    const run=async(args:Parameters<TextLLMProvider['generateText']>[0])=>{
      const task=args.workflowStage??stage;
      const assignment=resolveAssignment(policy,task,args.workflowOverride, args.model);
      if(!catalog.length&&(policy.global.model||policy.stages[task]?.model||args.workflowOverride?.model)){
        if(!provider.listModels)throw new EngineError('MODEL_UNAVAILABLE','Model discovery is unavailable. Verify the configured model before generation.');
        const discovered=await provider.listModels();catalog.push(...discovered);this.catalogs.set(provider.id,discovered);
      }
      validateAssignment(assignment,catalog,!!(policy.global.model||policy.stages[task]?.model||args.workflowOverride?.model));
      args.signal?.throwIfAborted();
      const key=hash({configurationHash,provider:provider.id,model:assignment.model??null,reasoning:assignment.reasoning,stage:task,prompt:args.prompt,tools:args.tools??'',temperature:args.temperature??null,limit:args.maxOutputTokens??null});
      const cached=policy.cache&&!args.skipCache&&!args.tools?this.engine.db.prepare('SELECT * FROM ai_response_cache WHERE cache_key=?').get(key) as any:undefined;
      if(cached){if(hash(cached.output)!==cached.output_hash)throw new EngineError('CHECKPOINT_INVALID','Cached response failed integrity verification');args.onChunk?.(cached.output);return cached.output;}
      const day=new Date().toISOString().slice(0,10);
      const spent=this.engine.db.prepare('SELECT COUNT(*) AS calls,COALESCE(SUM(json_extract(usage_json,\'$.totalTokens\')),0) AS tokens,COALESCE(SUM(cost_usd),0) AS cost FROM ai_requests WHERE provider=? AND started_at>=?').get(provider.id,day) as any;
      if(policy.maxRequests!==null&&spent.calls>=policy.maxRequests||policy.maxReportedTokens!==null&&spent.tokens>=policy.maxReportedTokens||policy.maxCostUsd!==null&&spent.cost>=policy.maxCostUsd)throw new EngineError('AI_BUDGET','Daily AI budget reached; inspect usage or explicitly change the limit');
      if(policy.maxCostUsd!==null&&provider.kind!=='openrouter')throw new EngineError('AI_BUDGET','This adapter cannot enforce a monetary budget because actual cost is unavailable. Use a request limit.');
      const id=randomUUID(),start=performance.now(),cpu=process.cpuUsage(),started=new Date().toISOString();let usage:LLMTokenUsage|undefined;
      this.engine.db.prepare('INSERT INTO ai_requests(id,provider,model,reasoning,stage,started_at,status) VALUES (?,?,?,?,?,?,\'running\')').run(id,provider.id,assignment.model??null,assignment.reasoning??'default',task,started);
      this.active.set(id,{id,provider:provider.id,model:assignment.model??null,reasoning:assignment.reasoning,stage:task,startedAt:started});
      try{
        const output=await provider.generateText({...args,model:assignment.model,reasoning:assignment.reasoning,onUsage:u=>{usage=u;args.onUsage?.(u);}});
        args.signal?.throwIfAborted();
        if(policy.cache&&!args.tools&&output.length<=2_000_000)this.engine.db.prepare('INSERT OR REPLACE INTO ai_response_cache VALUES (?,?,?,?)').run(key,output,hash(output),new Date().toISOString());
        this.engine.db.prepare("UPDATE ai_requests SET status='succeeded' WHERE id=?").run(id);return output;
      }catch(e){this.engine.db.prepare("UPDATE ai_requests SET status='failed',error_code=? WHERE id=?").run((e as any).code??'PROVIDER_ERROR',id);throw e;}
      finally{const used=process.cpuUsage(cpu);this.engine.db.prepare('UPDATE ai_requests SET finished_at=?,usage_json=?,cost_usd=?,duration_ms=?,cpu_us=?,rss_bytes=? WHERE id=?').run(new Date().toISOString(),usage?JSON.stringify(usage):null,usage?.costUsd??null,performance.now()-start,used.user+used.system,process.memoryUsage().rss,id);this.active.delete(id);}
    };
    return {...provider,[RAW]:provider,workflowPolicy:policy,generateText:run} as TextLLMProvider;
  }
  async benchmark(provider:(id:string)=>TextLLMProvider,spec:any,signal?:AbortSignal){
    if(spec?.consent!==true||!Array.isArray(spec.candidates)||spec.candidates.length<2||spec.candidates.length>4||typeof spec.prompt!=='string'||spec.prompt.length>30000||!['still','layered','text'].includes(spec.kind))throw new EngineError('VALIDATION','Explicitly opt in with 2–4 candidates, an equivalent prompt and a representative fixture kind');
    const id=randomUUID();this.engine.db.prepare('INSERT INTO ai_benchmarks VALUES (?,?,?,NULL)').run(id,new Date().toISOString(),canonical(spec));
    const results=[];
    for(const candidate of spec.candidates){signal?.throwIfAborted();const start=performance.now();try{const p=this.wrap(provider(candidate.provider),'artwork');const output=await p.generateText({prompt:spec.prompt,workflowOverride:{model:candidate.model,reasoning:candidate.reasoning},workflowStage:spec.kind==='text'?'script':'artwork',skipCache:true,signal});results.push({...candidate,durationMs:performance.now()-start,output,approved:null,rubric:spec.rubric??null});}catch(e){results.push({...candidate,durationMs:performance.now()-start,error:(e as any).code??'PROVIDER_ERROR'});}}
    this.engine.db.prepare('UPDATE ai_benchmarks SET result_json=? WHERE id=?').run(canonical(results),id);return {id,results,notice:'Controlled prompt comparison; quality requires your rubric and approval. Process CPU/RSS measurements are shared-process samples.'};
  }
}
