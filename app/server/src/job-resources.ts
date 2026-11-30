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
export async function requireJobResources(root: string, limits?: JobResourceLimits) {
  await mkdir(root, { recursive: true });
  const disk = await statfs(root);
  assertJobResources({ freeDiskBytes: Number(disk.bavail) * Number(disk.bsize), freeMemoryBytes: freemem(), cpuLoad: loadavg()[0]/Math.max(1,cpus().length), processRssBytes: process.memoryUsage().rss }, limits);
}
