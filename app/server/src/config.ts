import type { WorkflowSettings } from './workflow.ts';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { TtsConfig } from './audio/tts.ts';

export interface AppConfig {
  /**
   * Whether Visuals & Animation actions require the creative plan to be approved. Always enforced in the running app (server.ts never sets this and
   * no route can). The older tests of artwork and archives build projects without a creative plan, so inside `node --test` the default is off
   * unless a test passes 'enforce' (creative-gate.test.ts and creative-plan.test.ts do).
   */
  creativeGate?: 'enforce' | 'off';
  /** Application root: holds projects/, shared_assets/ and cache/. */
  root: string;
  workflow?: WorkflowSettings;
  /** Override ffprobe binary (default: Homebrew ffmpeg-full, then PATH). */
  ffprobePath?: string;
  /** Injectable fetch for provider calls (tests mock this; production uses global fetch). */
  fetchFn?: typeof fetch;
  /** TTS binary overrides (Piper models, edge-tts path). Nothing is downloaded automatically. */
  tts?: Omit<TtsConfig, 'ffmpeg'>;
  /** Optional whisper.cpp alignment: binary and a model file YOU downloaded. */
  whisper?: { bin?: string; model?: string };
  /** Optional AI research bridge: path to the Claude Code command (default: found automatically). */
  llm?: { claudeBin?: string };
  /** Persisted global LLM provider selection (active provider id). */
  activeLLMProvider?: string | null;
  /** Fallback provider used only on explicit retry after the active provider fails. */
  fallbackLLMProvider?: string | null;
  /** When no provider is explicitly chosen, prefer a free/local one (Ollama) over Claude. */
  defaultToFreeFirst?: boolean;
  /** Ollama host override (default: http://localhost:11434). */
  ollamaHost?: string;
  /** OpenAI-compatible endpoint configuration. */
  openaiCompatible?: { baseUrl: string; apiKey?: string; model: string };
  /** OpenRouter free models configuration. */
  openrouter?: { apiKey?: string; model: string; imageModel?: string };
  /** Per-stage video production model overrides (used when provider is Claude or OpenRouter). */
  videoModelsProvider?: string | null;
  videoModels?: { research?: string; script?: string; storyboard?: string; direction?: string; motion?: string; animation?: string };
  aiBudgets?: Record<string, { max_calls?: number; max_seconds?: number }>;
  aiReasoning?: Record<string, string>;
  aiProfile?: string;
  /** Model selected for the active provider (Ollama / OpenAI-compatible / OpenRouter). */
  selectedLLMModel?: string | null;
  /** Directories scanned for caption fonts (TTF/OTF). */
  fontDirs?: string[];
  /** Admission limits for the serial CPU-compatible job queue. */
  jobResources?: { minFreeDiskBytes?: number; minFreeMemoryBytes?: number; stallTimeoutMs?: number };
  maxImportBytes: number;
  maxRemoteBytes: number;
  /** End-to-end stock download deadline, including redirects and response streaming. */
  remoteDownloadTimeoutMs?: number;
}

export function defaultRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

export function resolveConfig(c: Partial<AppConfig> = {}): AppConfig {
  return { workflow:c.workflow, root: c.root ?? defaultRoot(), ffprobePath: c.ffprobePath, fetchFn: c.fetchFn, tts: c.tts, whisper: c.whisper, llm: c.llm, activeLLMProvider: c.activeLLMProvider ?? null, fallbackLLMProvider: c.fallbackLLMProvider ?? null, defaultToFreeFirst: c.defaultToFreeFirst ?? false, ollamaHost: c.ollamaHost, openaiCompatible: c.openaiCompatible, openrouter: c.openrouter, videoModels: c.videoModels, aiBudgets: c.aiBudgets, aiReasoning: c.aiReasoning, aiProfile: c.aiProfile, videoModelsProvider: c.videoModelsProvider, selectedLLMModel: c.selectedLLMModel ?? null, fontDirs: c.fontDirs, jobResources: c.jobResources, maxImportBytes: c.maxImportBytes ?? 2 * 1024 ** 3, maxRemoteBytes: c.maxRemoteBytes ?? 25 * 1024 ** 2, remoteDownloadTimeoutMs: c.remoteDownloadTimeoutMs ?? 60_000, creativeGate: c.creativeGate };
}
