import {resolve} from 'node:path';
import {leaseCache,waitForCacheCleanup} from './cache-leases.ts';
import { mkdir, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256File } from '../media.ts';

type Result={path:string;cached:boolean;hash:string};
type Flight={controller:AbortController;consumers:number;ownerSignal?:AbortSignal;promise:Promise<Result>};
const flights=new Map<string,Flight>();
function observe<T>(promise:Promise<T>,signal?:AbortSignal,onLeave=()=>{}):Promise<T>{return new Promise((resolve,reject)=>{let done=false;const finish=(fn:()=>void)=>{if(done)return;done=true;signal?.removeEventListener('abort',abort);onLeave();fn();};const abort=()=>finish(()=>reject(signal?.reason));if(signal?.aborted){abort();return;}signal?.addEventListener('abort',abort,{once:true});promise.then(value=>finish(()=>resolve(value)),error=>finish(()=>reject(error)));});}

type Fingerprint = { size: number; hash: string };

/** Local, rebuildable outputs. Trust neither a partial write nor an existing filename. */
export class RenderCache {
  private digests = new Map<string, { stamp: string; fingerprint: Fingerprint }>();

  async fingerprint(path: string): Promise<Fingerprint> {
    const read = async () => {
      const entry = await lstat(path, { bigint: true });
      if (!entry.isFile() || entry.size === 0n) throw new Error('Expected a nonempty regular file');
      return { size: Number(entry.size), stamp: [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(':') };
    };
    const before = await read();
    const cached = this.digests.get(path);
    if (cached?.stamp === before.stamp) return cached.fingerprint;
    const hash = await sha256File(path);
    if ((await read()).stamp !== before.stamp) throw new Error('File changed during verification');
    const fingerprint = { size: before.size, hash };
    if (this.digests.size >= 256) this.digests.delete(this.digests.keys().next().value!);
    this.digests.set(path, { stamp: before.stamp, fingerprint });
    return fingerprint;
  }

  async ensure(path:string,build:(temporary:string,sharedSignal?:AbortSignal)=>Promise<void>,signal?:AbortSignal):Promise<Result>{
    signal?.throwIfAborted();path=resolve(path);
    let flight=flights.get(path);
    if(flight?.controller.signal.aborted){await observe(flight.promise.catch(()=>undefined),signal);return this.ensure(path,build,signal);}
    const follower = !!flight;
    if(!flight){
      const next:Flight={controller:new AbortController(),consumers:0,ownerSignal:signal,promise:null as never};
      next.promise=Promise.resolve().then(()=>this.publish(path,build,next.controller.signal)).finally(()=>{if(flights.get(path)===next)flights.delete(path);});
      flights.set(path,next);flight=next;
    }
    const joined=flight;joined.consumers++;
    try {
      const result = await observe(joined.promise,signal,()=>{joined.consumers--;if(joined.consumers===0)joined.controller.abort(new Error('All render-cache consumers cancelled'));});
      return follower && !joined.ownerSignal?.aborted ? { ...result, cached: true } : result;
    } catch (error) {
      // Older callers can close over their own signal instead of using the shared one. If the
      // owner's cancellation stopped that build, wait for its cleanup then let a live caller rebuild.
      const cancelled = error === joined.ownerSignal?.reason || (error as Error)?.name === 'AbortError' || (error as {code?:string})?.code === 'CANCELLED';
      if (follower && !signal?.aborted && joined.ownerSignal?.aborted && cancelled) return this.ensure(path,build,signal);
      throw error;
    }
  }

  private async publish(path:string,build:(temporary:string,sharedSignal?:AbortSignal)=>Promise<void>,signal:AbortSignal):Promise<Result>{
    const release=leaseCache([path,path+'.verified.json']);
    try{await waitForCacheCleanup();return await this.publishUnlocked(path,build,signal);}finally{release();}
  }
  private async publishUnlocked(path:string,build:(temporary:string,sharedSignal?:AbortSignal)=>Promise<void>,signal:AbortSignal):Promise<Result>{
    signal?.throwIfAborted();
    const manifest = path + '.verified.json';
    try {
      const expected = JSON.parse(await readFile(manifest, 'utf8')) as Fingerprint;
      const received = await this.fingerprint(path);
      if (expected.size === received.size && expected.hash === received.hash) return { path, cached: true, hash: received.hash };
    } catch {
      // Missing, corrupt and interrupted cache writes are all misses.
    }
    signal?.throwIfAborted();
    await mkdir(dirname(path), { recursive: true });
    const token = randomUUID();
    const output = `${path}.${token}.tmp${extname(path)}`;
    const metadata = `${manifest}.${token}.tmp.json`;
    const release=leaseCache([path,manifest,output,metadata]);
    try {
      await build(output,signal);
      const fingerprint = await this.fingerprint(output);
      await writeFile(metadata, JSON.stringify(fingerprint), { flag: 'wx' });
      signal?.throwIfAborted();
      await rename(output, path);
      await rename(metadata, manifest);
      return { path, cached: false, hash: fingerprint.hash };
    } finally {
      await Promise.all([rm(output, { force: true }), rm(metadata, { force: true })]);
      this.digests.delete(output);release();
    }
  }
}
