import { createHash } from 'node:crypto';
import type { Engine } from './engine.ts';
import { sceneDirectionFingerprint, fingerprint } from './dependencies.ts';

export interface ResourceNode {
  artifactId?:string; sceneId?:string; component?:string; id:string; kind:string; version:string; fingerprint:string; inputs:Record<string,string>; stale:boolean; protected:boolean;
}

/** Read existing immutable media/package revisions rather than introducing a second asset store. */
export function resourceGraph(engine:Engine, projectId:string):ResourceNode[] {
  const nodes:ResourceNode[]=[];
  const add=(id:string,kind:string,version:string,value:unknown,inputs:Record<string,string>={},stale=false,protectedAsset=false)=>{
    const node={id,kind,version,fingerprint:fingerprint(value),inputs,stale,protected:protectedAsset};nodes.push(node);return node;
  };
  for(const row of engine.db.prepare('SELECT * FROM assets WHERE project_id=?').all(projectId) as any[]) {
    add(`media:${row.id}`,row.type,row.id,{sha256:row.sha256,focal:[row.focal_x,row.focal_y],license:JSON.parse(row.license_json)}, {},false,row.approval_status==='approved');
  }
  for(const row of engine.db.prepare('SELECT * FROM audio_clips WHERE project_id=?').all(projectId) as any[]) {
    add(`audio:${row.id}`,row.kind,row.id,{sha256:row.sha256,duration:row.duration_seconds});
  }
  for(const row of engine.db.prepare('SELECT * FROM renders WHERE project_id=?').all(projectId) as any[]) {
    add(`render:${row.id}`,'assembly_render',row.id,{sha256:row.sha256,timeline_hash:row.timeline_hash}, {timeline:row.timeline_hash});
  }
  for(const row of engine.db.prepare('SELECT s.* FROM animated_svg_scenes s JOIN artifacts a ON a.id=s.storyboard_id WHERE a.project_id=?').all(projectId) as any[]) {
    const e=JSON.parse(row.package_json), storyboard=engine.get(row.storyboard_id);
    const content=engine.getContent(storyboard.id) as any;
    const scene=content?.scenes?.find((s:any)=>s.scene_id===row.scene_id);
    const key=`animated:${row.storyboard_id}:${row.scene_id}`;
    const direction=sceneDirectionFingerprint(engine,storyboard,row.scene_id);
    const {scene_id:_scene,order_index:_order,...legacyScene}=scene??{};
    const format=(engine.getProject(projectId).settings.formats as string[]|undefined)?.[0]??'vertical_9x16';
    // Legacy records used insertion-order JSON hashing. Preserve that exact contract during migration.
    const legacyHash=createHash('sha256').update(JSON.stringify({format,scene:legacyScene})).digest('hex');
    const stale=e.dependencyInputs ? e.dependencyInputs.direction!==direction : !e.sourceFingerprint || e.sourceFingerprint!==legacyHash;
    const refs:Record<string,string>={};
    if(e.artworkSource) refs[`reference:${e.artworkSource.assetId??e.artworkSource.revision}`]=e.artworkSource.sha256;
    for(const ref of Array.isArray(e.scene?.reused)?e.scene.reused:[]) refs[`reference:${ref.id}`]=ref.version;
    for(const placed of Array.isArray(e.scene?.characterPlacements)?e.scene.characterPlacements:[]) refs[`character:${placed.libraryId}`]=placed.sourceRevision;
    const art=add(key+':artwork','layered_artwork',e.revision,e.svg,{[storyboard.id]:direction,...refs},stale,e.artworkApproved===true);
    const rig=e.rig?add(key+':rig','rigging',e.revision,e.rig,{[art.id]:art.fingerprint},stale,e.state!=='draft'):undefined;
    const motionDirection=fingerprint({direction,duration:scene?.target_duration,animation:scene?.animation_plan});
    const motionStale=stale||!!e.dependencyInputs&&e.dependencyInputs.motion!==motionDirection;
    const motion=e.animation?add(key+':motion','motion',e.revision,e.animation,{[art.id]:art.fingerprint,...(rig?{[rig.id]:rig.fingerprint}:{}),[storyboard.id]:motionDirection},motionStale,e.state!=='draft'):undefined;
    if(e.video)add(key+':render','scene_render',e.revision,{video:e.video,sha256:e.verifiedOutput?.sha256},{[motion?.id??art.id]:motion?.fingerprint??art.fingerprint},motionStale,e.state==='attached');
    for(const resource of nodes.filter(n=>n.id.startsWith(key+':')))Object.assign(resource,{artifactId:storyboard.id,sceneId:row.scene_id,component:resource.id.slice(key.length+1)});
    for(const [ref,hash] of Object.entries(refs)) if(!nodes.some(n=>n.id===ref)) add(ref,'character_reference',hash,hash,{},false,true);
  }
  return nodes;
}
