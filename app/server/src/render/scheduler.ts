import {leaseCache,waitForCacheCleanup} from './cache-leases.ts';
import { EngineError } from '../engine.ts';

type Waiting = { start: () => void; signal?: AbortSignal; cancel: () => void };

/** Share one heavy rendering slot across previews and exports on this server. */
export class RenderScheduler {
  private active = 0;
  private concurrency=1;
  private leaseRoot?:string;
  constructor(options:{concurrency?:number;leaseRoot?:string}={}){this.leaseRoot=options.leaseRoot;this.configure(options.concurrency??1);}
  configure(concurrency:number){if(!Number.isInteger(concurrency)||concurrency<1||concurrency>4)throw new EngineError('VALIDATION','Render concurrency must be 1–4');this.concurrency=concurrency;this.next();}
  private exports: Waiting[] = [];
  private previews: Waiting[] = [];

  run<T>(kind: 'export' | 'preview', work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (kind === 'preview' && this.previews.length >= 12) return Promise.reject(new EngineError('BUSY', 'Preview queue is full. Try again shortly.'));
    return new Promise((resolve, reject) => {
      const line = kind === 'export' ? this.exports : this.previews;
      const ticket: Waiting = {
        signal,
        cancel: () => {
          const index = line.indexOf(ticket);
          if (index !== -1) line.splice(index, 1);
          reject(signal?.reason);
        },
        start: () => {
          const release=leaseCache(this.leaseRoot?[this.leaseRoot]:[]);
          Promise.resolve().then(async () => {
            await waitForCacheCleanup();
            signal?.throwIfAborted();
            return work();
          }).then(resolve, reject).finally(() => {
            release();this.active--;
            this.next();
          });
        },
      };
      line.push(ticket);
      signal?.addEventListener('abort', ticket.cancel, { once: true });
      this.next();
    });
  }

  private next() {
    while(this.active<this.concurrency){
      const pending=this.exports.shift()??this.previews.shift();if(!pending)return;
      pending.signal?.removeEventListener('abort',pending.cancel);this.active++;pending.start();
    }
  }
}
