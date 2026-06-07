/**
 * Provider-agnostic LLM interface.
 *
 * Every backend (local Ollama, OpenAI, Anthropic, OpenRouter, Groq, a
 * custom OpenAI-compatible endpoint, etc.) implements this contract so
 * the rest of the extension never has to care which one is active.
 *
 * Shape was chosen to be a strict superset of `OllamaClient` so existing
 * code can be migrated with near-zero changes.
 */

/** Message role - mirrors the OpenAI / Anthropic / Ollama wire format. */
export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
    role: LlmRole;
    content: string;
}

/** Optional generation knobs. Each provider maps them to its own params. */
export interface LlmOptions {
    /** 0 - 1.0. Higher = more creative, lower = more deterministic. */
    temperature?: number;
    /** Max tokens to generate in the response. */
    maxTokens?: number;
    /** Hard-stop strings. Provider ignores when unsupported. */
    stop?: string[];
    /** Top-p nucleus sampling. Provider ignores when unsupported. */
    topP?: number;
    /** KV-cache context window size (tokens). Ollama only; ignored by cloud providers.
     *  Must be ≥ system-prompt length or Ollama truncates and loses the KV cache every turn. */
    contextWindow?: number;
}

/**
 * What the model selector / status bar shows for this provider's
 * currently-active model. Pure UI data, no behaviour.
 */
export interface LlmModelInfo {
    /** Stable provider id, e.g. 'ollama' | 'openai' | 'anthropic'. */
    providerId: string;
    /** Wire model name, e.g. 'gpt-4o' | 'deepseek-coder-v2:latest'. */
    model: string;
    /** Display label for UI, e.g. 'GPT-4o (OpenAI)'. */
    displayName: string;
    /** True when the provider runs entirely on the user's machine. */
    local: boolean;
}

/**
 * Concrete provider. Implementations live under `src/llm/providers/`.
 *
 * Streaming methods return an `AsyncGenerator<string>` of incremental
 * text chunks. Non-streaming methods return the full response.
 */
export interface LlmProvider {
    /** Stable identifier - matches `LlmModelInfo.providerId`. */
    readonly id: string;
    /** Wire model name currently in use. */
    readonly model: string;
    /** Human-readable label for status bar / dropdown. */
    readonly displayName: string;
    /** True for on-device providers (Ollama, LM Studio, etc.). */
    readonly local: boolean;

    /** Quick reachability check. Should NOT throw - return false on error. */
    isAvailable(): Promise<boolean>;

    /** Multi-turn chat completion (non-streaming). */
    chat(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions): Promise<string>;

    /** Multi-turn chat completion (streaming). An optional `AbortSignal`
     *  lets the caller destroy the underlying HTTP connection immediately. */
    chatStream(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions, signal?: AbortSignal): AsyncGenerator<string>;

    /** Single-turn completion (non-streaming). Built on top of chat for most providers. */
    generate(prompt: string, systemPrompt?: string, opts?: LlmOptions): Promise<string>;

    /** Single-turn completion (streaming). */
    generateStream(prompt: string, systemPrompt?: string, opts?: LlmOptions, signal?: AbortSignal): AsyncGenerator<string>;
}

/**
 * Error thrown when an API key is required but not configured. The chat
 * panel catches this specifically and prompts the user to run the
 * `alGenius.configureCloudModels` command.
 */
export class MissingApiKeyError extends Error {
    constructor(public readonly providerId: string, public readonly humanName: string) {
        super(`AL Genius: No API key configured for ${humanName}. Run "AL Genius: Configure Cloud Models" to add one.`);
        this.name = 'MissingApiKeyError';
    }
}
