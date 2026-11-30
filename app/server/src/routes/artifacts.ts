import { EngineError } from '../engine.ts';
import { validateDirectionShape, effectiveProfile, sceneSummary, deriveRequirements, planFingerprint, planReviewed } from '../studios/animation-direction.ts';
import { diffJson } from '../json-diff.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface ArtifactsContext { studio: Studio; engine: Engine; }

/** Artifacts: versions, approvals, content, history, impact. */
export function registerArtifactsRoutes(app: FastifyInstance, { studio, engine }: ArtifactsContext): void {
  // ---- artifacts ----
  app.get('/projects/:id/dependencies', async req => engine.dependencies.graph((req.params as {id:string}).id));
  app.post('/artifacts/:id/dependencies/preview', async req => engine.dependencies.preview((req.params as {id:string}).id, body(req).content));
  app.post('/projects/:id/dependencies/regenerate', async req => engine.tx(()=>{
    const projectId=(req.params as {id:string}).id, b=body(req), graph=engine.dependencies.graph(projectId);
    if(b.snapshot!==graph.snapshot)throw new EngineError('STALE_DEPENDENCY','Project changed after preview. Refresh the impact preview.');
    if(!Array.isArray(b.ids)||!b.ids.length||!b.ids.every((id:unknown)=>graph.nodes.some(a=>a.id===id&&a.kind==='scene_asset')))throw new EngineError('VALIDATION','Select still scene artwork. Use the existing stage controls for script, audio, rigging, motion or renders.');
    const board=engine.list(projectId,{kind:'storyboard'})[0], content=engine.getContent(board.id) as any;
    const indexes=b.ids.map((id:string)=>content.scenes.findIndex((scene:any)=>scene.scene_id===engine.get(id).scene_id));
    const protectedAssets=b.ids.some((id:string)=>graph.nodes.find(a=>a.id===id)?.protected);
    if(protectedAssets && b.reopen!==true)throw new EngineError('PROTECTED','Confirm replacement of approved or manually authored scene artwork. Previous assets remain in history.');
    return studio.sketches.start(board.id,{indexes,reopen:b.reopen===true});
  }));
  app.post('/projects/:id/dependencies/revalidate', async req => engine.dependencies.revalidate((req.params as {id:string}).id, body(req).ids, body(req).snapshot));
  app.get('/artifacts/:id', async (req) => {
    const { id } = req.params as { id: string };
    const a = engine.get(id);
    return { ...a, content: engine.getContent(id), upstream: engine.upstreamDirect(id).map((u) => ({ id: u.id, label: u.label, state: u.state })) };
  });
  app.put('/artifacts/:id/content', async (req) => {
    const { id } = req.params as { id: string };
    const b = body(req);
    return engine.tx(() => {
      if (b.snapshot !== undefined && b.snapshot !== engine.dependencies.graph(engine.get(id).project_id).snapshot)
        throw new EngineError('STALE_DEPENDENCY', 'Project changed after preview. Refresh before saving.');
      return studio.save(id, b.content, { actor: 'user', reopen: b.reopen === true, baseVersionId: typeof b.base_version_id === 'string' ? b.base_version_id : undefined });
    });
  });
  app.post('/artifacts/:id/direction-impact', async (req) => ({ scenes: studio.directionImpact((req.params as { id: string }).id, body(req).content) }));
  // Requirements derived from the plan, with fixed rules (no AI); the person decides what to keep.
  // Ask the selected AI provider to draft plans for some scenes. A background job: cancellable, bounded, validated, never approves.
  app.post('/artifacts/:id/direction/draft', async (req, reply) => {
    const b = body(req);
    return reply.status(202).send(studio.directionWriter.start((req.params as { id: string }).id, { sceneIds: b.scene_ids, overwrite: b.overwrite === true, reopen: b.reopen === true, fresh: b.fresh === true, ai: b.ai }));
  });
  app.post('/artifacts/:id/direction-requirements', async (req) => {
    const a = studio.engine.get((req.params as { id: string }).id);
    if (a.kind !== 'animation_direction') throw new EngineError('VALIDATION', 'Not an animation direction');
    const dir = validateDirectionShape(body(req).content);
    return { scenes: dir.scenes.map((s) => ({ scene_id: s.scene_id, profile: effectiveProfile(s, dir), summary: sceneSummary(s, dir), requirements: deriveRequirements(s, effectiveProfile(s, dir)) })) };
  });
  // Per-scene review of the plan (V3-ADIR-03). A user action; the mark counts only while the plan is unchanged.
  const savedDirection = (id: string) => {
    const a = studio.engine.get(id);
    if (a.kind !== 'animation_direction') throw new EngineError('VALIDATION', 'Not an animation direction');
    return { a, dir: a.current_version_id ? validateDirectionShape(studio.engine.getContent(id)) : null };
  };
  app.get('/artifacts/:id/direction/review', async (req) => {
    const { a, dir } = savedDirection((req.params as { id: string }).id);
    return { artifact_state: a.state, scenes: (dir?.scenes ?? []).map((s) => ({ scene_id: s.scene_id, reviewed: a.state === 'approved' || planReviewed(s), summary: sceneSummary(s, dir!) })) };
  });
  app.post('/artifacts/:id/direction/scenes/:sceneId/review', async (req) => {
    const { id, sceneId } = req.params as { id: string; sceneId: string };
    const { a, dir } = savedDirection(id);
    if (a.state === 'approved') throw new EngineError('PROTECTED', `${a.label} is approved, so every scene plan in it is approved already. Reopen it to change a plan.`);
    const scene = dir?.scenes.find((s) => s.scene_id === sceneId);
    if (!dir || !scene) throw new EngineError('NOT_FOUND', 'That scene has no saved plan. Save the direction first.');
    const approved = body(req).approved !== false;
    const next = { ...dir, scenes: dir.scenes.map((s) => (s.scene_id !== sceneId ? s : approved ? { ...s, plan_review: { fp: planFingerprint(s), at: new Date().toISOString() } } : (({ plan_review: _r, ...rest }) => rest)(s))) };
    const r = studio.save(id, next, { actor: 'user' });
    return { reviewed: approved, changed: (r as { changed?: boolean }).changed ?? true };
  });
  app.post('/artifacts/:id/submit', async (req) => studio.submit((req.params as { id: string }).id, 'user'));
  app.post('/artifacts/:id/approve', async (req) => {
    studio.approve((req.params as { id: string }).id, body(req).note);
    return { ok: true };
  });
  app.post('/artifacts/:id/reject', async (req) => {
    engine.reject((req.params as { id: string }).id, { actor: 'user', note: body(req).note });
    return { ok: true };
  });
  app.post('/artifacts/:id/request-revision', async (req) => {
    engine.requestRevision((req.params as { id: string }).id, body(req).note);
    return { ok: true };
  });
  app.get('/artifacts/:id/history', async (req) => {
    const { id } = req.params as { id: string };
    return { versions: engine.versions(id), events: engine.events(id), notes: engine.versionNotes(id) };
  });
  app.put('/versions/:id/label', async (req) => {
    const label = body(req).label;
    if (label !== null && (typeof label !== 'string' || label.length > 80)) throw new EngineError('VALIDATION', 'A label is up to 80 characters, or null to clear it.');
    engine.noteVersion((req.params as { id: string }).id, { label: label === null ? '' : label.trim() });
    return { ok: true };
  });
  // two versions side by side: the paths that differ, with before and after (long values are shortened)
  app.get('/artifacts/:id/versions/compare', async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { a?: string; b?: string };
    const find = (v?: string) => { const r = engine.db.prepare('SELECT id, seq, content_json, created_at, created_by FROM versions WHERE id = ? AND artifact_id = ?').get(v ?? '', id) as { id: string; seq: number; content_json: string; created_at: string; created_by: string } | undefined; if (!r) throw new EngineError('NOT_FOUND', 'Choose two versions of this artifact.'); return r; };
    const A = find(q.a), B = find(q.b);
    return { a: { id: A.id, seq: A.seq, created_at: A.created_at, created_by: A.created_by }, b: { id: B.id, seq: B.seq, created_at: B.created_at, created_by: B.created_by }, ...diffJson(JSON.parse(A.content_json), JSON.parse(B.content_json)) };
  });
  app.get('/projects/:id/versions/retention', async (req) => {
    const keep = Number((req.query as { keep?: string }).keep ?? 20);
    if (!Number.isInteger(keep) || keep < 5 || keep > 1000) throw new EngineError('VALIDATION', 'Keep between 5 and 1000 versions per item.');
    return { keep, artifacts: engine.versionRetention((req.params as { id: string }).id, keep, false), protected: 'The current version, approved versions, versions with a review event, labelled versions and versions a scene was approved against are never removed.' };
  });
  app.post('/projects/:id/versions/prune', async (req) => {
    const keep = body(req).keep;
    if (typeof keep !== 'number' || !Number.isInteger(keep) || keep < 5 || keep > 1000 || body(req).confirm !== true) throw new EngineError('VALIDATION', 'Choose how many versions to keep (5 to 1000) and confirm.');
    return { keep, artifacts: engine.versionRetention((req.params as { id: string }).id, keep, true) };
  });
  app.post('/artifacts/:id/restore', async (req) => {
    const b = body(req);
    if (typeof b.versionId !== 'string') throw new EngineError('VALIDATION', 'versionId is required');
    return studio.restoreVersion((req.params as { id: string }).id, b.versionId);
  });

}
