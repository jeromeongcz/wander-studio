import {resolve,sep} from 'node:path';
const leases=new Map<string,number>();
/** Process-wide: cache instances and cleanup share the same active-file/root leases. */
export function leaseCache(paths:string[]){const keys=[...new Set(paths.map(p=>resolve(p)))];for(const key of keys)leases.set(key,(leases.get(key)??0)+1);let released=false;return ()=>{if(released)return;released=true;for(const key of keys){const count=(leases.get(key)??1)-1;if(count)leases.set(key,count);else leases.delete(key);}};}
export function cacheIsLeased(path:string){const full=resolve(path);return [...leases.keys()].some(key=>full===key||full.startsWith(key+sep));}
let cleanup:Promise<unknown>=Promise.resolve();
export function withCacheCleanup<T>(work:()=>Promise<T>):Promise<T>{const task=cleanup.then(work,work);cleanup=task.catch(()=>{});return task;}
export async function waitForCacheCleanup(){await cleanup;}
