import {cacheIsLeased,withCacheCleanup} from './render/cache-leases.ts';
import {EngineError,type Engine} from './engine.ts';
import { readdir, rm, lstat } from 'node:fs/promises';
import { isInside } from './platform.ts';
import { join, resolve } from 'node:path';
import type { AppConfig } from './config.ts';

interface F {
  path: string;
  bytes: number;
  mtime: number;
  tmp: boolean;
}

const PRUNABLE = ['scene_clips', 'mix', 'effects', 'ass', 'preview', 'uploads'];

/** Scene clips, mixes and caption scripts are rebuildable, so pruning them only costs re-render time. Nothing outside cache/ is ever touched. */
export class CacheService {
  config: AppConfig;
  engine?:Engine;
  isBusy: () => boolean = () => false;
  limit: () => number | null = () => this.limits().cacheMaxBytes ?? null;
  async enforceLimit(ignoreBusy = false) {
    const max = this.limit();
    if (max === null) return { skipped: 'no limit set', removed_files: 0, freed_bytes: 0 };
    return this.prune({ maxBytes: max, ignoreBusy, preserveFresh: true });
  }
  limits:()=>{cacheMaxBytes?:number|null;cacheTtlDays?:number|null}=()=>({});
  constructor(config: AppConfig,engine?:Engine) {
    this.engine=engine;
    this.config = config;
  }
  private get dir() {
    return resolve(this.config.root, 'cache');
  }

  private async files(sub: string): Promise<F[]> {
    const base = join(this.dir, sub);
    if (!(await lstat(this.dir).catch(()=>null))?.isDirectory()||!(await lstat(base).catch(()=>null))?.isDirectory()) return [];
    const out: F[] = [];
    for (const e of await readdir(base, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      const p = join(base, e.name);
      const s = await lstat(p).catch(()=>null);if(!s?.isFile())continue;
      out.push({ path: p, bytes: s.size, mtime: s.mtimeMs, tmp: /(?:\.tmp(?:\.|$)|\.partial$)/.test(e.name) });
    }
    return out;
  }

  async stats() {
    const dirs = [];
    let total = 0;
    for (const d of PRUNABLE) {
      const f = await this.files(d);
      const bytes = f.reduce((n, x) => n + x.bytes, 0);
      total += bytes;
      dirs.push({ name: d, files: f.length, bytes });
    }
    return { total_bytes: total, dirs };
  }

  async prune(opts: { olderThanDays?: number; maxBytes?: number; ignoreBusy?: boolean; preserveFresh?: boolean } = {}) {
    if (!opts.ignoreBusy && this.isBusy()) return { skipped: 'a render is running; nothing was removed', removed_files: 0, freed_bytes: 0, remaining_bytes: (await this.stats()).total_bytes, protected_files: 0, limits: opts };
    const preserveFresh=opts.preserveFresh??opts.maxBytes!==0;
    const policy=this.limits();opts={olderThanDays:opts.olderThanDays??policy.cacheTtlDays??undefined,maxBytes:opts.maxBytes??policy.cacheMaxBytes??undefined};
    if(opts.olderThanDays!==undefined&&(!Number.isFinite(opts.olderThanDays)||opts.olderThanDays<0)||opts.maxBytes!==undefined&&(!Number.isSafeInteger(opts.maxBytes)||opts.maxBytes<0))throw new EngineError('VALIDATION','Cache age/size limits must be non-negative finite values');
    return withCacheCleanup(async()=>{
    const protectedPaths=new Set<string>();
    if(this.engine){const rows=this.engine.db.prepare("SELECT c.output_json FROM job_checkpoints c JOIN jobs j ON j.id=c.job_id WHERE c.state='complete' AND j.state!='succeeded' AND j.superseded_by IS NULL").all() as {output_json:string}[];
      for(const row of rows){try{const output=JSON.parse(row.output_json);if(Array.isArray(output.cacheFiles))for(const file of output.cacheFiles)if(typeof file==='string')protectedPaths.add(resolve(file));}catch{}}
    }
    const protectedFile=(f:F)=>(f.tmp&&Date.now()-f.mtime<=3_600_000)||(!!preserveFresh&&Date.now()-f.mtime<15*60_000)||cacheIsLeased(f.path)||protectedPaths.has(resolve(f.path))||f.path.endsWith('.verified.json')&&protectedPaths.has(resolve(f.path.slice(0,-14)));
    const cutoff = opts.olderThanDays !== undefined ? Date.now() - opts.olderThanDays * 86_400_000 : null;
    const all: F[] = [];
    for (const d of PRUNABLE) all.push(...(await this.files(d)));
    const doomed = new Set<F>();
    for (const f of all) {
      if(protectedFile(f))continue;
      if (f.tmp && Date.now() - f.mtime > 3_600_000) doomed.add(f); // abandoned partial output
      else if (cutoff !== null && f.mtime < cutoff) doomed.add(f);
    }
    if (opts.maxBytes !== undefined) {
      let size = all.filter((f) => !doomed.has(f)).reduce((n, f) => n + f.bytes, 0);
      for (const f of all.filter((x) => !doomed.has(x)&&!protectedFile(x)).sort((a, b) => a.mtime - b.mtime)) {
        if (size <= opts.maxBytes) break;
        doomed.add(f);
        size -= f.bytes;
      }
    }
    let freed = 0,removed=0;
    for (const f of doomed) {
      if (!isInside(this.dir, f.path)||protectedFile(f)) continue; // defence in depth
      await rm(f.path, { force: true });
      freed += f.bytes;removed++;
    }
    return { removed_files:removed,freed_bytes:freed,remaining_bytes:Math.max(0,all.reduce((n,f)=>n+f.bytes,0)-freed),protected_files:all.filter(protectedFile).length,limits:opts };
    });
  }
}
