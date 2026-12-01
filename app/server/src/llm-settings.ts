import { validateWorkflow } from './workflow.ts';
import { mkdir, readFile, open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { defaultRoot } from './config.ts';
import type { LLMSettings } from './providers/llm/types.ts';

const SETTINGS_FILE = join(process.env.WANDER_ROOT ?? defaultRoot(), 'data', 'llm-settings.json');

const DEFAULTS: LLMSettings = {
  activeProvider: null,
  fallbackProvider: null,
  defaultToFreeFirst: false,
};

type Fields = Record<string, unknown>;

function fields(value: unknown, allowed: string[]): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))) throw new Error('Invalid AI settings fields');
  return value as Fields;
}

function strings(record: Fields, keys: string[]) {
  for (const key of keys) {
    if (record[key] !== undefined && typeof record[key] !== 'string') throw new Error('Invalid AI settings field type');
  }
}

export function isProviderEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}

export const AI_STAGES = ['research', 'script', 'storyboard', 'direction', 'motion', 'animation'];
export const AI_PROFILES = ['economy', 'balanced', 'quality', 'custom'] as const;
export const REASONING = ['low', 'medium', 'high', 'xhigh', 'max'];
export function checkBudgets(value: unknown): void {
  const map = fields(value, AI_STAGES);
  for (const v of Object.values(map)) {
    const b = fields(v, ['max_calls', 'max_seconds']);
    for (const n of Object.values(b)) if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 100000) throw new Error('Invalid AI budget');
  }
}
export function checkReasoning(value: unknown): void {
  const map = fields(value, AI_STAGES);
  for (const v of Object.values(map)) if (typeof v !== 'string' || !REASONING.includes(v)) throw new Error('Invalid reasoning level');
}

function parseSettings(value: unknown): LLMSettings {
  const record = fields(value, ['activeProvider', 'fallbackProvider', 'selectedModel', 'defaultToFreeFirst',
    'workflow', 'ollamaHost', 'openrouter', 'openaiCompatible', 'videoModels', 'videoModelsProvider', 'aiBudgets', 'aiReasoning', 'aiProfile']);
  for (const key of ['activeProvider', 'fallbackProvider', 'selectedModel', 'videoModelsProvider']) {
    if (record[key] !== null) strings(record, [key]);
  }
  if (record.defaultToFreeFirst !== undefined && typeof record.defaultToFreeFirst !== 'boolean') throw new Error('Invalid provider preference');
  if (record.ollamaHost !== undefined && !isProviderEndpoint(record.ollamaHost)) throw new Error('Invalid Ollama endpoint');
  if (record.openaiCompatible !== undefined) {
    const config = fields(record.openaiCompatible, ['baseUrl', 'model', 'apiKey']);
    if (!isProviderEndpoint(config.baseUrl) || typeof config.model !== 'string') throw new Error('Invalid compatible provider settings');
    strings(config, ['apiKey']);
  }
  if (record.openrouter !== undefined) {
    const config = fields(record.openrouter, ['apiKey', 'model', 'imageModel']);
    if (typeof config.model !== 'string') throw new Error('Invalid OpenRouter model');
    strings(config, ['apiKey', 'imageModel']);
  }
  if (record.videoModels !== undefined) {
    const stages = AI_STAGES;
    strings(fields(record.videoModels, stages), stages);
  }
  if (record.aiBudgets !== undefined) checkBudgets(record.aiBudgets);
  if (record.aiReasoning !== undefined) checkReasoning(record.aiReasoning);
  if (record.aiProfile !== undefined && !(AI_PROFILES as readonly unknown[]).includes(record.aiProfile)) throw new Error('Invalid AI profile');
  if(record.workflow!==undefined)record.workflow=validateWorkflow(record.workflow);
  return { ...DEFAULTS, ...record };
}

/** Read persisted LLM settings, returning defaults only when the file is missing; corrupt files fail closed. */
export async function readLLMSettings(): Promise<LLMSettings> {
  try {
    const raw = await readFile(SETTINGS_FILE, 'utf8');
    return parseSettings(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS };
    throw new Error('Could not read AI settings; restore or repair the settings file before continuing');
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
  // `node --test` sets NODE_TEST_CONTEXT. A test must never change the settings of the person's own installation.
  if (process.env.NODE_TEST_CONTEXT && resolve(SETTINGS_FILE) === resolve(defaultRoot(), 'data', 'llm-settings.json')) {
    throw new Error('Refusing to write the real AI settings file during a test; set WANDER_ROOT to a temporary folder first (see test/isolate-root.ts)');
  }
  await mkdir(dirname(SETTINGS_FILE), { recursive: true, mode: 0o700 });
  const existing = await readLLMSettings();
  const clean = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined)) as Partial<LLMSettings>;
  const merged = parseSettings({ ...existing, ...clean });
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
