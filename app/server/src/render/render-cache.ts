import { mkdir, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256File } from '../media.ts';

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

  // one build per cache key at a time: a second request for the same output waits for the first and reuses it (REN-01)
  private inflight = new Map<string, Promise<{ path: string; cached: boolean; hash: string }>>();

  async ensure(path: string, build: (temporary: string) => Promise<void>, signal?: AbortSignal): Promise<{ path: string; cached: boolean; hash: string }> {
    for (;;) {
      signal?.throwIfAborted();
      const running = this.inflight.get(path);
      if (!running) break;
      try {
        const done = await running;
        return { ...done, cached: true };
      } catch (e) {
        // the other request failed or was cancelled. If this one was not cancelled it takes over; a real failure of the build is not hidden.
        const code = (e as { code?: string; name?: string }).code ?? (e as Error).name;
        if (code !== 'CANCELLED' && code !== 'AbortError') throw e;
      }
    }
    const mine = this.build(path, build, signal);
    this.inflight.set(path, mine);
    try { return await mine; } finally { if (this.inflight.get(path) === mine) this.inflight.delete(path); }
  }

  private async build(path: string, build: (temporary: string) => Promise<void>, signal?: AbortSignal) {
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
    try {
      await build(output);
      const fingerprint = await this.fingerprint(output);
      await writeFile(metadata, JSON.stringify(fingerprint), { flag: 'wx' });
      signal?.throwIfAborted();
      await rename(output, path);
      await rename(metadata, manifest);
      return { path, cached: false, hash: fingerprint.hash };
    } finally {
      await Promise.all([rm(output, { force: true }), rm(metadata, { force: true })]);
      this.digests.delete(output);
    }
  }
}
