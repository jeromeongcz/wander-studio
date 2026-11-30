import { EngineError } from './engine.ts';
import { requireHealthy } from './preflight.ts';
import type { JobHandler } from './jobs.ts';
import type { Studio } from './services.ts';

/** What each background job kind does. The runner (jobs.ts) owns queueing, cancellation and recovery; this maps a kind to its work. */
export function jobHandlers(studio: Studio): Record<string, JobHandler> {
  const guard = (ctx: { signal: AbortSignal }) => {
    if (ctx.signal.aborted) throw new EngineError('CANCELLED', 'Cancelled');
  };
  return {
    ai_correct_motion: async (ctx) => studio.animation.runAiCorrection(ctx),
    qc_render: async (ctx) => {
      const renderId = String(ctx.params.renderId ?? '');
      ctx.progress(0.05, 'Measuring the finished video (blank and frozen frames, silence, loudness, size)');
      const report = await studio.render.qc(renderId, ctx.signal);
      guard(ctx);
      studio.render.saveQc(renderId, report, ctx.job.id);
      return { passed: report.passed, findings: report.findings.length };
    },
    render_composition: async (ctx) => {
      await requireHealthy(studio.config, { fontsOk: undefined });
      const others = (studio.engine.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'running' AND id != ? AND kind IN ('render_composition','batch_render','qc_render','animated_svg_render')").get(ctx.job.id) as { n: number }).n;
      if (!others) await studio.cache.enforceLimit(true).catch(() => undefined); // keep the cache within its limit before writing more, never while another render runs
      ctx.log(`Rendering ${ctx.params.compositionId}`);
      try { return await studio.renderComposition(ctx.params.compositionId, ctx.params.variants ?? ['captioned', 'clean'], { reopen: ctx.params.reopen === true, signal: ctx.signal, onProgress: ctx.progress, checkpoint: ctx.checkpoint, pausePoint: ctx.pausePoint }); } finally { await studio.cache.prune().catch(() => {}); }
    },
    batch_render: async (ctx) => {
      await requireHealthy(studio.config);
      const targets = JSON.parse(studio.jobs.queue.get(ctx.job.id).targets_json) as { id:string }[];
      const comps = targets.map(t=>studio.engine.get(t.id));
      const items: { id: string; label: string; ok: boolean; error?: { code: string; message: string } }[] = [];
      for (const [i, c] of comps.entries()) {
        guard(ctx);
        ctx.progress(i / Math.max(1, comps.length), `Rendering ${c.label}`);
        try {
          await studio.renderComposition(c.id, ctx.params.variants ?? ['captioned', 'clean'], { reopen: ctx.params.reopen === true, signal: ctx.signal, checkpoint: ctx.checkpoint, pausePoint: ctx.pausePoint });
          items.push({ id: c.id, label: c.label, ok: true });
          ctx.log(`${c.label}: rendered`);
        } catch (e) {
          if (['CANCELLED','PAUSED','STALE_CHECKPOINT','CHECKPOINT_INVALID'].includes((e as EngineError).code)) throw e;
          const err = e as EngineError;
          items.push({ id: c.id, label: c.label, ok: false, error: { code: err.code ?? 'INTERNAL', message: err.message } });
          ctx.log(`${c.label}: ${err.message}`, 'error');
        }
      }
      const failed = items.filter((x) => !x.ok);
      if (failed.length) throw new EngineError('BATCH_PARTIAL', `${failed.length} of ${items.length} renders failed; the others finished`, items);
      return { items, note: comps.length ? undefined : 'No approved compositions to render' };
    },
    research_topics: async (ctx) => studio.research.run(ctx.params.batchId, ctx),
    sketch_scenes: async (ctx) => studio.sketches.run(ctx),
    draft_direction: async (ctx) => studio.directionWriter.run(ctx),
    creative_plan: async (ctx) => studio.creative.run(ctx),
    animated_svg_generate: async (ctx) => studio.animation.generate(ctx),
    animated_svg_render: async (ctx) => studio.animation.render(ctx),
    align_captions: async (ctx) => {
      guard(ctx);
      ctx.progress(0.1, 'Matching the script words to the narration');
      return studio.alignCaptions(ctx.params.captionId, { method: ctx.params.method, reopen: ctx.params.reopen === true });
    },
    synthesize_narration: async (ctx) => {
      guard(ctx);
      return studio.synthesizeNarration(ctx.params.audioId, { voice: ctx.params.voice, sectionIds: ctx.params.sectionIds, reopen: ctx.params.reopen === true, signal: ctx.signal, onProgress: ctx.progress });
    },
  };
}
