import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Engine } from '../src/engine.ts';
import { createProject, addScene } from '../src/pipeline.ts';
import { JobRunner } from '../src/jobs.ts';
import { buildApi } from '../src/api.ts';
import { Studio } from '../src/services.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';

function fixture() {
  const db=openDb(), e=new Engine(db), p=createProject(e,{name:'Dependencies',languages:['en','tl'],formats:['vertical_9x16']});
  const board=e.list(p,{kind:'storyboard'})[0];
  const one=addScene(e,p,'One',{sceneId:'one'}), two=addScene(e,p,'Two',{sceneId:'two'});
  const content={style_notes:'ink',scenes:[{scene_id:'one',visual_description:'blue',target_duration:3},{scene_id:'two',visual_description:'green',target_duration:3}]};
  e.saveVersion(board.id,content);
  // Seed all artifacts in topological order, without bypassing approval gates.
  const pending=e.list(p);
  while(pending.length){
    const index=pending.findIndex(a=>e.upstreamDirect(a.id).every(up=>e.get(up.id).state==='approved'));
    assert.ok(index>=0);const [a]=pending.splice(index,1);
    if(a.id!==board.id)e.saveVersion(a.id,{text:a.label});
    e.submitForReview(a.id);e.approve(a.id,{actor:'user'});
  }
  return {db,e,p,board,one,two,content};
}

test('scene-only visual edit precisely retains other stills, audio and approved immutable versions',()=>{
  const {db,e,p,board,one,two,content}=fixture();
  try{
    const approved=e.get(one.assetArtifactId).current_version_id;
    const next=structuredClone(content);next.scenes[0].visual_description='red';
    const preview=e.dependencies.preview(board.id,next);
    assert.ok(preview.affected.includes(one.assetArtifactId));assert.ok(!preview.affected.includes(two.assetArtifactId));
    const saved=e.saveVersion(board.id,next,{reopen:true});
    assert.ok(saved.invalidated.includes(one.assetArtifactId));assert.equal(e.get(two.assetArtifactId).state,'approved');
    assert.equal(e.get(one.assetArtifactId).current_version_id,approved);assert.ok(e.versions(one.assetArtifactId)[0].approved_at);
    assert.equal(e.list(p,{kind:'audio'})[0].state,'approved');
    assert.equal(e.dependencies.graph(p).nodes.find(a=>a.id===one.assetArtifactId)?.stale,true);
  }finally{db.close();}
});

test('audio and editorial metadata changes do not invalidate unrelated scene artwork or provider caches',()=>{
  const {db,e,p,board,one,two,content}=fixture();
  try{
    const next=structuredClone(content) as any;next.scenes[0].title='Rename';next.scenes[0].target_duration=9;next.scenes[0].segment_text='new voice over';
    const changed=e.saveVersion(board.id,next,{reopen:true});
    assert.ok(!changed.invalidated.includes(one.assetArtifactId));assert.ok(!changed.invalidated.includes(two.assetArtifactId));
    const audio=e.list(p,{kind:'audio',lang_code:'en'})[0];e.saveVersion(audio.id,{text:'new audio'},{reopen:true});
    assert.equal(e.get(one.assetArtifactId).state,'approved');assert.equal(e.list(p,{kind:'audio',lang_code:'tl'})[0].state,'approved');
    const before=e.dependencies.graph(p).snapshot;
    const project=e.getProject(p);e.db.prepare('UPDATE projects SET settings_json=? WHERE id=?').run(JSON.stringify({...project.settings,llm:{model:'other'}}),p);
    assert.equal(e.dependencies.graph(p).snapshot,before);
  }finally{db.close();}
});

test('restoration revalidates dependencies selectively and stale skipped dependents remain unapproved',()=>{
  const {db,e,p,board,one,two,content}=fixture();
  try{
    const original=e.get(board.id).current_version_id!;
    const next=structuredClone(content);next.scenes[0].visual_description='red';e.saveVersion(board.id,next,{reopen:true});
    e.restoreVersion(board.id,original);
    const graph=e.dependencies.graph(p);
    const revalidated=e.dependencies.revalidate(p,[one.assetArtifactId],graph.snapshot);
    assert.equal(revalidated.nodes.find(a=>a.id===one.assetArtifactId)?.stale,false);
    assert.equal(e.get(one.assetArtifactId).state,'in_progress');assert.equal(e.get(two.assetArtifactId).state,'approved');
    assert.ok(revalidated.nodes.filter(a=>a.kind==='composition').every(a=>a.stale));
    assert.throws(()=>e.dependencies.revalidate(p,[one.assetArtifactId],graph.snapshot),/changed after preview/);
  }finally{db.close();}
});

test('dependency receipts and resource fingerprints survive database reopen',async()=>{
  const root=await mkdtemp(join(tmpdir(),'wander-deps-')), path=join(root,'db');
  let db=openDb(path), e=new Engine(db);const p=createProject(e,{name:'Durable',languages:['en'],formats:['vertical_9x16']});
  try{
    const a=e.list(p,{kind:'script_base'})[0];e.saveVersion(a.id,{text:'saved'});const before=e.dependencies.graph(p);
    db.close();db=openDb(path);e=new Engine(db);assert.deepEqual(e.dependencies.graph(p),before);
  }finally{db.close();await rm(root,{recursive:true,force:true});}
});

test('independent scene repair retains later successful checkpoints and only repeats the selected scene suffix',async()=>{
  const db=openDb(),e=new Engine(db),p=e.createProject('Repair',['en']);let first=0,second=0;
  const runner=new JobRunner(e,{work:async ctx=>{
    await ctx.checkpoint('sketch:one:validated',{},async()=>++first);
    await ctx.checkpoint('sketch:one:attached',{},async()=>({assetId:'one'}));
    await ctx.checkpoint('sketch:two:validated',{},async()=>++second);
    await ctx.checkpoint('sketch:two:attached',{},async()=>({assetId:'two'}));
    throw new Error('later failure');
  }});
  try{
    const job=runner.enqueue('work',{projectId:p});await runner.idle();
    runner.retry(job.id,{fromStage:'sketch:one:validated'});await runner.idle();assert.deepEqual([first,second],[2,1]);
  }finally{db.close();}
});

test('impact preview rejects concurrent edits and foreign-project selections through the API',async()=>{
  const {db,e,p,board,one}=fixture(), root=await mkdtemp(join(tmpdir(),'wander-dep-api-')),app=buildApi(e,{root});
  try{
    const before=(await app.inject({method:'GET',url:`/projects/${p}/dependencies`})).json();
    const other=e.createProject('Other',['en']), foreign=e.createArtifact({projectId:other,kind:'research',label:'Foreign'});e.saveVersion(foreign,{});
    const denied=await app.inject({method:'POST',url:`/projects/${p}/dependencies/revalidate`,payload:{ids:[foreign],snapshot:before.snapshot}});assert.equal(denied.statusCode,422);
    e.saveVersion(board.id,{scenes:[]},{reopen:true});
    const stale=await app.inject({method:'POST',url:`/projects/${p}/dependencies/revalidate`,payload:{ids:[one.assetArtifactId],snapshot:before.snapshot}});assert.equal(stale.statusCode,409);
  }finally{await app.close();db.close();await rm(root,{recursive:true,force:true});}
});

test('still recovery across restart preserves validated successful assets and reports real counts',async()=>{
  const root=await mkdtemp(join(tmpdir(),'wander-dep-sketch-')), path=join(root,'db');let db=openDb(path),e=new Engine(db);
  const llm=new LLMProviderRegistry(),calls=[0,0];let studio:Studio;
  llm.register({id:'fixture',kind:'claude',name:'Fixture',terms:{freeTier:'',requiresKey:false,commercialUse:'',privacy:''},async healthCheck(){return {ok:true,detail:'ok'};},async generateText({prompt}){
    const n=prompt.includes('scene 1 of 2')?0:1;calls[n]++;
    if(n===1&&calls[n]===1)throw new Error('failed asset');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920"><rect width="1080" height="1920" fill="${n?'green':'blue'}"/></svg>`;
  }});llm.setActive('fixture');studio=new Studio(e,{root},llm);
  try{
    const p=createProject(e,{name:'Scene recovery',languages:['en'],formats:['vertical_9x16']}), board=e.list(p,{kind:'storyboard'})[0];
    e.saveVersion(board.id,{scenes:[{scene_id:'one',target_duration:2,visual_description:'blue'},{scene_id:'two',target_duration:2,visual_description:'green'}]});
    for(const sceneId of ['one','two'])e.createArtifact({projectId:p,kind:'scene_asset',sceneId,label:sceneId});
    const first=studio.sketches.start(board.id).job;await studio.jobs.idle();
    const saved=studio.sketches.list(board.id)[0].asset_id;assert.ok(saved);
    assert.deepEqual(studio.jobs.get(first.id).asset_progress,{completed:1,total:2,unit:'scene artwork'});
    db.close();db=openDb(path);e=new Engine(db);studio=new Studio(e,{root},llm);
    const retry=studio.jobs.retry(first.id);await studio.jobs.idle();
    assert.equal(studio.jobs.get(retry.id).state,'succeeded');assert.deepEqual(calls,[1,2]);assert.equal(studio.sketches.list(board.id)[0].asset_id,saved);
    assert.deepEqual(studio.jobs.get(retry.id).asset_progress,{completed:2,total:2,unit:'scene artwork'});
  }finally{await studio.jobs.idle();db.close();await rm(root,{recursive:true,force:true});}
});

test('cancelling still generation retains approved completed artwork and resumes only the unfinished scene',async()=>{
  const root=await mkdtemp(join(tmpdir(),'wander-dep-cancel-')),db=openDb(),e=new Engine(db),llm=new LLMProviderRegistry(),calls=[0,0];
  let waiting:()=>void=()=>{};const active=new Promise<void>(resolve=>{waiting=resolve;});
  llm.register({id:'fixture',kind:'claude',name:'Fixture',terms:{freeTier:'',requiresKey:false,commercialUse:'',privacy:''},async healthCheck(){return {ok:true,detail:'ok'};},async generateText({prompt,signal}){
    const n=prompt.includes('scene 1 of 2')?0:1;calls[n]++;
    if(n===1&&calls[n]===1){waiting();await new Promise<void>((_,reject)=>{signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true});});}
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920"><rect width="1080" height="1920" fill="${n?'green':'blue'}"/></svg>`;
  }});llm.setActive('fixture');const studio=new Studio(e,{root},llm);
  try{
    const p=createProject(e,{name:'Cancel artwork',languages:['en'],formats:['vertical_9x16']}),board=e.list(p,{kind:'storyboard'})[0];
    e.saveVersion(board.id,{scenes:[{scene_id:'one',target_duration:2,visual_description:'blue'},{scene_id:'two',target_duration:2,visual_description:'green'}]});
    for(const sceneId of ['one','two'])e.createArtifact({projectId:p,kind:'scene_asset',sceneId,label:sceneId});
    const first=studio.sketches.start(board.id).job;await active;
    const saved=studio.sketches.list(board.id)[0].asset_id!;studio.assets.approve(saved);
    studio.jobs.cancel(first.id);await studio.jobs.idle();assert.equal(studio.jobs.get(first.id).state,'cancelled');
    const retry=studio.jobs.retry(first.id);await studio.jobs.idle();
    assert.equal(studio.jobs.get(retry.id).state,'succeeded');assert.deepEqual(calls,[1,2]);
    assert.equal(studio.sketches.list(board.id)[0].asset_id,saved);assert.equal(studio.assets.get(saved).approval_status,'approved');
  }finally{await studio.jobs.idle();db.close();await rm(root,{recursive:true,force:true});}
});

test('concurrent manual asset edit stops publication but retains validated provider checkpoint',async()=>{
  const root=await mkdtemp(join(tmpdir(),'wander-dep-concurrent-')),db=openDb(),e=new Engine(db),llm=new LLMProviderRegistry();let artId='';
  llm.register({id:'fixture',kind:'claude',name:'Fixture',terms:{freeTier:'',requiresKey:false,commercialUse:'',privacy:''},async healthCheck(){return {ok:true,detail:'ok'};},async generateText(){
    e.saveVersion(artId,{manual:'newer edit'});
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920"><rect width="1080" height="1920" fill="blue"/></svg>';
  }});llm.setActive('fixture');const studio=new Studio(e,{root},llm);
  try{
    const p=createProject(e,{name:'Concurrent artwork',languages:['en'],formats:['vertical_9x16']}),board=e.list(p,{kind:'storyboard'})[0];
    e.saveVersion(board.id,{scenes:[{scene_id:'one',target_duration:2,visual_description:'blue'}]});
    artId=e.createArtifact({projectId:p,kind:'scene_asset',sceneId:'one',label:'One'});
    const job=studio.sketches.start(board.id).job;await studio.jobs.idle();const result=studio.jobs.get(job.id);
    assert.equal(result.state,'failed');assert.equal(result.error?.code,'STALE');assert.deepEqual(e.getContent(artId),{manual:'newer edit'});
    assert.ok(result.checkpoints?.some(cp=>cp.stage==='sketch:one:validated'&&cp.state==='complete'));
    assert.deepEqual(result.asset_progress,{completed:0,total:1,unit:'scene artwork'});
  }finally{await studio.jobs.idle();db.close();await rm(root,{recursive:true,force:true});}
});

test('layered artwork revalidation preserves rig and motion bytes, keeps skipped motion stale and requires new review',async()=>{
  const root=await mkdtemp(join(tmpdir(),'wander-dep-layered-')),db=openDb(),e=new Engine(db),studio=new Studio(e,{root});
  try{
    const p=createProject(e,{name:'Layered dependencies',languages:['en'],formats:['vertical_9x16']}),board=e.list(p,{kind:'storyboard'})[0];
    const content={scenes:[{scene_id:'one',target_duration:2,visual_description:'blue'}]};e.saveVersion(board.id,content);
    const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1920"><g id="actor"><rect x="20" y="20" width="200" height="300" fill="blue"/></g></svg>';
    const animation={duration:2,tracks:[{target:'actor',property:'translate',keys:[{time:0,value:[0,0]},{time:2,value:[20,0]}]}]};
    const source=studio.animation.import(board.id,0,{svg,animation});
    content.scenes[0].visual_description='red';e.saveVersion(board.id,content);
    let graph=e.dependencies.graph(p);assert.ok(graph.resources.filter(r=>r.kind==='layered_artwork'||r.kind==='motion').every(r=>r.stale));
    const retained=studio.animation.revalidateComponents(board.id,0,{revision:source.revision,snapshot:graph.snapshot,components:['artwork']});
    assert.equal(retained.svg,source.svg);assert.deepEqual(retained.animation,JSON.parse(JSON.stringify(source.animation)));assert.equal(retained.state,'draft');assert.equal(retained.artworkApproved,false);
    graph=e.dependencies.graph(p);assert.equal(graph.resources.find(r=>r.kind==='layered_artwork')?.stale,false);assert.equal(graph.resources.find(r=>r.kind==='motion')?.stale,true);
    assert.equal(studio.animation.history(board.id,0).length,2);
    const motion=studio.animation.revalidateComponents(board.id,0,{revision:retained.revision,snapshot:graph.snapshot,components:['motion']});
    assert.equal(motion.svg,source.svg);assert.equal(e.dependencies.graph(p).resources.find(r=>r.kind==='motion')?.stale,false);
    assert.equal(motion.state,'draft');
  }finally{await studio.jobs.idle();db.close();await rm(root,{recursive:true,force:true});}
});
