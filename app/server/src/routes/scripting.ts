import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { ulid } from '../../../shared/src/index.ts';
import { EngineError } from '../engine.ts';
import { addFormat, addLanguage, removeFormat, removeLanguage } from '../pipeline.ts';
import { estimate, isPreset, PRESETS } from '../studios/estimator.ts';
import { body } from './common.ts';
import type { FastifyInstance } from 'fastify';
import type { Studio } from '../services.ts';
import type { Engine } from '../engine.ts';

export interface ScriptingContext { studio: Studio; engine: Engine; }

/** Scripting helpers, localization and script writing (drafts only; the person approves). */
export function registerScriptingRoutes(app: FastifyInstance, { studio, engine }: ScriptingContext): void {
  // ---- scripting helpers ----
  app.get('/script-presets', async () => Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label, min: p.min, max: Number.isFinite(p.max) ? p.max : null })));
  app.post('/estimate', async (req) => {
    const b = body(req);
    if (typeof b.lang !== 'string') throw new EngineError('VALIDATION', 'lang is required');
    const sections = Array.isArray(b.sections) ? b.sections : typeof b.text === 'string' ? [{ text: b.text }] : null;
    if (!sections) throw new EngineError('VALIDATION', 'Provide sections[] or text');
    if (b.preset !== undefined && !isPreset(b.preset)) throw new EngineError('VALIDATION', 'Unknown preset');
    return estimate({ sections, lang: b.lang, preset: b.preset, targetSeconds: b.target_seconds, samples: studio.samples(b.lang), defaultWpm: studio.defaultWpm(b.lang) });
  });
  app.get('/calibration/:lang', async (req) => {
    const { lang } = req.params as { lang: string };
    return studio.wpm(lang);
  });
  app.post('/calibration/:lang', async (req, reply) => {
    const { lang } = req.params as { lang: string };
    const b = body(req);
    return reply.status(201).send(studio.addCalibration(lang, Number(b.words), Number(b.seconds)));
  });

  // ---- localization ----
  app.get('/locales', async () => studio.listLocales());
  app.post('/locales', async (req, reply) => {
    const b = body(req);
    return reply.status(201).send(studio.upsertLocale(String(b.code ?? ''), String(b.name ?? ''), String(b.bcp47 ?? ''), Number(b.default_wpm)));
  });
  app.post('/projects/:id/languages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const lang = String(body(req).lang ?? '');
    studio.assertLocales([lang]);
    addLanguage(engine, id, lang);
    return reply.status(201).send(engine.getProject(id));
  });
  app.delete('/projects/:id/languages/:lang', async (req) => {
    const { id, lang } = req.params as { id: string; lang: string };
    return { removedArtifacts: removeLanguage(engine, id, lang) };
  });
  app.post('/projects/:id/formats', async (req, reply) => {
    const { id } = req.params as { id: string };
    addFormat(engine, id, String(body(req).format ?? ''));
    return reply.status(201).send(engine.getProject(id));
  });
  app.delete('/projects/:id/formats/:format', async (req) => {
    const { id, format } = req.params as { id: string; format: string };
    removeFormat(engine, id, format);
    return engine.getProject(id);
  });
  // ---- script writing: draft only; the person reviews and approves ----
  app.post('/artifacts/:id/script/generate', async (req) => studio.writer.generate((req.params as { id: string }).id, { seconds: body(req).seconds, scenes: body(req).scenes, notes: body(req).notes as string | undefined, reopen: body(req).reopen === true }));
  app.post('/artifacts/:id/script/prompt', async (req) => ({ prompt: studio.writer.prompt((req.params as { id: string }).id, { seconds: body(req).seconds, scenes: body(req).scenes, notes: body(req).notes as string | undefined }) }));
  app.post('/artifacts/:id/script/import', async (req) => studio.writer.importText((req.params as { id: string }).id, { text: body(req).text, seconds: body(req).seconds, scenes: body(req).scenes, reopen: body(req).reopen === true }));

  // Animated SVG is an opt-in companion to the existing static sketch pipeline.
  app.put('/projects/:id/animated-svg-settings', async (req) => studio.animation.settings((req.params as { id: string }).id, body(req)));
  app.get('/animated-motion-library',async()=>studio.animation.motionLibrary());
  app.get('/animated-motion-library/:id',async(req,reply)=>reply.header('Cache-Control','no-store').send(studio.animation.motionLibraryClip((req.params as {id:string}).id)));
  app.get('/animated-svg-library', async () => studio.animation.library());
  app.get('/artifacts/:id/animated-svg', async (req) => studio.animation.list((req.params as { id: string }).id));
  const sceneAnimation = (req: {params?:unknown}) => {
    const { id, index }=req.params as { id: string; index: string };
    if (!/^\d+$/.test(index)) throw new EngineError('VALIDATION','Unknown scene index.');
    return {id,i:Number(index)};
  };
  app.get('/artifacts/:id/animated-svg/:index/action-rig-map',async (req)=>{const {id,i}=sceneAnimation(req);return studio.animation.actionRigMap(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/secondary-motion',async (req)=>{const {id,i}=sceneAnimation(req);return studio.animation.secondaryMotion(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/plan-motion',async (req)=>{const {id,i}=sceneAnimation(req);return studio.animation.planMotion(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/rig-coverage', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.rigCoverage(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/camera-framing', async (req) => {
    const {id,i}=sceneAnimation(req);
    const q=req.query as {joint?:string;zoom?:string;margin?:string};
    return studio.animation.cameraFraming(id,i,{joint:q.joint||undefined,zoom:q.zoom===undefined?undefined:Number(q.zoom),margin:q.margin===undefined?undefined:Number(q.margin)});
  });
  app.get('/artifacts/:id/timing-reconciliation', async (req) => studio.animation.timingReconciliation((req.params as { id: string }).id));
  app.get('/artifacts/:id/animated-svg/:index/motion-timing', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.motionTiming(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/motion-timeline', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.motionTimeline(id,i);});
  app.get('/artifacts/:id/animated-svg/:index/inspect-motion', async (req) => {
    const {id,i}=sceneAnimation(req);
    const q=req.query as {fps?:string;feet?:string;hip?:string};
    return studio.animation.inspectMotion(id,i,{fps:q.fps===undefined?undefined:Number(q.fps),feet:q.feet?q.feet.split(',').filter(Boolean):undefined,hip:q.hip||undefined});
  });
  app.get('/artifacts/:id/animated-svg/:index/prompt/:stage', async (req,reply) => {
    const {id,i}=sceneAnimation(req);
    const {stage}=req.params as {stage:string};
    if(stage!=='artwork'&&stage!=='motion')throw new EngineError('VALIDATION','Choose the artwork or motion prompt.');
    reply.header('Cache-Control','no-store');
    return studio.animation.capturedPrompt(id,i,(req.query as {revision?:string}).revision,stage==='artwork'?'baseArtwork':'motion');
  });
  app.post('/artifacts/:id/animated-svg/:index/dialogue-cues', {bodyLimit:12*1024*1024}, async (req,reply) => {
    const {id,i}=sceneAnimation(req), {recognizer}=req.query as {recognizer?:string};
    reply.header('Cache-Control','no-store');
    return studio.animation.dialogueTiming(id,i,req.body,recognizer);
  });
  app.get('/artifacts/:id/animated-svg/:index/history', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.history(id,i);});
  app.post('/artifacts/:id/animated-svg/:index/restore', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.restoreRevision(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/revalidate', async req => {const {id,i}=sceneAnimation(req);return studio.animation.revalidateComponents(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/from-still', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.copyApprovedStill(id,i,body(req).revision);});
  app.post('/artifacts/:id/animated-svg/:index/artwork/edit', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.editArtwork(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/approve-artwork', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.approveArtwork(id,i,body(req).revision);});
  app.post('/artifacts/:id/animated-svg/:index/motion/correction', async(req,reply)=>{
    const {id,i}=sceneAnimation(req),controller=new AbortController();
    const abort=()=>controller.abort(new EngineError('CANCELLED','Motion preview cancelled'));
    req.raw.once('aborted',abort);reply.raw.once('close',abort);
    try{return await studio.animation.correctMotion(id,i,body(req),controller.signal);}
    finally{req.raw.removeListener('aborted',abort);reply.raw.removeListener('close',abort);}
  });
  app.get('/artifacts/:id/animated-svg/:index/revisions/:revision', async (req) => {
    const {id,i}=sceneAnimation(req);
    return studio.animation.revisionMotion(id,i,(req.params as {revision:string}).revision);
  });
  app.post('/artifacts/:id/animated-svg/:index/rig/edit', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.editJoint(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/motion/checks', async (req) => {
    const {id,i}=sceneAnimation(req);
    return studio.animation.motionChecks(id,i,body(req));
  });
  app.post('/artifacts/:id/animated-svg/:index/motion/edit', async (req) => {
    const {id,i}=sceneAnimation(req);
    return studio.animation.editMotion(id,i,body(req));
  });
  // Motion preset library: saved local edits to reuse on other scenes. The edit is validated again by the motion editor when applied.
  // `subject-motion` holds one subject's Intro, Main Motion, Outro and keys, applied through the editor's own operations.
  const PRESET_OPS = ['procedural', 'physics', 'interactions', 'characters', 'subject-motion'];
  app.get('/motion-presets', async () => studio.engine.db.prepare('SELECT id, name, kind, edit_json, created_at FROM motion_presets ORDER BY created_at DESC').all().map((r) => ({ id: r.id, name: r.name, kind: r.kind, edit: JSON.parse(String(r.edit_json)), created_at: r.created_at })));
  app.post('/motion-presets', async (req, reply) => {
    const b = body(req);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (name.length < 1 || name.length > 60) throw new EngineError('VALIDATION', 'Name the preset in 1 to 60 characters.');
    const edit = b.edit && typeof b.edit === 'object' && !Array.isArray(b.edit) ? (b.edit as Record<string, unknown>) : null;
    if (!edit || !PRESET_OPS.includes(String(edit.operation))) throw new EngineError('VALIDATION', `A preset is one of these edits: ${PRESET_OPS.join(', ')}.`);
    const { revision: _r, ...clean } = edit; // a preset never carries the revision it was made on
    const json = JSON.stringify(clean);
    if (json.length > 20_000) throw new EngineError('VALIDATION', 'That preset is too large.');
    if ((studio.engine.db.prepare('SELECT COUNT(*) AS n FROM motion_presets').get() as { n: number }).n >= 200) throw new EngineError('VALIDATION', 'The preset library holds at most 200 presets. Delete some first.');
    const id = ulid();
    studio.engine.db.prepare('INSERT INTO motion_presets (id, name, kind, edit_json, created_at) VALUES (?,?,?,?,?)').run(id, name, String(clean.operation), json, new Date().toISOString());
    return reply.status(201).send({ id, name, kind: clean.operation, edit: clean });
  });
  app.delete('/motion-presets/:id', async (req) => {
    const r = studio.engine.db.prepare('DELETE FROM motion_presets WHERE id = ?').run((req.params as { id: string }).id);
    if (!r.changes) throw new EngineError('NOT_FOUND', 'Preset not found.');
    return { ok: true };
  });
  app.post('/artifacts/:id/animated-svg/:index/motion/ai-correct', async (req, reply) => {
    const {id,i}=sceneAnimation(req);
    return reply.status(202).send(studio.animation.startAiCorrection(id,i,body(req)));
  });
  app.post('/artifacts/:id/animated-svg/:index/motion-clip/export', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.exportClip(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/motion-clip/save', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.saveMotionClip(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/motion-clip/bind', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.bindClip(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/import', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.import(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/library/place-character', async (req) => {
    const {id,i}=sceneAnimation(req);return studio.animation.placeLibraryCharacter(id,i,body(req));
  });
  app.post('/artifacts/:id/animated-svg/:index/library', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.promote(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/reuse', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.reuse(id,i,body(req));});
  app.post('/artifacts/:id/animated-svg/:index/approve', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.approve(id,i,body(req).revision);});
  app.post('/artifacts/:id/animated-svg/:index/generate', async (req,reply) => {const {id,i}=sceneAnimation(req);return reply.status(202).send(studio.animation.start(id,i,body(req),'animated_svg_generate'));});
  app.post('/artifacts/:id/animated-svg/:index/render', async (req,reply) => {const {id,i}=sceneAnimation(req);return reply.status(202).send(studio.animation.start(id,i,body(req),'animated_svg_render'));});
  app.post('/artifacts/:id/animated-svg/:index/attach', async (req) => {const {id,i}=sceneAnimation(req);return studio.animation.attach(id,i,body(req));});
  app.get('/artifacts/:id/animated-svg/:index/preview', async (req,reply) => {
    const {id,i}=sceneAnimation(req);const {time,revision,artwork}=req.query as {time?:string;revision?:string;artwork?:string};
    return reply.header('Cache-Control','no-store').type('image/png').send(await studio.animation.preview(id,i,Number(time??0),revision,artwork==='1'));
  });
  app.get('/artifacts/:id/animated-svg/:index/package/:file',async(req,reply)=>{
    const {id,i}=sceneAnimation(req),{file} = req.params as {file:string};
    const revision=(req.query as {revision?:string}).revision;
    if(file==='preview.png')return reply.header('Content-Disposition','attachment; filename="preview.png"').type('image/png').send(await studio.animation.preview(id,i,0,revision,false,true));
    if(file==='scene.mp4'){const {path,bytes}=await studio.animation.video(id,i,revision,true);return reply.header('Content-Disposition','attachment; filename="scene.mp4"').header('Content-Length',bytes).type('video/mp4').send(createReadStream(path));}
    const {mime,bytes}=studio.animation.part(id,i,file,revision);
    return reply.header('Content-Disposition',`attachment; filename="${file}"`).header('X-Content-Type-Options','nosniff').type(mime).send(bytes);
  });
  app.get('/artifacts/:id/animated-svg/:index/video', async (req,reply) => {
    const {id,i}=sceneAnimation(req),{path,bytes}=await studio.animation.video(id,i,(req.query as {revision?:string}).revision);
    const range=req.headers.range;
    reply.header('Accept-Ranges','bytes').header('Cache-Control','no-store').type('video/mp4');
    if (!range) return reply.header('Content-Length',bytes).send(createReadStream(path));
    const match=/^bytes=(\d*)-(\d*)$/.exec(range);
    const start=match ? match[1]?Number(match[1]):Math.max(0,bytes-Number(match[2])) : -1;
    const end=match&&match[1]&&match[2]?Math.min(bytes-1,Number(match[2])):bytes-1;
    if(!match || (!match[1]&&!match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || end<start || start>=bytes)
      return reply.status(416).header('Content-Range',`bytes */${bytes}`).send();
    return reply.status(206).header('Content-Length',end-start+1).header('Content-Range',`bytes ${start}-${end}/${bytes}`).send(createReadStream(path,{start,end}));
  });

}
