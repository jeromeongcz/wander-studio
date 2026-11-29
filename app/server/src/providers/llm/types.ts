import type { EngineError } from '../../engine.ts';

export type LLMKind = 'claude' | 'codex' | 'ollama' | 'openai-compatible' | 'openrouter';

export interface LLMProviderTerms {
  freeTier: string;
  requiresKey: boolean;
  commercialUse: string;
  privacy: string;
  termsUrl?: string;
}

/** Last-known health result for a provider, shown in Settings. */
export interface LLMHealthStatus {
  ok: boolean;
  detail: string;
  latencyMs?: number;
  lastError?: string;
  checkedAt?: string;
}

export interface BaseLLMProvider {
  id: string;
  kind: LLMKind;
  name: string;
  terms: LLMProviderTerms;
  healthCheck(): Promise<LLMHealthStatus>;
  listModels?(): Promise<Array<{ id: string; name: string }>>;
  listImageModels?(): Promise<Array<{ id: string; name: string }>>;
  pullModel?(args: { model: string; onProgress?: (p: { status: string; completed?: number; total?: number; percent?: number }) => void }): Promise<void>;
  deleteModel?(args: { model: string }): Promise<void>;
  signIn?(): Promise<LLMHealthStatus>;
}

/** Result of a streaming text generation. Each chunk is a piece of the answer. */
export interface LLMStreamResult {
  /** Full accumulated text so far (for UI progress display). */
  text: string;
  /** True when this is the final chunk. */
  done: boolean;
}

export interface LLMTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface TextLLMProvider extends BaseLLMProvider {
  supportsTextTokenLimit?: boolean;
  generateText(args: {
    prompt: string;
    model?: string;
    temperature?: number;
    maxOutputTokens?: number;
    /** low | medium | high | xhigh | max; ignored by providers that have no such setting */
    reasoning?: string;
    onUsage?: (usage: LLMTokenUsage) => void;
    tools?: string;        // Claude-only: comma-separated tool names; '' or omitted = no tools
    signal?: AbortSignal;
    onChunk?: (chunk: string) => void; // streaming callback
  }): Promise<string>;
  /** Optional concrete vision support. Callers must only pass images after consent. */
  generateVision?(args: {
    model?: string;
    prompt: string;
    images: readonly Uint8Array[];
    signal?: AbortSignal;
  }): Promise<string>;
}

export type LLMProvider = BaseLLMProvider | TextLLMProvider;

/** Thrown when the active LLM provider cannot perform a text generation. */
export class LLMProviderError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LLMProviderError';
    this.code = code;
  }
}

/** Persisted global LLM settings. */
export interface LLMSettings {
  activeProvider: string | null;
  fallbackProvider: string | null;
  ollamaHost?: string;
  defaultToFreeFirst?: boolean;
  openaiCompatible?: { baseUrl: string; apiKey?: string; model: string };
  openrouter?: { apiKey?: string; model: string; imageModel?: string };
  videoModelsProvider?: string | null;
  videoModels?: { research?: string; script?: string; storyboard?: string; direction?: string; motion?: string; animation?: string };
  /** Per workflow stage: the most AI calls and seconds of AI time one project may use there (AI-01). Absent = no limit. */
  aiBudgets?: Record<string, { max_calls?: number; max_seconds?: number }>;
  /** Per workflow stage: how hard the provider should think. Only providers that support it receive it. */
  aiReasoning?: Record<string, string>;
  /** economy | balanced | quality | custom: the starting point for reasoning effort per stage (explicit stage settings win) */
  aiProfile?: string;
  selectedModel?: string | null;
}
