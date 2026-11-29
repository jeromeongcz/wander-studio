// Actual per-asset progress of a job, read from its saved checkpoints. Only jobs that save one checkpoint per asset
// report counts; for anything else (a single monolithic request) it returns null rather than inventing progress.
import type { StageCheckpoint } from './job-checkpoints.ts';

export interface AssetProgress { done: number; total: number; remaining: string[]; unit: 'pictures' }

export function assetProgress(kind: string, params: Record<string, unknown> | undefined, checkpoints: StageCheckpoint[]): AssetProgress | null {
  if (kind !== 'sketch_scenes') return null;
  const ids = Array.isArray(params?.sceneIds) ? (params!.sceneIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  if (!ids.length) return null;
  const finished = new Set(checkpoints.filter((c) => c.state === 'complete' && /^sketch:.+:attached$/.test(c.stage)).map((c) => c.stage.slice('sketch:'.length, -':attached'.length)));
  return { done: ids.filter((id) => finished.has(id)).length, total: ids.length, remaining: ids.filter((id) => !finished.has(id)), unit: 'pictures' };
}
