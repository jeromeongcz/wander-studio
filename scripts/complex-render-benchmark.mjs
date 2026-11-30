// Explicit opt-in fixture harness. --plan never encodes or manufactures timing/quality results.
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {platform,arch,cpus,totalmem,release} from 'node:os';
const args=process.argv.slice(2),value=(key,otherwise)=>args.includes(key)?args[args.indexOf(key)+1]:otherwise;
const spec={schema:1,scenes:Number(value('--scenes',8)),secondsPerScene:Number(value('--seconds',6)),format:value('--format','vertical_9x16'),encoder:value('--encoder','cpu'),passes:['cold','warm'],features:['layer-heavy SVG stills','camera motion','scene transitions','narration tone','timed captions','clean and captioned masters']};
if(!Number.isInteger(spec.scenes)||spec.scenes<3||spec.scenes>24||!Number.isFinite(spec.secondsPerScene)||spec.secondsPerScene<2||spec.scenes*spec.secondsPerScene>300||!['vertical_9x16','horizontal_16x9','square_1x1'].includes(spec.format)||!['cpu','auto','h264_videotoolbox','h264_nvenc','h264_qsv'].includes(spec.encoder))throw new Error('Invalid fixture size/format/encoder');
if(!args.includes('--run')){process.stdout.write(JSON.stringify({spec,status:'not_run',results:null,instructions:'Use --run --out <directory> for isolated fixture rendering. Hardware and comprehensive runs are deferred to final verification.'},null,2)+'\n');}
else{
 const {Resvg}=await import('@resvg/resvg-js'),{openDb}=await import('../app/server/src/db.ts'),{Engine}=await import('../app/server/src/engine.ts'),{RenderService}=await import('../app/server/src/render/service.ts'),{buildTimeline}=await import('../app/server/src/render/timeline.ts'),{parseFormat}=await import('../app/server/src/render/formats.ts'),{DEFAULT_STYLE}=await import('../app/server/src/captions/track.ts'),{run,ffmpegBinary,ffprobeBinary,sha256File}=await import('../app/server/src/media.ts');
 const output=resolve(value('--out','exports/benchmarks'));await mkdir(output,{recursive:true});const root=await mkdtemp(join(output,'complex-'));await mkdir(join(root,'in'));
 process.env.WANDER_H264_ENCODER=spec.encoder;
 const report={spec,status:'running',environment:{node:process.version,platform:platform(),release:release(),architecture:arch(),cpus:cpus().length,totalMemoryBytes:totalmem(),ffmpeg:null},results:[],qualityScope:'Stream/decode integrity and decoded frame hashes; not a subjective or ground-truth quality score.',memoryScope:'Sampled Node RSS only; FFmpeg child peak memory is unavailable in this portable harness.'};
 const db=openDb();let timer;
 try{
  const ffmpeg=ffmpegBinary(),ffprobe=ffprobeBinary();report.environment.ffmpeg=(await run(ffmpeg,['-version'])).stdout.split('\n')[0];
  const format=parseFormat(spec.format),assets=new Map(),duration=spec.scenes*spec.secondsPerScene;
  for(let i=0;i<spec.scenes;i++){
   const shapes=Array.from({length:800},(_,n)=>`<rect x="${n%40*format.width/40}" y="${Math.floor(n/40)*format.height/20}" width="${format.width/45}" height="${format.height/23}" fill="hsl(${(i*30+n)%360},65%,45%)"/>`).join('');
   const path=join('in',`scene-${i}.png`);await writeFile(join(root,path),new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${format.width}" height="${format.height}"><rect width="100%" height="100%" fill="#123456"/>${shapes}<circle cx="${format.width/2}" cy="${format.height/2}" r="${format.width/5}" fill="#ffe5a0"/></svg>`).render().asPng());
   assets.set(`scene-${i}`,{id:`asset-${i}`,sha256:await sha256File(join(root,path)),rel_path:path,kind:'image',width:format.width,height:format.height,focal:{x:0.5,y:0.5}});
  }
  await run(ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i',`sine=frequency=330:sample_rate=44100:duration=${duration}`,'-ac','2',join(root,'in','voice.wav')]);
  const words=Array.from({length:spec.scenes},(_,i)=>['Representative','scene',String(i+1)].map((text,k)=>({text,section_id:`s${i}`,start:i*spec.secondsPerScene+k*0.6,end:i*spec.secondsPerScene+k*0.6+0.5}))).flat();
  const timeline=buildTimeline({lang:'en',format,scenes:Array.from({length:spec.scenes},(_,i)=>({scene_id:`scene-${i}`,script_segment_id:`s${i}`,target_duration:spec.secondsPerScene,title:`Scene ${i+1}`,camera:{movement:i%2?'pan':'zoom',direction:i%2?'right':'in'},transition_in:i?'dissolve':'cut'})),assets,timelineWords:words,narration:{chunks:[{clip_id:'voice',rel_path:join('in','voice.wav'),start:0,duration}],narration_total:duration,mix:{},music:[],sfx:[]},captionWords:words,style:DEFAULT_STYLE,overrides:{},source:{}});
  const engine=new Engine(db),project=engine.createProject('Isolated complex render fixture',['en']),comp=engine.createArtifact({projectId:project,kind:'composition',label:'Benchmark'});engine.saveVersion(comp,timeline);
  const service=new RenderService(engine,null,null,{root,maxImportBytes:0,maxRemoteBytes:0});
  for(const name of spec.passes){let peak=process.memoryUsage().rss;timer=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().rss);},100);const started=performance.now(),cpu=process.cpuUsage();
   const result=await service.render(comp,['clean','captioned']);clearInterval(timer);timer=undefined;const renderDurationMs=performance.now()-started,used=process.cpuUsage(cpu),masters=[];
   for(const master of result.renders){const path=join(root,master.rel_path),probe=await run(ffprobe,['-v','error','-show_streams','-show_format','-of','json',path]);const decoded=await run(ffmpeg,['-v','error','-i',path,'-map','0:v:0','-f','framemd5','-'],{timeout:300000});const {createHash}=await import('node:crypto');masters.push({variant:master.variant,path,bytes:master.bytes,sha256:master.sha256,probe:JSON.parse(probe.stdout),decodedFrameHash:createHash('sha256').update(decoded.stdout).digest('hex')});}
   report.results.push({pass:name,renderDurationMs,nodeCpuMicroseconds:used.user+used.system,nodePeakRssBytes:peak,cachedScenes:result.scenes.filter(s=>s.cached).length,totalScenes:result.scenes.length,encoderChoices:service.encoderDecisions.slice(-2),masters});
  }report.status='complete';
 }catch(error){report.status='failed';report.error=error.message;process.exitCode=1;}
 finally{if(timer)clearInterval(timer);db.close();await writeFile(join(root,'report.json'),JSON.stringify(report,null,2),{flag:'wx'});process.stdout.write(join(root,'report.json')+'\n');}
}
