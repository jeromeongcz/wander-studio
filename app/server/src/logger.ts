import { appendFileSync, mkdirSync, renameSync, statSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { redact } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogSink = (line: string) => void;

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/** Strip what must never be written to a log: credentials (via redact), the user's home folder and e-mail addresses. */
export function scrubText(text: string, home: string | undefined = process.env.HOME): string {
  let out = redact(text) as string;
  if (home && home.length > 1) out = out.replaceAll(home, '~');
  return out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
}

function scrub(value: unknown, home: string | undefined, depth = 0): unknown {
  if (depth > 6) return '[deep]';
  if (typeof value === 'string') return scrubText(value.length > 2000 ? `${value.slice(0, 2000)}…` : value, home);
  if (value instanceof Error) return { name: value.name, message: scrubText(value.message, home), code: (value as { code?: unknown }).code };
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, home, depth + 1));
  if (value && typeof value === 'object') {
    const r = redact(value) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, scrub(v, home, depth + 1)]));
  }
  return value;
}

/** One JSON object per line: {t, level, event, ...fields}. Fields are redacted; request bodies are never passed in. */
export function createLogger(sink: LogSink, opts: { level?: LogLevel; home?: string; now?: () => Date } = {}): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const now = opts.now ?? (() => new Date());
  const home = opts.home ?? process.env.HOME;
  const write = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < min) return;
    try {
      sink(JSON.stringify({ t: now().toISOString(), level, event, ...(scrub(fields ?? {}, home) as object) }));
    } catch {
      /* logging must never break the work */
    }
  };
  return { debug: (e, f) => write('debug', e, f), info: (e, f) => write('info', e, f), warn: (e, f) => write('warn', e, f), error: (e, f) => write('error', e, f) };
}

/** Append-only JSONL file that rotates to `<file>.1` at maxBytes (one previous file kept). */
export function fileSink(file: string, maxBytes = 5 * 1024 * 1024): LogSink {
  mkdirSync(dirname(file), { recursive: true });
  return (line) => {
    try {
      if (existsSync(file) && statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
      appendFileSync(file, `${line}\n`);
    } catch {
      /* a full disk must not take the server down */
    }
  };
}

export const nullLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

// Services that have an Engine but no direct line to the API (usage ledger, research) log through the logger attached to it.
const byEngine = new WeakMap<object, Logger>();
export const attachLogger = (engine: object, logger: Logger): void => { byEngine.set(engine, logger); };
export const loggerFor = (engine: object): Logger => byEngine.get(engine) ?? nullLogger;
