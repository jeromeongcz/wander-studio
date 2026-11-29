import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { RenderService, proxyTimeline } from '../src/render/service.ts';
import { RenderScheduler } from '../src/render/scheduler.ts';
import { sha256File, run, ffmpegBinary, ffprobeBinary } from '../src/media.ts';
import { DEFAULT_STYLE } from '../src/captions/track.ts';
import { parseFormat } from '../src/render/formats.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import type { Timeline } from '../src/render/timeline.ts';
import { drawFrame, parseArtwork, prepareFrameRenderer, readMotion } from '../src/animation/model.ts';
import { probeEncoder } from '../src/render/encoder.ts';

test('one render slot, exports before waiting previews, and cancelled work never starts', async () => {
  const scheduler = new RenderScheduler();
  const continued: string[] = [];
  let finish!: () => void;
  const first = scheduler.run('preview', () => new Promise<void>(resolve => { finish = resolve; }));
  await Promise.resolve();
  const preview = scheduler.run('preview', async () => { continued.push('preview'); });
  const next = scheduler.run('export', async () => { continued.push('export'); });
  const controller = new AbortController();
  const cancelled = scheduler.run('export', async () => { assert.fail('Cancelled work started'); }, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  finish();
  await Promise.all([first,next,preview]);
  assert.deepEqual(continued,['export','preview']);
});

test('optimized SVG frames match ordinary drawing including definitions, descendants and hidden targets', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><defs><path id="shape" d="M10 20L90 90Z"/></defs><g id="layer"><use href="#shape"/><g id="overlay"><rect width="24" height="24"/></g></g><text id="caption">A &amp; B</text></svg>';
  const drawing = parseArtwork(svg);
  const motion = readMotion({duration:6,tracks:[{target:'layer',property:'translate',keys:[{time:0,value:[2,3]},{time:6,value:[20,30],ease:'smooth'}]}]},drawing);
  const opts = {hiddenTargets:['overlay']};
  const fast = prepareFrameRenderer(drawing,motion,360,640,opts);
  for (const time of [0,0.8,3,6]) assert.equal(fast(time),drawFrame(drawing,motion,time,360,640,opts));
});

test('benchmark static-heavy SVG serialization across 90 frames', t => {
  const squares = Array.from({ length: 450 }, (_,i) => `<rect x="${i % 300}" y="${i}" width="8" height="8" fill="#fa5702"/>`).join('');
  const drawing = parseArtwork(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g>${squares}</g><g id="subject"><circle r="25"/></g></svg>`);
  const motion = readMotion({duration:3,tracks:[{target:'subject',property:'translate',keys:[{time:0,value:[15,20]},{time:3,value:[90,30]}]}]},drawing);
  const measure = (frame:(time:number)=>string) => {
    const start = performance.now();
    let bytes = 0;
    for (let i = 0; i < 90; i++) bytes += frame(i / 30).length;
    return { bytes, ms: Math.round(performance.now() - start) };
  };
  const normal = measure(time => drawFrame(drawing,motion,time,360,640));
  const optimized = measure(prepareFrameRenderer(drawing,motion,360,640));
  assert.equal(normal.bytes,optimized.bytes);
  t.diagnostic(`Static SVG serialization across 90 frames: ordinary ${normal.ms} ms, prepared ${optimized.ms} ms (raster and encoding excluded).`);
});

test('composition proxies render smaller, repair damaged intermediates and do not replace masters', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(),'wander-render-phase4-'));
  const db = openDb();
  try {
    const engine = new Engine(db);
    const projectId = engine.createProject('Proxy benchmark',['en']);
    const comp = engine.createArtifact({projectId,kind:'composition',label:'Composition'});
    const image = join(root,'still.png');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1920"><rect width="1080" height="1920" fill="#145d61"/><circle cx="440" cy="720" r="320" fill="#f47335"/></svg>';
    await writeFile(image,new Resvg(svg).render().asPng());
    const audio = join(root,'voice.wav');
    await run(ffmpegBinary(),['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','3','-c:a','pcm_s16le',audio]);
    const tl: Timeline = {
      version:1,lang:'en',format:parseFormat('vertical_9x16'),duration:3,
      scenes:[{scene_id:'one',index:0,title:'Fixture',start:0,duration:3,timing_source:'audio',
        asset:{id:'image',sha256:await sha256File(image),rel_path:'still.png',kind:'image',width:1080,height:1920},
        focal:{x:0.5,y:0.5},camera:{movement:'zoom',direction:'in'},transition_in:{type:'cut',duration:0}}],
      captions:{enabled:false,style:DEFAULT_STYLE,words:[],placement:[]},
      audio:{chunks:[{clip_id:'voice',rel_path:'voice.wav',start:0,duration:3}],narration_total:3,mix:{},music:[],sfx:[]},
      overrides:{},source:{},
    };
    engine.saveVersion(comp,tl);
    const service = new RenderService(engine,null as never,null as never,{root,maxImportBytes:0,maxRemoteBytes:0});
    const measure = async <T>(work:()=>Promise<T>) => {
      const start = performance.now();
      return [await work(), Math.round(performance.now()-start)] as const;
    };
    const [proxy,proxyMs] = await measure(()=>service.previewFrame(comp,0.5,false,true));
    const [full,fullMs] = await measure(()=>service.previewFrame(comp,0.5,false,false));
    const [warm,warmMs] = await measure(()=>service.previewFrame(comp,0.5,false,true));
    assert.deepEqual([proxy.readUInt32BE(16),proxy.readUInt32BE(20)],[360,640]);
    assert.deepEqual([full.readUInt32BE(16),full.readUInt32BE(20)],[1080,1920]);
    assert.deepEqual(warm,proxy);
    assert.ok((await service.previewFrame(comp,tl.duration,false,true)).length > 0,'end of timeline has a visible frame');
    const first = await service.render(comp,['clean']);
    assert.equal(first.scenes[0].cached,true);
    const fullClipDir = join(root,'cache','scene_clips');
    const files = (await readdir(fullClipDir)).filter(file=>file.endsWith('.mp4'));
    assert.equal(files.length,2);
    for (const file of files) {
      const path=join(fullClipDir,file);
      const data=await readFile(path);
      await writeFile(path, Buffer.alloc(data.length,0x33));
    }
    await writeFile(join(root,'cache','mix',(await readdir(join(root,'cache','mix'))).find(file=>file.endsWith('.wav'))!),Buffer.alloc(100,0x33));
    const rebuilt = await service.render(comp,['clean']);
    assert.equal(rebuilt.scenes[0].cached,false);
    assert.equal(rebuilt.renders[0].width,1080);
    assert.equal(rebuilt.renders[0].height,1920);
    assert.equal(rebuilt.renders[0].has_audio,1);
    assert.deepEqual(await service.previewFrame(comp,0.5,false,true),proxy);
    const clip = join(root,'fixture-preview.mp4');
    const renderedPreview = await service.previewScene(comp,'one',false);
    await writeFile(clip,renderedPreview);
    const freshProcess = new RenderService(engine,null as never,null as never,{root,maxImportBytes:0,maxRemoteBytes:0});
    assert.deepEqual(await freshProcess.previewScene(comp,'one',false),renderedPreview);
    assert.ok(!(await readdir(join(root,'cache','preview'))).some(file=>file.endsWith('.png')));
    const dims = await run(ffprobeBinary(),['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','csv=p=0',clip]);
    assert.equal(dims.stdout.trim(),'360,640');
    assert.equal(proxyTimeline(tl).format.fps,tl.format.fps);
    await writeFile(image,Buffer.from('changed source'));
    await assert.rejects(service.previewFrame(comp,0.5,false,true),/differs from its approved source/);
    t.diagnostic(`Three-second zoom, 30 fps: cold full ${fullMs} ms, cold proxy ${proxyMs} ms, warm proxy ${warmMs} ms.`);
  } finally { db.close(); await rm(root,{recursive:true,force:true}); }
});

test('hardware probe rejects an unusable executable and preserves cancellation', async () => {
  const missing = join(tmpdir(),'wander-nonexistent-ffmpeg-phase4');
  assert.equal(await probeEncoder(missing,'h264_nvenc'),false);
  await assert.rejects(probeEncoder(missing,'h264_nvenc',AbortSignal.abort()),{name:'AbortError'});
});
