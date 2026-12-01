import { execFile } from 'node:child_process';
import { mkdir, statfs } from 'node:fs/promises';
import { freemem, loadavg, cpus } from 'node:os';
import { EngineError } from './engine.ts';

export interface JobResourceLimits { minFreeDiskBytes?: number; minFreeMemoryBytes?: number; maxCpuLoad?: number | null; maxProcessRssBytes?: number | null }
export function assertJobResources(snapshot: { freeDiskBytes: number; freeMemoryBytes: number; cpuLoad?: number; processRssBytes?: number }, limits: JobResourceLimits = {}) {
  const disk = limits.minFreeDiskBytes ?? 256 * 1024 ** 2;
  const memory = limits.minFreeMemoryBytes ?? 128 * 1024 ** 2;
  if (![disk, memory].every((n) => Number.isFinite(n) && n >= 0)) throw new EngineError('VALIDATION', 'Resource limits must be finite non-negative bytes');
  for (const value of [limits.maxCpuLoad, limits.maxProcessRssBytes]) if(value!=null&&(!Number.isFinite(value)||value<0)) throw new EngineError('VALIDATION','Resource caps must be finite non-negative numbers');
  if ((limits.maxCpuLoad!=null && (snapshot.cpuLoad??0)>limits.maxCpuLoad) || (limits.maxProcessRssBytes!=null && (snapshot.processRssBytes??0)>limits.maxProcessRssBytes)) throw new EngineError('RESOURCE_LIMIT','CPU load or process memory exceeds render admission limits',snapshot);
  if (!Number.isFinite(snapshot.freeDiskBytes) || snapshot.freeDiskBytes < disk || !Number.isFinite(snapshot.freeMemoryBytes) || snapshot.freeMemoryBytes < memory) {
    throw new EngineError('RESOURCE_LIMIT', 'Not enough free disk space or memory to start this job. Free resources and explicitly retry.', { ...snapshot, minimumDiskBytes: disk, minimumMemoryBytes: memory });
  }
}
/** Memory macOS can hand to a new process, from `vm_stat`: free pages plus the cached ones it gives up on demand. Null if unreadable. */
export function parseVmStat(text: string): number | null {
  const page = Number(text.match(/page size of (\d+) bytes/)?.[1]);
  const counts = ['free', 'inactive', 'speculative', 'purgeable'].map((name) => Number(text.match(new RegExp(`Pages ${name}:\\s+(\\d+)`))?.[1]));
  return page > 0 && counts.every(Number.isFinite) ? counts.reduce((sum, n) => sum + n, 0) * page : null;
}
// `os.freemem()` on macOS counts only untouched pages, which is normally near zero on a healthy machine, so it cannot gate jobs there.
async function availableMemory(): Promise<number> {
  if (process.platform !== 'darwin') return freemem();
  const text = await new Promise<string>((done) => execFile('/usr/bin/vm_stat', { timeout: 5000 }, (error, stdout) => done(error ? '' : stdout)));
  return parseVmStat(text) ?? freemem();
}
export async function requireJobResources(root: string, limits?: JobResourceLimits) {
  await mkdir(root, { recursive: true });
  const disk = await statfs(root);
  assertJobResources({ freeDiskBytes: Number(disk.bavail) * Number(disk.bsize), freeMemoryBytes: await availableMemory(), cpuLoad: loadavg()[0]/Math.max(1,cpus().length), processRssBytes: process.memoryUsage().rss }, limits);
}
