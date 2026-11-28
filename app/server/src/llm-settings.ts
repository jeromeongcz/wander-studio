import { mkdir, readFile, open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { defaultRoot } from './config.ts';
import type { LLMSettings } from './providers/llm/types.ts';

const SETTINGS_FILE = join(process.env.WANDER_ROOT ?? defaultRoot(), 'data', 'llm-settings.json');

const DEFAULTS: LLMSettings = {
  activeProvider: null,
  fallbackProvider: null,
  defaultToFreeFirst: false,
};

/** Read persisted LLM settings, returning defaults only when the file is missing; corrupt files fail closed. */
export async function readLLMSettings(): Promise<LLMSettings> {
  try {
    const raw = await readFile(SETTINGS_FILE, 'utf8');
    const j = JSON.parse(raw) as Partial<LLMSettings>;
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('Invalid settings object');
    return { ...DEFAULTS, ...j };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS };
    throw new Error('Could not read AI settings; restore or repair the settings file before continuing', { cause: error });
  }
}

/** Persist LLM settings to disk, merging over any existing file so unrelated fields (like the OpenRouter key) are never dropped. */
let pendingWrite: Promise<void> = Promise.resolve();

export function writeLLMSettings(
  settings: Partial<LLMSettings> | (() => Partial<LLMSettings>),
  publish?: (settings: Partial<LLMSettings>) => void,
): Promise<void> {
  const makePatch = typeof settings === 'function' ? settings : () => snapshot!;
  const snapshot = typeof settings === 'function' ? undefined : structuredClone(settings);
  const task = pendingWrite.then(async () => {
    const patch = makePatch();
    await persist(patch);
    publish?.(patch);
  });
  pendingWrite = task.catch(() => {});
  return task;
}

async function persist(settings: Partial<LLMSettings>): Promise<void> {
  await mkdir(dirname(SETTINGS_FILE), { recursive: true, mode: 0o700 });
  const existing = await readLLMSettings();
  const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined)) as Partial<LLMSettings>;
  const merged: LLMSettings = { ...existing, ...clean };
  const temp = `${SETTINGS_FILE}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(merged, null, 2), 'utf8');
      await file.sync();
    } finally { await file.close(); }
    await rename(temp, SETTINGS_FILE);
  } finally {
    await rm(temp, { force: true });
  }
}
