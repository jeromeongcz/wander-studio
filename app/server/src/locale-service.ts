import { ulid } from '../../shared/src/index.ts';
import { resolveWpm, FALLBACK_WPM } from './studios/estimator.ts';
import type { CalibrationSample } from './studios/estimator.ts';
import type { Locale } from './studios/locales.ts';
import { EngineError } from './engine.ts';
import type { Engine } from './engine.ts';
import type { AppConfig } from './config.ts';

const LOCALE_CODE = /^[a-z][a-z0-9_-]{1,15}$/;

/** Registered languages and speaking-speed calibration. */
export class LocaleService {
  engine: Engine;
  config: AppConfig;
  constructor(engine: Engine, config: AppConfig) {
    this.engine = engine;
    this.config = config;
  }

  // ---- locale registry ----
  listLocales(): Locale[] {
    return (this.engine.db.prepare('SELECT * FROM locales ORDER BY builtin DESC, code').all() as unknown as Locale[]).map((l) => ({ ...l }));
  }

  getLocale(code: string): Locale | undefined {
    const l = this.engine.db.prepare('SELECT * FROM locales WHERE code = ?').get(code) as unknown as Locale | undefined;
    return l && { ...l };
  }

  upsertLocale(code: string, name: string, bcp47: string, defaultWpm: number): Locale {
    if (!LOCALE_CODE.test(code)) throw new EngineError('VALIDATION', 'Locale code must be lowercase letters/digits/-/_ (2-16 chars)');
    if (!name.trim() || !bcp47.trim()) throw new EngineError('VALIDATION', 'name and bcp47 are required');
    if (!(defaultWpm >= 60 && defaultWpm <= 300)) throw new EngineError('VALIDATION', 'default_wpm must be between 60 and 300');
    const existing = this.getLocale(code);
    if (existing?.builtin) throw new EngineError('PROTECTED', `Built-in locale ${code} cannot be modified`);
    this.engine.db
      .prepare('INSERT INTO locales (code, name, bcp47, default_wpm, builtin) VALUES (?,?,?,?,0) ON CONFLICT(code) DO UPDATE SET name = excluded.name, bcp47 = excluded.bcp47, default_wpm = excluded.default_wpm')
      .run(code, name.trim(), bcp47.trim(), Math.round(defaultWpm));
    return this.getLocale(code)!;
  }

  assertLocales(codes: string[]) {
    const unknown = codes.filter((c) => !this.getLocale(c));
    if (unknown.length) throw new EngineError('VALIDATION', `Unregistered locale(s): ${unknown.join(', ')}`);
  }

  defaultWpm(lang: string): number {
    return this.getLocale(lang)?.default_wpm ?? FALLBACK_WPM;
  }

  // ---- calibration ----
  samples(lang: string): CalibrationSample[] {
    return this.engine.db.prepare('SELECT words, seconds FROM speech_calibration WHERE lang_code = ? ORDER BY created_at DESC LIMIT 50').all(lang) as unknown as CalibrationSample[];
  }

  addCalibration(lang: string, words: number, seconds: number) {
    if (!(words >= 5) || !(seconds > 0)) throw new EngineError('VALIDATION', 'Calibration needs words >= 5 and seconds > 0');
    this.engine.db.prepare('INSERT INTO speech_calibration (id, lang_code, words, seconds, created_at) VALUES (?,?,?,?,?)').run(ulid(), lang, words, seconds, new Date().toISOString());
    return this.wpm(lang);
  }

  wpm(lang: string) {
    return resolveWpm(lang, this.samples(lang), this.defaultWpm(lang));
  }
}
