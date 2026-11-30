import { sceneFingerprints } from './studios/animation-direction.ts';
import { resourceGraph } from './dependency-resources.ts';
import { createHash } from 'node:crypto';
import { canonical, EngineError, type Artifact, type Engine } from './engine.ts';

export const fingerprint = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

/** The storyboard-to-still edge consumes visual direction, not narration, timing or editorial labels. */
export function dependencyContent(source: Artifact, target: Artifact, content: any): unknown {
  if (source.kind === 'storyboard' && target.kind === 'scene_asset') {
    const scene = content?.scenes?.find((s: any) => s.scene_id === target.scene_id);
    return { style_notes: content?.style_notes, scene: scene ? {
      visual_description: scene.visual_description, visual_style: scene.visual_style,
      look: scene.look, asset_type: scene.asset_type,
    } : null };
  }
  if (source.kind === 'animation_direction' && target.kind === 'scene_asset' && target.scene_id) {
    const scene = content?.scenes?.find((s: {scene_id:string}) => s.scene_id === target.scene_id);
    return { ...sceneFingerprints(content ?? null, target.scene_id), mode: scene?.mode ?? content?.mode ?? null };
  }
  return content;
}

/** Only render/artwork-affecting settings belong in dependency keys; provider configuration is excluded. */
export function visualSettings(engine:Engine, storyboard:Artifact, sceneId:string|null) {
  const project=engine.getProject(storyboard.project_id);
  const content=engine.getContent(storyboard.id) as any;
  const scene=content?.scenes?.find((s:any)=>s.scene_id===sceneId);
  return {format:(project.settings.formats as string[]|undefined)?.[0]??'vertical_9x16',captionSpace:project.settings.reserve_caption_space===true,
    ...(scene?.visual_style?{}:{category:project.category})};
}

export function sceneDirectionFingerprint(engine:Engine, storyboard:Artifact, sceneId:string) {
  return fingerprint({direction:dependencyContent(storyboard,{...storyboard,kind:'scene_asset',scene_id:sceneId},engine.getContent(storyboard.id)),settings:visualSettings(engine,storyboard,sceneId)});
}

/** Version-bound input receipts extend the existing DAG; they never replace asset content or approval history. */
export class Dependencies {
  private engine: Engine;
  constructor(engine: Engine) { this.engine = engine; }

  inputs(id: string): Record<string, string> {
    const target = this.engine.get(id);
    const inputs = Object.fromEntries(this.engine.upstreamDirect(id).map(source => [source.id,
      fingerprint(dependencyContent(source, target, this.engine.getContent(source.id)))]));
    const content = this.engine.getContent(id) as any;
    if(target.kind==='scene_asset'){
      const board=this.engine.list(target.project_id,{kind:'storyboard'})[0];
      if(board)inputs[`project:${target.project_id}:visual`]=fingerprint(visualSettings(this.engine,board,target.scene_id));
    }
    for (const link of Array.isArray(content?.assets) ? content.assets : []) {
      const row = this.engine.db.prepare('SELECT sha256,focal_x,focal_y,license_json FROM assets WHERE id=? AND project_id=?').get(link.asset_id,target.project_id);
      inputs[`media:${link.asset_id}`]=fingerprint(row??null);
    }
    for (const list of [content?.chunks,content?.mix?.music,content?.mix?.sfx]) for (const link of Array.isArray(list)?list:[]) {
      const row=this.engine.db.prepare('SELECT sha256,duration_seconds,license_json FROM audio_clips WHERE id=? AND project_id=?').get(link.clip_id,target.project_id);
      inputs[`audio:${link.clip_id}`]=fingerprint(row??null);
    }
    return inputs;
  }

  capture(id: string, version: string) {
    this.engine.db.prepare('INSERT OR REPLACE INTO dependency_receipts(version_id,inputs_json) VALUES (?,?)')
      .run(version, canonical(this.inputs(id)));
  }

  /** Old projects get a baseline before their first edit; existing stale states remain stale. */
  baseline(projectId: string) {
    for (const a of this.engine.list(projectId)) if (a.current_version_id && !this.receipt(a.current_version_id)) this.capture(a.id, a.current_version_id);
  }

  private receipt(version: string): Record<string, string> | null {
    const row = this.engine.db.prepare('SELECT inputs_json FROM dependency_receipts WHERE version_id=?').get(version) as {inputs_json:string}|undefined;
    return row ? JSON.parse(row.inputs_json) : null;
  }

  changed(sourceId: string, before: unknown, after: unknown): Artifact[] {
    const source = this.engine.get(sourceId);
    const direct = this.engine.downstream(sourceId).filter(a => this.engine.upstreamDirect(a.id).some(u => u.id === sourceId));
    const affected = new Map<string, Artifact>();
    for (const target of direct) {
      if (fingerprint(dependencyContent(source,target,before)) === fingerprint(dependencyContent(source,target,after))) continue;
      affected.set(target.id,target);
      for (const child of this.engine.downstream(target.id)) {
        // V3 also routes storyboard through Animation Direction. That path must not
        // invalidate every still: the direct scene-specific storyboard edge decides that.
        if (source.kind === 'storyboard' && target.kind === 'animation_direction' && child.kind === 'scene_asset') continue;
        affected.set(child.id,child);
      }
    }
    return [...affected.values()];
  }

  graph(projectId: string) {
    this.engine.getProject(projectId);
    const nodes = this.engine.list(projectId).map(a => {
      const inputs = this.inputs(a.id), saved = a.current_version_id && this.receipt(a.current_version_id);
      return {...a, fingerprint:fingerprint(this.engine.getContent(a.id)), inputs,
        stale: a.state === 'needs_revision' || !!saved && canonical(saved) !== canonical(inputs),
        tracked:!!saved, protected:a.state === 'approved' || this.engine.versions(a.id).some(v=>v.id===a.current_version_id&&(v.created_by==='user'||!!v.approved_at))};
    });
    // A descendant is stale even when its immediate parent's bytes have not yet been regenerated.
    const staleIds = new Set(nodes.filter(n=>n.stale).map(n=>n.id));
    for (const node of nodes) if (nodes.some(up =>
      staleIds.has(up.id) && !(node.kind === 'scene_asset' && ['storyboard','animation_direction'].includes(up.kind))
      && this.engine.downstream(up.id).some(d => d.id === node.id))) node.stale = true;
    const resources = resourceGraph(this.engine,projectId);
    const snapshot = fingerprint({resources, nodes:nodes.map(a=>({id:a.id,version:a.current_version_id,state:a.state,inputs:a.inputs,stale:a.stale}))});
    return {schemaVersion:1,snapshot,nodes,resources,edges:[...nodes,...resources].flatMap(a=>Object.entries(a.inputs).map(([source,hash])=>({source,target:a.id,fingerprint:hash})))};
  }

  preview(id: string, content: unknown) {
    const a = this.engine.get(id);
    const graph = this.graph(a.project_id);
    const affected = this.changed(id,this.engine.getContent(id),content).map(a=>a.id);
    return {...graph,sourceId:id,affected,retained:graph.nodes.filter(a=>!affected.includes(a.id)).map(a=>a.id)};
  }

  /** Explicit human acceptance of selected unchanged bytes against current inputs. Never auto-approves. */
  revalidate(projectId: string, ids: unknown, snapshot: unknown) {
    return this.engine.tx(()=>{
      const graph = this.graph(projectId);
      if (snapshot !== graph.snapshot) throw new EngineError('STALE_DEPENDENCY','Project changed after preview. Refresh the impact preview.');
      if (!Array.isArray(ids) || !ids.length || !ids.every(id=>typeof id==='string'&&graph.nodes.some(a=>a.id===id&&a.current_version_id))) throw new EngineError('VALIDATION','Select existing assets with saved content');
      const selected = new Set<string>(ids);
      const ordered: string[] = [];
      const visit = (id:string) => {
        if (ordered.includes(id)) return;
        for (const up of this.engine.upstreamDirect(id)) {
          if (selected.has(up.id)) visit(up.id);
          else if (graph.nodes.find(a=>a.id===up.id)?.stale) {
            const target=this.engine.get(id);
            const expected=target.current_version_id && this.receipt(target.current_version_id);
            const retainedDirection=target.kind==='scene_asset' && up.kind==='animation_direction'
              && expected && expected[up.id]===this.inputs(id)[up.id];
            if(!retainedDirection)throw new EngineError('UNMET_DEPENDENCY','Revalidate stale upstream assets first');
          }
        }
        ordered.push(id);
      };
      ids.forEach(visit);
      for (const id of ordered) {
        const a=this.engine.get(id);
        this.capture(id,a.current_version_id!);
        if (a.state==='needs_revision') this.engine.startWork(id);
      }
      return this.graph(projectId);
    });
  }
}
