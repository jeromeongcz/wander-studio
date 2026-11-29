import { EngineError } from '../engine.ts';

type Waiting = { start: () => void; signal?: AbortSignal; cancel: () => void };

/** Share one heavy rendering slot across previews and exports on this server. */
export class RenderScheduler {
  private active = false;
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
          Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return work();
          }).then(resolve, reject).finally(() => {
            this.active = false;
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
    if (this.active) return;
    const pending = this.exports.shift() ?? this.previews.shift();
    if (!pending) return;
    pending.signal?.removeEventListener('abort', pending.cancel);
    this.active = true;
    pending.start();
  }
}
