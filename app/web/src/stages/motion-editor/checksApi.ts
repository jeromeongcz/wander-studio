import { api } from '../../api';
import type { EditorOp } from '../../../../shared/src/motion-ops';
import type { SubjectSample } from '../../../../shared/src/motion-camera';

export type Status = 'passed' | 'info' | 'warning' | 'error' | 'na';
export interface Check { id: string; category: string; status: Status; message: string; target?: string; property?: string; time?: number; fixes?: string[]; unavailable?: string }
export interface Visibility {
  target: string; rating: string; travel_percent: number; travel_own_percent: number; own_travel_percent: number; rotation_degrees: number; size_change_percent: number; opacity_change_percent: number;
  peak_travel_percent_per_second: number; peak_degrees_per_second: number; on_screen_percent: number; moving_percent: number; samples: number; unmeasured: number; note?: string;
}
export interface ChecksReport {
  revision: string; checks: Check[]; visibility: Visibility[]; overall: string; range: { from: number; to: number };
  thresholds: Record<string, number | number[]>; sample_fps: number; subjects: { target: string; samples: SubjectSample[] }[];
}
export const STATUS_LABEL: Record<Status, string> = { error: 'Error', warning: 'Warning', info: 'Information', passed: 'Passed', na: 'Not applicable' };

export const fetchChecks = (path: string, body: { revision: string; ops?: EditorOp[]; targets?: string[]; from?: number; to?: number }, signal?: AbortSignal) =>
  api.post<ChecksReport>(`${path}/motion/checks`, body, signal ? { signal } : undefined);

export const summary = (report: ChecksReport) => (['error', 'warning', 'info'] as const)
  .map((s) => `${report.checks.filter((c) => c.status === s).length} ${STATUS_LABEL[s].toLowerCase()}`).join(', ');

/** The boxes of several subjects merged moment by moment. */
export function mergedSamples(report: ChecksReport): SubjectSample[] {
  const at = new Map<number, SubjectSample['box']>();
  for (const subject of report.subjects) for (const s of subject.samples) {
    const old = at.get(s.time);
    at.set(s.time, old ? { x0: Math.min(old.x0, s.box.x0), y0: Math.min(old.y0, s.box.y0), x1: Math.max(old.x1, s.box.x1), y1: Math.max(old.y1, s.box.y1) } : s.box);
  }
  return [...at].sort((a, b) => a[0] - b[0]).map(([time, box]) => ({ time, box }));
}
