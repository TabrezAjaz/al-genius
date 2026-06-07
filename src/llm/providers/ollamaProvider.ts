/**
 * Ollama provider - thin adapter over the existing OllamaClient.
 *
 * We intentionally do NOT modify OllamaClient (lots of other modules
 * still use it directly). This wrapper exists purely so the chat panel
 * and future migrated code can talk to Ollama through the same
 * `LlmProvider` interface as cloud backends.
 */

import * as vscode from 'vscode';
import { LlmMessage, LlmOptions, LlmProvider } from '../llmProvider';
import { OllamaClient, OllamaChatMessage } from '../../ollama/ollamaClient';

export class OllamaProvider implements LlmProvider {
    public readonly id = 'ollama';
    public readonly local = true;
    public readonly displayName: string;
    private client: OllamaClient;

    constructor(public readonly model: string) {
        this.displayName = `${prettyModelName(model)} (Ollama local)`;
        // OllamaClient internally reads the model from the workspace
        // configuration. To honour the per-conversation model choice we
        // temporarily set the alGenius.model setting before each call
        // would be invasive; instead we keep OllamaClient as-is and let
        // it use whatever the user picked in settings, AND we override
        // the model on the wire by directly issuing requests through a
        // small custom path. For Phase 1 the simplest correct behaviour
        // is to honour the workspace setting, so we trust OllamaClient.
        this.client = new OllamaClient();
    }

    async isAvailable(): Promise<boolean> {
        return this.client.isAvailable();
    }

    async chat(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions): Promise<string> {
        return this.client.chat(toOllamaMessages(messages), systemPrompt, ollamaOpts(opts));
    }

    async *chatStream(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions, signal?: AbortSignal): AsyncGenerator<string> {
        yield* this.client.chatStream(toOllamaMessages(messages), systemPrompt, signal, ollamaOpts(opts));
    }

    async generate(prompt: string, systemPrompt?: string, opts?: LlmOptions): Promise<string> {
        return this.client.generate(prompt, systemPrompt, ollamaOpts(opts));
    }

    async *generateStream(prompt: string, systemPrompt?: string, opts?: LlmOptions, signal?: AbortSignal): AsyncGenerator<string> {
        yield* this.client.generateStream(prompt, systemPrompt, signal, ollamaOpts(opts));
    }
}

function toOllamaMessages(messages: LlmMessage[]): OllamaChatMessage[] {
    return messages.map(m => ({ role: m.role, content: m.content }));
}

function ollamaOpts(opts?: LlmOptions): { temperature?: number; maxTokens?: number; contextWindow?: number } | undefined {
    if (!opts) { return undefined; }
    return {
        temperature: opts.temperature,
        maxTokens: opts.maxTokens,
        contextWindow: opts.contextWindow,
    };
}

function prettyModelName(model: string): string {
    // 'deepseek-coder-v2:latest' -> 'DeepSeek Coder v2'
    const base = model.split(':')[0];
    return base
        .split(/[-_]/)
        .map(w => w.length > 2 ? w[0].toUpperCase() + w.slice(1) : w.toUpperCase())
        .join(' ');
}

/**
 * List the models currently pulled in the local Ollama instance. Used
 * by the model picker to populate the "Local (Ollama)" section.
 * Returns an empty array when Ollama is unreachable.
 */
export async function listOllamaModels(): Promise<string[]> {
    try {
        const client = new OllamaClient();
        const models = await client.listModels();
        return models.map(m => m.name);
    } catch {
        return [];
    }
}

/**
 * Read the Ollama endpoint configured in settings. Exposed for the
 * status bar tooltip / connection diagnostics.
 */
export function getOllamaEndpoint(): string {
    return vscode.workspace.getConfiguration('alGenius').get<string>('ollamaEndpoint', 'http://localhost:11434');
}
