import { mkdir, statfs } from 'node:fs/promises';
import { freemem } from 'node:os';
import { EngineError } from './engine.ts';

export interface JobResourceLimits { minFreeDiskBytes?: number; minFreeMemoryBytes?: number }
export function assertJobResources(snapshot: { freeDiskBytes: number; freeMemoryBytes: number }, limits: JobResourceLimits = {}) {
  const disk = limits.minFreeDiskBytes ?? 256 * 1024 ** 2;
  const memory = limits.minFreeMemoryBytes ?? 128 * 1024 ** 2;
  if (![disk, memory].every((n) => Number.isFinite(n) && n >= 0)) throw new EngineError('VALIDATION', 'Resource limits must be finite non-negative bytes');
  if (!Number.isFinite(snapshot.freeDiskBytes) || snapshot.freeDiskBytes < disk || !Number.isFinite(snapshot.freeMemoryBytes) || snapshot.freeMemoryBytes < memory) {
    throw new EngineError('RESOURCE_LIMIT', 'Not enough free disk space or memory to start this job. Free resources and explicitly retry.', { ...snapshot, minimumDiskBytes: disk, minimumMemoryBytes: memory });
  }
}
export async function requireJobResources(root: string, limits?: JobResourceLimits) {
  await mkdir(root, { recursive: true });
  const disk = await statfs(root);
  assertJobResources({ freeDiskBytes: Number(disk.bavail) * Number(disk.bsize), freeMemoryBytes: freemem() }, limits);
}
