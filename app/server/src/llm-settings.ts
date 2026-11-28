import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import { defaultRoot } from './config.ts';
import type { LLMSettings } from './providers/llm/types.ts';

const SETTINGS_FILE = join(process.env.WANDER_ROOT ?? defaultRoot(), 'data', 'llm-settings.json');

const DEFAULTS: LLMSettings = {
  activeProvider: null,
  fallbackProvider: null,
  defaultToFreeFirst: false,
};

/** Read persisted LLM settings, returning defaults when the file is missing or invalid. */
export async function readLLMSettings(): Promise<LLMSettings> {
  if (!existsSync(SETTINGS_FILE)) return { ...DEFAULTS };
  try {
    const raw = await readFile(SETTINGS_FILE, 'utf8');
    const j = JSON.parse(raw) as Partial<LLMSettings>;
    return { ...DEFAULTS, ...j };
  } catch {
    return { ...DEFAULTS };
  }
}

/** Persist LLM settings to disk, merging over any existing file so unrelated fields (like the OpenRouter key) are never dropped. */
let pendingWrite: Promise<void> = Promise.resolve();

export function writeLLMSettings(settings: LLMSettings): Promise<void> {
  const task = pendingWrite.then(() => persist(settings));
  pendingWrite = task.catch(() => {});
  return task;
}

async function persist(settings: LLMSettings): Promise<void> {
  await mkdir(dirname(SETTINGS_FILE), { recursive: true });
  const existing = await readLLMSettings();
  const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined)) as Partial<LLMSettings>;
  const merged: LLMSettings = { ...existing, ...clean };
  const temp = `${SETTINGS_FILE}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, SETTINGS_FILE);
  } finally {
    await rm(temp, { force: true });
  }
}
