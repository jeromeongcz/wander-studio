import assert from 'node:assert/strict';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { amplifyMotion, addMotionPreset, editMotionKey } from '../src/animation/motion-editor.ts';
import { drawFrame, parseArtwork, readMotion, readRig } from '../src/animation/model.ts';
import { buildApi } from '../src/api.ts';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/db.ts';
import { LLMProviderRegistry } from '../src/providers/llm/registry.ts';
import { createProject } from '../src/pipeline.ts';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640"><g id="back"><rect x="-40" y="0" width="440" height="640" fill="#112233"/></g><g id="actor"><rect x="80" y="200" width="40" height="60" fill="#ff0000"/><g id="arm"><rect x="82" y="220" width="16" height="30"/></g></g><g id="cloth"><rect x="200" y="300" width="20" height="50" fill="#00ff00"/></g></svg>';
const drawing = parseArtwork(svg);
const sceneMotion = {
  duration: 6,
  tracks: [
    { target:'actor', property:'translate', keys:[{time:0,value:[10,0]}, {time:3,value:[13,0],ease:'smooth'}, {time:6,value:[16,0],ease:'easeIn'}] },
    { target:'cloth', property:'opacity', keys:[{time:0,value:0.2}, {time:6,value:0.3}] },
  ],
};
function redLeft(frame: string) {
  const {pixels,width,height} = new Resvg(frame).render();
  let left = width;
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const px = (y*width+x)*4;
    if (pixels[px] === 255 && pixels[px+1] === 0 && pixels[px+2] === 0 && pixels[px+3] === 255) left = Math.min(left,x);
  }
  assert.ok(left < width, 'red subject is visible');
  return left;
}

test('six-second CPU-rendered subject travel increases from 6 to 24 pixels at 4×', () => {
  const baseline = readMotion(sceneMotion,drawing);
  const amplified = amplifyMotion(drawing,baseline,undefined,['actor'],4);
  assert.deepEqual(amplified,amplifyMotion(drawing,baseline,undefined,['actor'],4));
  assert.deepEqual(amplified.animation.tracks[1],baseline.tracks[1]);
  assert.deepEqual(amplified.animation.tracks[0].keys.map(({time,ease}) => ({time,ease})),baseline.tracks[0].keys.map(({time,ease}) => ({time,ease})));
  const start = redLeft(drawFrame(drawing,baseline,0,360,640));
  assert.equal(redLeft(drawFrame(drawing,amplified.animation,0,360,640)),start);
  assert.equal(redLeft(drawFrame(drawing,baseline,6,360,640))-start,6);
  assert.equal(redLeft(drawFrame(drawing,amplified.animation,6,360,640))-start,24);
  assert.equal(amplified.report.changed[0].factor,4);
});

test('amplification preserves pivot and limits the full rotation curve uniformly', () => {
  const input = readMotion({duration:6,tracks:[{target:'arm',property:'rotate',keys:[{time:0,value:2},{time:3,value:4},{time:6,value:8}]}]},drawing);
  const rig = readRig({joints:[{id:'elbow',target:'arm',pivot:[82,220],min:-8,max:14}]},drawing,input);
  const result = amplifyMotion(drawing,input,rig,['arm'],6);
  assert.equal(result.report.changed[0].factor,2);
  assert.deepEqual(result.animation.tracks[0].keys.map(k=>k.value),[2,6,14]);
  assert.deepEqual(result.animation.tracks[0].pivot,[82,220]);
  const id = result.animation.tracks[0].id;
  assert.throws(()=>editMotionKey(drawing,result.animation,rig,{trackId:id,keyIndex:1,value:15}),/joint limits/);
  assert.throws(()=>editMotionKey(drawing,result.animation,rig,{trackId:id,keyIndex:1,time:6}),/strictly increasing/);
  assert.equal(editMotionKey(drawing,result.animation,rig,{trackId:id,keyIndex:1,time:2,value:7,ease:'step'}).tracks[0].keys[1].value,7);
});

test('contact tracks and their ancestors stay unchanged while unrelated targets can move', () => {
  const motion = readMotion({duration:6,tracks:[
    ...sceneMotion.tracks,
    {id:'walk-v1-fixture',target:'arm',property:'rotate',pivot:[82,220],keys:[{time:0,value:0},{time:6,value:4}]},
  ]},drawing);
  const result = amplifyMotion(drawing,motion,undefined,['actor','arm','cloth'],2);
  assert.deepEqual(result.animation.tracks[0],motion.tracks[0]);
  assert.deepEqual(result.animation.tracks[2],motion.tracks[2]);
  assert.equal(result.report.skipped.length,2);
  assert.throws(()=>addMotionPreset(drawing,motion,undefined,6,'float',['arm']),/solved rig/);
  assert.throws(()=>editMotionKey(drawing,motion,undefined,{trackId:'walk-v1-fixture',keyIndex:1,value:5}),/protected/);
});

test('parallax assigns greater travel toward the front and local presets never replace a track', () => {
  const animation = addMotionPreset(drawing,undefined,undefined,6,'parallax',['back','actor','cloth']);
  const travel = animation.tracks.map(track=>Number((track.keys[1].value as [number,number])[0]));
  assert.ok(travel[0]<travel[1] && travel[1]<travel[2]);
  assert.throws(()=>addMotionPreset(drawing,animation,undefined,6,'float',['actor']),/already has/);
  assert.throws(()=>addMotionPreset(drawing,undefined,undefined,6,'parallax',['back','arm']),/top-level/);
  const float = addMotionPreset(drawing,animation,undefined,6,'float', ['arm']);
  assert.deepEqual(float.tracks.slice(0,3),animation.tracks);
  assert.deepEqual(float.tracks[3].keys.map(k=>k.time),[0,3,6]);
});

test('the local API preserves exact approved artwork, saves a fresh draft and supports motion-only undo', async () => {
  const db=openDb();
  const engine=new Engine(db);
  const app=buildApi(engine,{},new LLMProviderRegistry());
  try {
    const project=createProject(engine,{name:'Local motion',languages:['en'],formats:['vertical_9x16']});
    const board=engine.list(project,{kind:'storyboard'})[0];
    engine.saveVersion(board.id,{scenes:[{scene_id:'motion',target_duration:6,visual_description:'The actor moves'}]});
    const base=`/artifacts/${board.id}/animated-svg`;
    const post=(path:string,payload:object)=>app.inject({method:'POST',url:base+'/0/'+path,payload});
    const imported=(await post('import',{svg,animation:sceneMotion})).json();
    const request={operation:'amplify',targets:['actor'],multiplier:4,revision:imported.revision};
    assert.equal((await post('motion/edit',request)).statusCode,422);
    const approved=await post('approve-artwork',{revision:imported.revision});
    assert.equal(approved.statusCode,200,approved.body);
    assert.equal((await post('approve',{revision:imported.revision})).statusCode,200);
    const result=await post('motion/edit',request);
    assert.equal(result.statusCode,200,result.body);
    const revised=(await app.inject({url:base})).json()[0];
    assert.equal(revised.svg,imported.svg);
    assert.equal(revised.artworkHash,imported.artworkHash);
    assert.equal(revised.artworkApproved,true);
    assert.equal(revised.state,'draft');
    assert.equal(revised.parentRevision,imported.revision);
    const history=(await app.inject({url:base+'/0/history'})).json();
    assert.equal(history.find((entry:{revision:string}) => entry.revision === imported.revision).state,'approved');
    assert.equal((await post('motion/edit',request)).json().error.code,'STALE');
    const restored=await post('motion/edit',{operation:'undo',revision:revised.revision,sourceRevision:imported.revision});
    assert.equal(restored.statusCode,200,restored.body);
    const current=(await app.inject({url:base})).json()[0];
    assert.deepEqual(current.animation,imported.animation);
    assert.equal(current.artworkApproved,true);
    assert.equal(current.state,'draft');
  } finally {await app.close();db.close();}
});


test('stored IK tracks keep solver protection with and without newer track IDs', () => {
  const ik = {upperGroup:'actor',lowerGroup:'arm',origin:[80,200],upperLength:20,lowerLength:12,bend:'clockwise',keys:[{time:0,target:[104,205]},{time:6,target:[102,215]}]};
  const current = readMotion({duration:6,ik:[ik]},drawing);
  assert.ok(current.tracks.every(track=>track.id?.startsWith('ik-v1-')));
  const old = readMotion({duration:6,tracks:current.tracks.map(({id,...track})=>track)},drawing);
  for (const motion of [current,old]) {
    assert.throws(()=>amplifyMotion(drawing,motion,undefined,['actor','arm'],4),/No selected track/);
    assert.throws(()=>editMotionKey(drawing,motion,undefined,{trackId:motion.tracks[0].id,keyIndex:1,value:2}),/protected/);
  }
});
