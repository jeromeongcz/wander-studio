import { setTimeout as delay } from 'node:timers/promises';
import { LLMProviderError } from './types.ts';
export function zeroPricing(pricing:unknown):boolean {
  if(!pricing||typeof pricing!=='object')return false;
  const p=pricing as Record<string,unknown>;
  return ['prompt','completion'].every(k=>p[k]!==undefined)&&Object.values(p).every(v=>(typeof v==='number'||typeof v==='string'&&v.trim()!=='')&&Number.isFinite(Number(v))&&Number(v)===0);
}
export function freeTextModel(m:any):boolean{return Boolean(m?.id&&zeroPricing(m.pricing)&&m.architecture?.input_modalities?.includes('text')&&m.architecture?.output_modalities?.includes('text')&&!m.architecture.output_modalities.some((x:string)=>x!=='text'));}
export async function verifyFreeRoute(f:typeof fetch,base:string,model:string,headers:Record<string,string>,signal?:AbortSignal){
  const response=await f(`${base}/models`,{headers,signal,cache:'no-store'});
  if(!response.ok)throw new LLMProviderError('FREE_ONLY','Could not verify current zero-cost pricing. Nothing was sent.');
  const json=await response.json() as any;
  if(!json.data?.some((m:any)=>m.id===model&&freeTextModel(m)))throw new LLMProviderError('FREE_ONLY','Selected model is not free, not text-compatible, or not in OpenRouter\'s current model list. Nothing was sent.');
  const endpoints=await f(`${base}/models/${model.split('/').map(encodeURIComponent).join('/')}/endpoints`,{headers,signal,cache:'no-store'});
  if(!endpoints.ok)throw new LLMProviderError('FREE_ONLY','Cannot verify zero-cost endpoints; no generation sent');
  const data=await endpoints.json() as any;
  const route=data.data?.endpoints?.find((e:any)=>typeof e.provider_name==='string'&&zeroPricing(e.pricing));
  if(!route)throw new LLMProviderError('FREE_ONLY','No verified zero-cost endpoint is available. Paid fallback is prohibited.');
  return {only:[route.provider_name],order:[route.provider_name],allow_fallbacks:false,require_parameters:true,max_price:{prompt:0,completion:0,request:0,image:0,audio:0}};
}
export async function freeRequest(f:typeof fetch,url:string,init:RequestInit,sleep?:(ms:number)=>Promise<void>):Promise<Response>{
  for(let attempt=0;attempt<3;attempt++){
    init.signal?.throwIfAborted();
    const res=await f(url,init);if(res.status!==429&&res.status!==503)return res;
    const value=res.headers.get('retry-after'), seconds=value===null?NaN:Number(value);
    const retryAfterMs=Number.isFinite(seconds)?seconds*1000:value?Date.parse(value)-Date.now():undefined;
    await res.body?.cancel();
    if(attempt===2)throw new LLMProviderError('RATE_LIMITED','OpenRouter is rate-limiting this free endpoint. Retry after cooldown; the app will not switch to a paid one.',{retryAfterMs});
    const wait=Math.min(15_000,retryAfterMs&&retryAfterMs>0?retryAfterMs:2000*(attempt+1));
    if(sleep)await sleep(wait);else await delay(wait,undefined,{signal:init.signal??undefined});
  }
  throw new LLMProviderError('RATE_LIMITED','Free endpoint rate limit');
}
