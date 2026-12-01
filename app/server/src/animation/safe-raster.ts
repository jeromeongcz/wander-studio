// Every SVG the app turns into pixels goes through here. Rasterizing happens in a helper process, so a crash of the
// native renderer is an ordinary error. For the crash seen in real artwork (a faded group moved by a fractional amount
// around filtered shapes, resvg geom.rs), only that frame is drawn again with its moves rounded to whole units.
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ResvgRenderOptions } from '@resvg/resvg-js';
import { EngineError } from '../engine.ts';

export interface Raster { png: Buffer; width: number; height: number; pixels?: Buffer }
interface Reply extends Raster { id: number; error?: string }

const WORKER = fileURLToPath(new URL('./raster-worker.mjs', import.meta.url));
class Crashed extends Error {}
let helper: ChildProcess | undefined;
let queue: Promise<unknown> = Promise.resolve();
let sequence = 0;

function start(): ChildProcess {
  // the native panic text is discarded: the caller gets an ordinary error instead. No debugger or loader flags are passed on
  const child = fork(WORKER, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
  child.once('exit', () => { if (helper === child) helper = undefined; });
  return child;
}

function draw(svg: string | Buffer, options: ResvgRenderOptions | undefined, pixels: boolean, signal?: AbortSignal): Promise<Raster> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new EngineError('CANCELLED', 'Drawing cancelled.'));
    const child = (helper ??= start());
    const id = ++sequence;
    const done = (settle: () => void) => {
      child.off('message', message); child.off('exit', exit); child.off('error', exit); signal?.removeEventListener('abort', abort);
      // an idle helper must not keep the app (or a test run) alive
      child.unref(); child.channel?.unref();
      settle();
    };
    const message = (reply: Reply) => {
      if (reply.id !== id) return;
      done(() => (reply.error ? reject(new Error(reply.error))
        : resolve({ png: Buffer.from(reply.png), width: reply.width, height: reply.height, ...(reply.pixels ? { pixels: Buffer.from(reply.pixels) } : {}) })));
    };
    const exit = () => { if (helper === child) helper = undefined; done(() => reject(new Crashed('The SVG renderer stopped while drawing.'))); };
    const abort = () => { if (helper === child) helper = undefined; child.kill('SIGKILL'); done(() => reject(new EngineError('CANCELLED', 'Drawing cancelled.'))); };
    child.ref(); child.channel?.ref();
    child.on('message', message); child.once('exit', exit); child.once('error', exit);
    signal?.addEventListener('abort', abort, { once: true });
    child.send({ id, svg, options, pixels }, (error) => { if (error) exit(); });
  });
}

/**
 * The same drawing with every move rounded to whole drawing units (at most half a unit of difference). The renderer's
 * layer arithmetic that fails on a fractional offset succeeds on a whole one. Returns null when nothing would change.
 */
export function steadyFrame(svg: string): string | null {
  const out = svg.replace(/translate\(\s*(-?[\d.]+(?:e-?\d+)?)(?:[\s,]+(-?[\d.]+(?:e-?\d+)?))?\s*\)/g, (_m, x: string, y?: string) => `translate(${Math.round(Number(x))}${y === undefined ? '' : ` ${Math.round(Number(y))}`})`);
  return out === svg ? null : out;
}

/** Rasterize one drawing, one at a time. A renderer crash becomes an `ANIMATION_FRAME` error. */
export function rasterizeSvg(svg: string | Buffer, settings: { options?: ResvgRenderOptions; pixels?: boolean; signal?: AbortSignal } = {}): Promise<Raster> {
  const { options, pixels = false, signal } = settings;
  const run = queue.then(async () => {
    try {
      return await draw(svg, options, pixels, signal);
    } catch (error) {
      if (!(error instanceof Crashed)) throw error;
      const steadied = steadyFrame(String(svg));
      if (steadied) {
        try { return await draw(steadied, options, pixels, signal); } catch (again) { if (!(again instanceof Crashed)) throw again; }
      }
      throw new EngineError('ANIMATION_FRAME', 'The built-in SVG renderer cannot draw this frame (it stopped on it). The app kept running. Render with Chromium instead (set WANDER_CHROMIUM to an installed Chrome), or change the layer that is moving at this moment.');
    }
  });
  queue = run.catch(() => {});
  return run;
}
