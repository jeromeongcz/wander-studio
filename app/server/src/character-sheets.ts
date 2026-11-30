// Reusable character identity sheets (CON-01). A sheet has a stable ULID, a name and the traits that make the character recognisable
// (face, hair, clothing, proportions, accessories, expressions, palette), optional references to approved front/side/back views and a
// rig in the shared library, and a lock per trait. The sheet is added, in words, to every drawing request for a scene whose plan names
// the character, so the character starts from the same description everywhere; locked traits are called out as not to change, while a
// deliberate expression or pose change is still allowed. The colours a scene really uses can be compared with a locked palette.
// Fixed rules, no AI. A sheet never changes existing or approved work.
import { ulid } from '../../shared/src/index.ts';
import type { Engine } from './engine.ts';
import { EngineError } from './engine.ts';
import { checkAgainstSpec } from './style-spec.ts';

export const TRAITS = ['face', 'hair', 'clothing', 'proportions', 'accessories'] as const;
export interface CharacterSheet {
  id: string; project_id: string; name: string;
  traits: Partial<Record<(typeof TRAITS)[number], string>> & { expressions?: string[]; palette?: string[] };
  locks: Partial<Record<(typeof TRAITS)[number] | 'palette', boolean>>;
  views: { front?: string; side?: string; back?: string };
  rig_ref: string | null;
  created_at: string; updated_at: string;
}

const bad = (m: string) => new EngineError('VALIDATION', m);
const text = (v: unknown, what: string, max = 200) => { if (typeof v !== 'string' || v.length > max) throw bad(`${what} must be text of at most ${max} characters.`); return v.replace(/\s+/g, ' ').trim(); };

export function validateSheet(input: unknown): Pick<CharacterSheet, 'name' | 'traits' | 'locks' | 'views' | 'rig_ref'> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('A character sheet must be an object.');
  const o = input as Record<string, unknown>;
  const name = text(o.name, 'The name', 60);
  if (!name) throw bad('Name the character.');
  const traits: CharacterSheet['traits'] = {};
  const t = (o.traits ?? {}) as Record<string, unknown>;
  for (const k of TRAITS) if (t[k] !== undefined && t[k] !== '') traits[k] = text(t[k], k);
  if (t.expressions !== undefined) { if (!Array.isArray(t.expressions) || t.expressions.length > 12) throw bad('Expressions are a list of at most 12.'); traits.expressions = t.expressions.map((x) => text(x, 'An expression', 40)).filter(Boolean); }
  if (t.palette !== undefined) { if (!Array.isArray(t.palette) || t.palette.length > 12 || t.palette.some((c) => typeof c !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(c))) throw bad('The palette is up to 12 colours written as #RRGGBB.'); traits.palette = [...new Set((t.palette as string[]).map((c) => c.toLowerCase()))]; }
  const locks: CharacterSheet['locks'] = {};
  for (const [k, v] of Object.entries((o.locks ?? {}) as Record<string, unknown>)) { if (![...TRAITS, 'palette'].includes(k as never) || typeof v !== 'boolean') throw bad(`Cannot lock "${k}".`); if (v) locks[k as keyof CharacterSheet['locks']] = true; }
  const views: CharacterSheet['views'] = {};
  for (const [k, v] of Object.entries((o.views ?? {}) as Record<string, unknown>)) { if (!['front', 'side', 'back'].includes(k)) throw bad('Views are front, side and back.'); if (typeof v === 'string' && v) views[k as 'front'] = text(v, 'A view reference', 80); }
  const rig_ref = o.rig_ref === undefined || o.rig_ref === null || o.rig_ref === '' ? null : text(o.rig_ref, 'The rig reference', 80);
  return { name, traits, locks, views, rig_ref };
}

const row = (r: Record<string, unknown>): CharacterSheet => ({ id: String(r.id), project_id: String(r.project_id), name: String(r.name), traits: JSON.parse(String(r.traits_json)), locks: JSON.parse(String(r.locks_json)), views: JSON.parse(String(r.views_json)), rig_ref: (r.rig_ref as string | null) ?? null, created_at: String(r.created_at), updated_at: String(r.updated_at) });

export class CharacterSheets {
  engine: Engine;
  constructor(engine: Engine) { this.engine = engine; }
  list(projectId: string): CharacterSheet[] { return (this.engine.db.prepare('SELECT * FROM character_sheets WHERE project_id = ? ORDER BY name').all(projectId) as Record<string, unknown>[]).map(row); }
  get(id: string): CharacterSheet { const r = this.engine.db.prepare('SELECT * FROM character_sheets WHERE id = ?').get(id) as Record<string, unknown> | undefined; if (!r) throw new EngineError('NOT_FOUND', 'Character sheet not found.'); return row(r); }
  create(projectId: string, input: unknown): CharacterSheet {
    this.engine.getProject(projectId);
    const s = validateSheet(input);
    if (this.list(projectId).some((x) => x.name.toLowerCase() === s.name.toLowerCase())) throw new EngineError('DUPLICATE', `There is already a character called "${s.name}".`);
    if (this.list(projectId).length >= 40) throw bad('A project holds at most 40 character sheets.');
    const id = ulid(), now = new Date().toISOString();
    this.engine.db.prepare('INSERT INTO character_sheets (id, project_id, name, traits_json, locks_json, views_json, rig_ref, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, projectId, s.name, JSON.stringify(s.traits), JSON.stringify(s.locks), JSON.stringify(s.views), s.rig_ref, now, now);
    return this.get(id);
  }
  update(id: string, input: unknown): CharacterSheet {
    const cur = this.get(id);
    const s = validateSheet(input);
    if (this.list(cur.project_id).some((x) => x.id !== id && x.name.toLowerCase() === s.name.toLowerCase())) throw new EngineError('DUPLICATE', `There is already a character called "${s.name}".`);
    this.engine.db.prepare('UPDATE character_sheets SET name = ?, traits_json = ?, locks_json = ?, views_json = ?, rig_ref = ?, updated_at = ? WHERE id = ?').run(s.name, JSON.stringify(s.traits), JSON.stringify(s.locks), JSON.stringify(s.views), s.rig_ref, new Date().toISOString(), id); // the id never changes
    return this.get(id);
  }
  delete(id: string) { this.get(id); this.engine.db.prepare('DELETE FROM character_sheets WHERE id = ?').run(id); }

  /** The sheets of the characters a scene's plan names, as plain words for a drawing request. */
  textFor(projectId: string, named: string[] | undefined): string {
    if (!named?.length) return '';
    const want = new Set(named.map((n) => n.trim().toLowerCase()));
    const lines = this.list(projectId).filter((c) => want.has(c.name.toLowerCase())).map((c) => {
      const parts = TRAITS.filter((k) => c.traits[k]).map((k) => `${k}: ${c.traits[k]}${c.locks[k] ? ' (locked)' : ''}`);
      if (c.traits.palette?.length) parts.push(`colours: ${c.traits.palette.join(', ')}${c.locks.palette ? ' (locked)' : ''}`);
      if (c.traits.expressions?.length) parts.push(`expressions: ${c.traits.expressions.join(', ')} (changing expression between these is fine)`);
      return `Character "${c.name}" must look the same in every scene. ${parts.join('; ')}.`;
    });
    return lines.join('\n');
  }

  /** For each scene that names a character with a palette, how many of the character's colours the scene's picture actually contains. */
  paletteCoverage(sheet: CharacterSheet, used: { colour: string; count: number }[]): { coverage: number | null; missing: string[]; finding: string | null } {
    const palette = sheet.traits.palette ?? [];
    if (!palette.length) return { coverage: null, missing: [], finding: null };
    const own = checkAgainstSpec(palette.map((c) => ({ colour: c, count: 1 })), { palette: used.map((u) => u.colour).slice(0, 12) });
    const missing = own.off_palette; // character colours with nothing close to them in the scene
    const coverage = Number((1 - missing.length / palette.length).toFixed(2));
    const finding = coverage < 0.5 ? `${sheet.name}'s colours (${missing.slice(0, 4).join(', ')}) hardly appear in this scene${sheet.locks.palette ? ', and the palette is locked' : ''}.` : null;
    return { coverage, missing, finding };
  }
}
