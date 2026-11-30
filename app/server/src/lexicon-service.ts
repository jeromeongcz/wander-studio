import { ulid } from '../../shared/src/index.ts';
import { EngineError } from './engine.ts';
import type { Engine } from './engine.ts';
import type { AppConfig } from './config.ts';
import type { LexiconEntry } from './studios/locales.ts';

/** Pronunciation lexicon per project and language. */
export class LexiconService {
  engine: Engine;
  config: AppConfig;
  constructor(engine: Engine, config: AppConfig) {
    this.engine = engine;
    this.config = config;
  }

  // ---- pronunciation ----
  listLexicon(projectId: string, lang: string): (LexiconEntry & { id: string })[] {
    return (this.engine.db.prepare('SELECT id, term, respelling FROM pronunciation_entries WHERE project_id = ? AND lang_code = ? ORDER BY term').all(projectId, lang) as any[]).map((r) => ({ ...r }));
  }

  /** Changing pronunciation changes how narration is generated, so it marks that language's audio (and downstream) for revision. Display text and other languages are untouched. */
  lexiconChanged(projectId: string, lang: string): string[] {
    const [audio] = this.engine.list(projectId, { kind: 'audio', lang_code: lang });
    return audio ? this.engine.invalidate(audio.id, 'Pronunciation lexicon changed') : [];
  }

  setLexicon(projectId: string, lang: string, term: string, respelling: string) {
    if (!term.trim() || !respelling.trim()) throw new EngineError('VALIDATION', 'term and respelling are required');
    if (!this.engine.getProject(projectId).languages.includes(lang)) throw new EngineError('VALIDATION', `Project has no language ${lang}`);
    return this.engine.tx(() => {
      this.engine.db
        .prepare('INSERT INTO pronunciation_entries (id, project_id, lang_code, term, respelling, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(project_id, lang_code, term) DO UPDATE SET respelling = excluded.respelling')
        .run(ulid(), projectId, lang, term.trim(), respelling.trim(), new Date().toISOString());
      return { invalidated: this.lexiconChanged(projectId, lang) };
    });
  }

  deleteLexicon(entryId: string) {
    return this.engine.tx(() => {
      const e = this.engine.db.prepare('SELECT project_id, lang_code FROM pronunciation_entries WHERE id = ?').get(entryId) as { project_id: string; lang_code: string } | undefined;
      if (!e) throw new EngineError('NOT_FOUND', 'Lexicon entry not found');
      this.engine.db.prepare('DELETE FROM pronunciation_entries WHERE id = ?').run(entryId);
      return { invalidated: this.lexiconChanged(e.project_id, e.lang_code) };
    });
  }
}
