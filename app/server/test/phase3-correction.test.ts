import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {adjustMotion,correctionCandidate,parallaxOrder} from '../src/animation/motion-editor.ts';
import {inspectMotion} from '../src/animation/motion-inspection.ts';
import {parseArtwork,readMotion,readRig} from '../src/animation/model.ts';
import {Engine} from '../src/engine.ts';
import {openDb} from '../src/db.ts';
import {Studio} from '../src/services.ts';
import {createProject} from '../src/pipeline.ts';
import {LLMProviderRegistry} from '../src/providers/llm/registry.ts';
import {defaultPolicy} from '../src/workflow.ts';
const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g id="back"><rect x="0" y="0" width="100" height="100" fill="#112233"/></g><g id="actor" transform="translate(5 0)"><rect x="20" y="30" width="10" height="10" fill="#ff0000"/></g><g id="prop"><rect x="50" y="30" width="10" height="10" fill="#00ff00"/></g></svg>';
const drawing=parseArtwork(svg);
const motion=readMotion({duration:4,tracks:[{target:'actor',property:'translate',keys:[{time:0,value:[0,0]},{time:2,value:[10,0]},{time:4,value:[20,0]}]}]},drawing);

test('local adjustments preserve rest, scene duration, unrelated content and bounded rig curves',()=>{
 const original=JSON.stringify(motion),result=adjustMotion(drawing,motion,undefined,{scope:'scene',intensity:2,displacement:1.5,speed:2,easing:'smooth'});
 assert.equal(JSON.stringify(motion),original);assert.equal(result.animation.duration,4);assert.deepEqual(result.animation.tracks[0].keys[0].value,[0,0]);assert.deepEqual(result.animation.tracks[0].keys[2].value,[60,0]);assert.equal(result.animation.tracks[0].keys.at(-1)?.time,4);assert.equal(result.animation.tracks[0].keys[2].time,2);
 assert.deepEqual(result,adjustMotion(drawing,motion,undefined,{scope:'scene',intensity:2,displacement:1.5,speed:2,easing:'smooth'}));
 assert.throws(()=>adjustMotion(drawing,motion,undefined,{scope:'scene',speed:0.5}),/past the scene/);
 assert.throws(()=>adjustMotion(drawing,motion,undefined,{scope:'scene',duration:5}),/clock is locked/);
 assert.throws(()=>adjustMotion(drawing,motion,undefined,{scope:'scene',intensity:Infinity}),/between/);
 const rotating=readMotion({duration:4,tracks:[{target:'actor',property:'rotate',keys:[{time:0,value:0},{time:4,value:10}]}]},drawing),rig=readRig({joints:[{id:'joint',target:'actor',pivot:[20,30],min:-15,max:15}]},drawing,rotating);
 const limited=adjustMotion(drawing,rotating,rig,{scope:'scene',rotation:6});assert.equal(limited.animation.tracks[0].keys.at(-1)?.value,15);assert.deepEqual(limited.animation.tracks[0].pivot,[20,30]);
});

test('solved contacts remain protected and unsupported operations provide actionable errors',()=>{
 const solved=readMotion({...motion,tracks:[{...motion.tracks[0],id:'walk-v1-contact'}]},drawing);
 assert.throws(()=>adjustMotion(drawing,solved,undefined,{scope:'scene',intensity:2}),/No eligible track/);
 assert.deepEqual(solved.tracks[0].keys,motion.tracks[0].keys);
 assert.throws(()=>correctionCandidate(drawing,motion,undefined,{operation:'unknown'}),/Choose adjust/);
 assert.throws(()=>adjustMotion(drawing,motion,undefined,{scope:'selected',targets:['absent'],intensity:2}),/drawable/);
});

test('explicit parallax planes follow paint order and preset strength preserves pre-existing tracks',()=>{
 assert.deepEqual(parallaxOrder(drawing,['prop','actor','back'],{back:'background',actor:'middle',prop:'foreground'}),['back','actor','prop']);
 assert.throws(()=>parallaxOrder(drawing,['back','actor'],{back:'foreground',actor:'background'}),/paint order/);
 assert.throws(()=>parallaxOrder(drawing,['back','actor'],{back:'middle',actor:'middle'}),/distinct/);
 assert.throws(()=>parallaxOrder(drawing,['back','actor'],{back:'toString',actor:'foreground'}),/explicit depth/);
 const input=readMotion({duration:4,tracks:[{target:'actor',property:'opacity',keys:[{time:0,value:1},{time:4,value:0.7}]}]},drawing);
 const result=correctionCandidate(drawing,input,undefined,{operation:'preset',preset:'parallax',targets:['back','actor','prop'],depths:{back:'background',actor:'middle',prop:'foreground'},intensity:2});
 assert.deepEqual(result.animation.tracks[0],input.tracks[0]);const added=result.animation.tracks.slice(1);assert.deepEqual(added.map(t=>(t.keys.at(-1)!.value as number[])[0]),[3,6,9]);
});

test('sampled renderer bounds include SVG transforms, detect opaque overlap and retain intentional exits',async()=>{
 const report=await inspectMotion(drawing,motion,{targets:['actor','prop'],safeMargin:0});
 assert.equal(report.boxes.actor[0]?.x,25);assert.equal(report.boxes.actor.at(-1)?.x,45);
 const overlap=report.warnings.find(w=>w.code==='possible_overlap');assert.ok(overlap);assert.ok((overlap.opaquePixelOverlap??0)>0);
 assert.ok(report.visibility.changedPixelFraction>0);assert.equal(report.frames.length,4);assert.equal(report.coverage.continuous,false);
 const exiting=readMotion({...motion,tracks:[{...motion.tracks[0],keys:[{time:0,value:[0,0]},{time:4,value:[100,0]}]}]},drawing);
 const exit=await inspectMotion(drawing,exiting,{targets:['actor'],intentionalOffscreen:['actor']});assert.ok(exit.warnings.some(w=>w.code==='offscreen'&&w.severity==='info'));assert.deepEqual(exiting.tracks[0].keys.at(-1)?.value,[100,0]);
});

test('stationary rendered frames are observations, not fabricated motion quality scores',async()=>{
 const still=readMotion({...motion,tracks:[{...motion.tracks[0],keys:[{time:0,value:[0,0]},{time:4,value:[0,0]}]}]},drawing);
 const report=await inspectMotion(drawing,still,{targets:['actor'],safeMargin:0});assert.equal(report.visibility.changedPixelFraction,0);assert.ok(report.warnings.some(w=>w.code==='no_sampled_pixel_change'));assert.match(report.visibility.measurement,/not a quality score/);
 const controller=new AbortController();controller.abort(new Error('cancelled'));await assert.rejects(()=>inspectMotion(drawing,motion,{},controller.signal),/cancelled/);
});

async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'wander-motion-correction-')),db=openDb(),engine=new Engine(db),registry=new LLMProviderRegistry(),calls:any[]=[];
 registry.register({id:'fixture',kind:'ollama',name:'Fixture',terms:{freeTier:'local',requiresKey:false,commercialUse:'',privacy:''},async healthCheck(){return {ok:true,detail:'ok'};},async listModels(){return [{id:'global-exact',name:'Global'},{id:'correction-exact',name:'Correction',reasoning:['low']}];},async generateText(args){calls.push(args);return JSON.stringify({tracks:[{target:'actor',property:'translate',keys:[{time:0,value:[0,0]},{time:4,value:[25,0]}]}]});}});registry.setActive('fixture');
 const policy=defaultPolicy();policy.global={model:'global-exact'};policy.stages.motionCorrection={model:'correction-exact',reasoning:'low'};
 const studio=new Studio(engine,{root,workflow:{version:1,providers:{fixture:{active:'balanced',profiles:{balanced:policy}}}}},registry),project=createProject(engine,{name:'Correction',languages:['en'],formats:['square_1x1']}),board=engine.list(project,{kind:'storyboard'})[0];
 engine.saveVersion(board.id,{scenes:[{scene_id:'scene',target_duration:4,visual_description:'A moving actor',asset_type:'illustration'}]});
 const saved=studio.animation.import(board.id,0,{svg,animation:motion});studio.animation.approveArtwork(board.id,0,saved.revision);studio.animation.approve(board.id,0,saved.revision);
 return {db,engine,studio,board,saved,calls,async close(){await studio.jobs.idle();db.close();await rm(root,{recursive:true,force:true});}};
}

test('preview is non-destructive, apply is explicit, old approval survives, undo restores motion and provider calls stay zero',async()=>{
 const f=await fixture();try{
  const before=f.studio.animation.list(f.board.id)[0]!,history=f.studio.animation.history(f.board.id,0).length;
  const preview=await f.studio.animation.correctMotion(f.board.id,0,{action:'preview',revision:f.saved.revision,scope:'selected',targets:['actor'],operation:'adjust',intensity:1.5,safeMargin:0}) as any;
  assert.equal(preview.providerCalls,0);assert.equal(f.studio.animation.history(f.board.id,0).length,history);assert.deepEqual(f.studio.animation.list(f.board.id)[0],before);
  await assert.rejects(()=>f.studio.animation.correctMotion(f.board.id,0,{action:'apply',previewToken:preview.previewToken}),/confirm Apply/);
  const applied=await f.studio.animation.correctMotion(f.board.id,0,{action:'apply',previewToken:preview.previewToken,confirm:true,acknowledgeWarnings:true}) as any;
  const after=f.studio.animation.list(f.board.id)[0]!;assert.equal(after.svg,before.svg);assert.equal(after.artworkApproved,true);assert.equal(after.state,'draft');assert.notEqual(after.revision,before.revision);assert.equal(f.studio.animation.history(f.board.id,0).length,history+1);
  f.studio.animation.editMotion(f.board.id,0,{revision:applied.revision,operation:'undo',sourceRevision:before.revision});assert.deepEqual(f.studio.animation.list(f.board.id)[0]?.animation,before.animation);assert.equal(f.calls.length,0);
 }finally{await f.close();}
});

test('stale edits, reset tokens and cancellation cannot publish a preview or overwrite approved motion',async()=>{
 const f=await fixture();try{
  const input={revision:f.saved.revision,scope:'scene',operation:'adjust',intensity:1.5,safeMargin:0};
  const preview=await f.studio.animation.correctMotion(f.board.id,0,input) as any;
  await f.studio.animation.correctMotion(f.board.id,0,{action:'reset',previewToken:preview.previewToken});await assert.rejects(()=>f.studio.animation.correctMotion(f.board.id,0,{action:'apply',previewToken:preview.previewToken,confirm:true,acknowledgeWarnings:true}),/expired/);
  const staged=await f.studio.animation.correctMotion(f.board.id,0,input) as any;
  f.studio.animation.import(f.board.id,0,{revision:f.saved.revision,svg,animation:motion});await assert.rejects(()=>f.studio.animation.correctMotion(f.board.id,0,{action:'apply',previewToken:staged.previewToken,confirm:true,acknowledgeWarnings:true}),/changed/);
  const latest=f.studio.animation.list(f.board.id)[0]!;f.studio.animation.approveArtwork(f.board.id,0,latest.revision);
  const controller=new AbortController();controller.abort(new Error('cancelled'));const count=f.studio.animation.history(f.board.id,0).length;
  await assert.rejects(()=>f.studio.animation.correctMotion(f.board.id,0,{...input,revision:latest.revision},controller.signal),/cancelled/);assert.equal(f.studio.animation.history(f.board.id,0).length,count);assert.equal(f.calls.length,0);
 }finally{await f.close();}
});

test('explicit AI correction uses one shared Phase 2 process model/reasoning assignment and rejects engine-mode escalation',async()=>{
 const f=await fixture();try{
  assert.throws(()=>f.studio.animation.start(f.board.id,0,{revision:f.saved.revision,operation:'refine-motion',targetLayerIds:['actor'],consent:true,correctionMode:'engine'},'animated_svg_generate'),/explicit AI Assisted/);
  const job=f.studio.animation.start(f.board.id,0,{revision:f.saved.revision,operation:'refine-motion',targetLayerIds:['actor'],consent:true,expectedProvider:'fixture',correctionMode:'ai',brief:'Make the gesture clearer'},'animated_svg_generate').job;
  await f.studio.jobs.idle();assert.equal(f.studio.jobs.get(job.id).state,'succeeded',JSON.stringify(f.studio.jobs.get(job.id).error));assert.equal(f.calls.length,1);assert.equal(f.calls[0].model,'correction-exact');assert.equal(f.calls[0].reasoning,'low');assert.equal(f.calls[0].workflowStage,'motionCorrection');
 }finally{await f.close();}
});

test('rotation bounds follow the renderer and empty-space box intersections are not reported as opaque collisions',async()=>{
 const rotated=readMotion({duration:4,tracks:[{target:'actor',property:'rotate',pivot:[0,0],keys:[{time:0,value:0},{time:4,value:90}]}]},drawing);
 const report=await inspectMotion(drawing,rotated,{targets:['actor'],safeMargin:0});assert.ok(Math.abs(report.boxes.actor.at(-1)!.x+35)<0.01);assert.ok(report.warnings.some(w=>w.code==='offscreen'));
 const gap=parseArtwork('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g id="columns"><rect x="10" y="10" width="10" height="20"/><rect x="40" y="10" width="10" height="20"/></g><g id="middle"><rect x="25" y="10" width="10" height="20"/></g></svg>');
 const movement=readMotion({duration:4,tracks:[{target:'columns',property:'translate',keys:[{time:0,value:[0,0]},{time:4,value:[1,0]}]}]},gap);
 const result=await inspectMotion(gap,movement,{targets:['columns','middle'],safeMargin:0});assert.equal(result.warnings.some(w=>w.code==='possible_overlap'),false);
});
