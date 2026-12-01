import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { curveProgress, easeProgress } from '../../../../shared/src/motion-eval';
import type { Curve } from '../../../../shared/src/motion-eval';

export const CURVE_PRESETS: Record<string, Curve> = {
  'Ease in and out': [0.42, 0, 0.58, 1], 'Slow start': [0.55, 0, 1, 0.45], 'Slow finish': [0, 0.55, 0.45, 1],
  Snappy: [0.2, 0.9, 0.2, 1], Overshoot: [0.34, 1.4, 0.64, 1], Anticipate: [0.36, -0.4, 0.66, 1],
};
const W = 160, H = 120, PAD = 28;
const x = (v: number) => PAD / 2 + v * (W - PAD);
const y = (v: number) => H - PAD - v * (H - 2 * PAD);
const r2 = (v: number) => Math.round(v * 100) / 100;

/** The timing into a keyframe: the named easing drawn as a curve, or two handles to shape one. One drag saves once. */
export function CurveEditor({ curve, ease, onCommit }: { curve?: Curve; ease?: string; onCommit: (curve: Curve) => void }) {
  const [draft, setDraft] = useState<Curve>();
  const live = useRef<Curve | undefined>(undefined);
  const box = useRef<SVGSVGElement>(null);
  const shown = draft ?? curve;
  const handles = shown ?? [0.33, 0.33, 0.66, 0.66];
  const line = Array.from({ length: 41 }, (_, i) => {
    const t = i / 40;
    const v = shown ? curveProgress(shown, t) : ease === 'step' ? (t < 1 ? 0 : 1) : easeProgress(ease, t);
    return `${x(t)},${y(v)}`;
  }).join(' ');
  const set = (next: Curve) => { live.current = next; setDraft(next); };
  const moved = (index: 0 | 1, px: number, py: number): Curve => {
    const next = [...(live.current ?? handles)] as Curve;
    next[index * 2] = r2(Math.min(1, Math.max(0, px)));
    next[index * 2 + 1] = r2(Math.min(2, Math.max(-1, py)));
    return next;
  };
  const done = () => { const next = live.current; live.current = undefined; setDraft(undefined); if (next) onCommit(next); };
  const handle = (index: 0 | 1) => ({
    onPointerDown: (e: ReactPointerEvent) => { e.preventDefault(); (e.currentTarget as Element).setPointerCapture(e.pointerId); },
    onPointerMove: (e: ReactPointerEvent) => {
      if (!(e.currentTarget as Element).hasPointerCapture(e.pointerId)) return;
      const r = box.current!.getBoundingClientRect(), sx = ((e.clientX - r.left) / r.width) * W, sy = ((e.clientY - r.top) / r.height) * H;
      set(moved(index, (sx - PAD / 2) / (W - PAD), (H - PAD - sy) / (H - 2 * PAD)));
    },
    onPointerUp: done,
    onPointerCancel: () => { live.current = undefined; setDraft(undefined); },
  });
  return <div className="me-curve">
    <svg ref={box} viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Timing curve">
      <rect x={x(0)} y={y(1)} width={x(1) - x(0)} height={y(0) - y(1)} />
      <polyline points={line} />
      {([0, 1] as const).map((i) => <g key={i}>
        <line x1={x(i)} y1={y(i)} x2={x(handles[i * 2])} y2={y(handles[i * 2 + 1])} />
        <circle cx={x(handles[i * 2])} cy={y(handles[i * 2 + 1])} r={6} tabIndex={0} role="slider" aria-label={`Curve handle ${i + 1}`} aria-valuemin={-1} aria-valuemax={2} aria-valuenow={handles[i * 2 + 1]}
          aria-valuetext={`${handles[i * 2]}, ${handles[i * 2 + 1]}`} {...handle(i)}
          onKeyDown={(e) => {
            const d = e.key === 'ArrowLeft' ? [-0.05, 0] : e.key === 'ArrowRight' ? [0.05, 0] : e.key === 'ArrowUp' ? [0, 0.05] : e.key === 'ArrowDown' ? [0, -0.05] : null;
            if (!d) return;
            e.preventDefault(); e.stopPropagation();
            onCommit(moved(i, handles[i * 2] + d[0], handles[i * 2 + 1] + d[1]));
          }} />
      </g>)}
    </svg>
    <label className="me-field"><span>Curve preset</span>
      <select value="" onChange={(e) => { const c = CURVE_PRESETS[e.target.value]; if (c) onCommit(c); }}>
        <option value="">{curve ? 'Custom curve' : 'Choose a curve…'}</option>
        {Object.keys(CURVE_PRESETS).map((name) => <option key={name}>{name}</option>)}
      </select>
    </label>
  </div>;
}
