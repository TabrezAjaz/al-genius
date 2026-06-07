/**
 * Model registry + active-provider manager.
 *
 * Holds:
 *   - the catalogue of known cloud models (gpt-4o, claude-3-5-sonnet, ...)
 *   - any user-added custom OpenAI-compatible endpoints
 *   - which model the user has currently selected (persisted in globalState)
 *
 * Exposes:
 *   - `LlmManager.getInstance()` - singleton bound to the active selection
 *   - `LlmManager.list()` - flat list of every model offered in the picker
 *   - `LlmManager.activate(entry)` - switch the active model
 *   - `LlmManager.getProvider()` - returns the live `LlmProvider` for the
 *     active selection (constructed lazily, re-built when the selection
 *     or its API key changes)
 *
 * The chat panel reads `getProvider()` per turn so model swaps mid-chat
 * take effect immediately.
 */

import * as vscode from 'vscode';
import { LlmProvider, LlmModelInfo } from './llmProvider';
import { OllamaProvider, listOllamaModels } from './providers/ollamaProvider';
import { OpenAiCompatProvider, OpenAiCompatConfig } from './providers/openAiCompatProvider';
import { AnthropicProvider } from './providers/anthropicProvider';
import { getApiKey } from './secretsStore';

/** Single offered model in the picker (one row in the QuickPick). */
export interface ModelEntry {
    /** Unique id within the registry, e.g. 'openai:gpt-4o'. */
    id: string;
    /** Provider family - drives which provider class is constructed. */
    providerId: 'ollama' | 'openai' | 'anthropic' | 'openrouter' | 'groq' | 'deepseek' | 'mistral' | 'together' | 'custom';
    /** Display label for the dropdown, e.g. 'GPT-4o'. */
    label: string;
    /** Vendor / origin name, e.g. 'OpenAI'. */
    vendor: string;
    /** Wire model name sent to the API, e.g. 'gpt-4o-2024-08-06'. */
    model: string;
    /** True for on-device providers. */
    local: boolean;
    /** Optional one-line hint shown under the label. */
    description?: string;
    /** Set on user-added custom endpoints so we can carry their baseUrl. */
    custom?: CustomEndpointConfig;
}

export interface CustomEndpointConfig {
    /** Free-form display name, e.g. 'My company proxy'. */
    name: string;
    /** Base URL up to (but excluding) `/v1/chat/completions`. */
    baseUrl: string;
    /** Wire model name. */
    model: string;
    /** True when the endpoint is on localhost/LAN and needs no key. */
    local?: boolean;
}

const STATE_ACTIVE_MODEL = 'alGenius.llm.activeModel';
const STATE_CUSTOM_ENDPOINTS = 'alGenius.llm.customEndpoints';

/** Built-in cloud catalogue. Local Ollama models are appended at runtime. */
const BUILTIN_CLOUD: ModelEntry[] = [
    // OpenAI
    { id: 'openai:gpt-4o', providerId: 'openai', label: 'GPT-4o', vendor: 'OpenAI', model: 'gpt-4o', local: false, description: 'Flagship multimodal model' },
    { id: 'openai:gpt-4o-mini', providerId: 'openai', label: 'GPT-4o mini', vendor: 'OpenAI', model: 'gpt-4o-mini', local: false, description: 'Fast and cheap' },
    { id: 'openai:gpt-4-turbo', providerId: 'openai', label: 'GPT-4 Turbo', vendor: 'OpenAI', model: 'gpt-4-turbo', local: false },
    { id: 'openai:gpt-3.5-turbo', providerId: 'openai', label: 'GPT-3.5 Turbo', vendor: 'OpenAI', model: 'gpt-3.5-turbo', local: false },

    // Anthropic
    { id: 'anthropic:claude-3-5-sonnet-latest', providerId: 'anthropic', label: 'Claude 3.5 Sonnet', vendor: 'Anthropic', model: 'claude-3-5-sonnet-latest', local: false, description: 'Best-in-class reasoning' },
    { id: 'anthropic:claude-3-5-haiku-latest', providerId: 'anthropic', label: 'Claude 3.5 Haiku', vendor: 'Anthropic', model: 'claude-3-5-haiku-latest', local: false, description: 'Fast and affordable' },
    { id: 'anthropic:claude-3-opus-20240229', providerId: 'anthropic', label: 'Claude 3 Opus', vendor: 'Anthropic', model: 'claude-3-opus-20240229', local: false },

    // Groq (super fast inference)
    { id: 'groq:llama-3.3-70b-versatile', providerId: 'groq', label: 'Llama 3.3 70B', vendor: 'Groq', model: 'llama-3.3-70b-versatile', local: false, description: 'Ultra-fast inference' },
    { id: 'groq:llama-3.1-8b-instant', providerId: 'groq', label: 'Llama 3.1 8B Instant', vendor: 'Groq', model: 'llama-3.1-8b-instant', local: false },

    // DeepSeek API
    { id: 'deepseek:deepseek-chat', providerId: 'deepseek', label: 'DeepSeek Chat', vendor: 'DeepSeek', model: 'deepseek-chat', local: false },
    { id: 'deepseek:deepseek-coder', providerId: 'deepseek', label: 'DeepSeek Coder', vendor: 'DeepSeek', model: 'deepseek-coder', local: false, description: 'Optimised for code' },

    // Mistral
    { id: 'mistral:mistral-large-latest', providerId: 'mistral', label: 'Mistral Large', vendor: 'Mistral', model: 'mistral-large-latest', local: false },
    { id: 'mistral:codestral-latest', providerId: 'mistral', label: 'Codestral', vendor: 'Mistral', model: 'codestral-latest', local: false, description: 'Code-specialised' },

    // OpenRouter (gateway to many models)
    { id: 'openrouter:anthropic/claude-3.5-sonnet', providerId: 'openrouter', label: 'Claude 3.5 Sonnet (via OpenRouter)', vendor: 'OpenRouter', model: 'anthropic/claude-3.5-sonnet', local: false },
    { id: 'openrouter:openai/gpt-4o', providerId: 'openrouter', label: 'GPT-4o (via OpenRouter)', vendor: 'OpenRouter', model: 'openai/gpt-4o', local: false },
    { id: 'openrouter:google/gemini-pro-1.5', providerId: 'openrouter', label: 'Gemini Pro 1.5 (via OpenRouter)', vendor: 'OpenRouter', model: 'google/gemini-pro-1.5', local: false },

    // Together
    { id: 'together:meta-llama/Llama-3-70b-chat-hf', providerId: 'together', label: 'Llama 3 70B Chat', vendor: 'Together AI', model: 'meta-llama/Llama-3-70b-chat-hf', local: false }
];

/** Base URL + path lookup for OpenAI-compatible vendors. */
const OPENAI_COMPAT_ENDPOINTS: Record<string, { baseUrl: string; chatPath?: string }> = {
    openai:     { baseUrl: 'https://api.openai.com' },
    openrouter: { baseUrl: 'https://openrouter.ai/api' },
    groq:       { baseUrl: 'https://api.groq.com/openai' },
    deepseek:   { baseUrl: 'https://api.deepseek.com' },
    mistral:    { baseUrl: 'https://api.mistral.ai' },
    together:   { baseUrl: 'https://api.together.xyz' }
};

export class LlmManager {
    private static instance?: LlmManager;
    private cachedProvider?: LlmProvider;
    private cachedKey?: string;

    static getInstance(context?: vscode.ExtensionContext): LlmManager {
        if (!LlmManager.instance) {
            if (!context) {
                throw new Error('AL Genius: LlmManager must be initialised with a context first.');
            }
            LlmManager.instance = new LlmManager(context);
        }
        return LlmManager.instance;
    }

    private constructor(private readonly context: vscode.ExtensionContext) {}

    /** Currently-selected model entry, or the Ollama default. */
    getActiveEntry(): ModelEntry {
        const stored = this.context.globalState.get<ModelEntry>(STATE_ACTIVE_MODEL);
        if (stored) { return stored; }
        // Default: local Ollama with whatever model is in the user setting.
        const ollamaModel = vscode.workspace.getConfiguration('alGenius').get<string>('model', 'deepseek-coder-v2:latest');
        return {
            id: `ollama:${ollamaModel}`,
            providerId: 'ollama',
            label: ollamaModel,
            vendor: 'Ollama',
            model: ollamaModel,
            local: true
        };
    }

    /** Persist a new selection and invalidate the cached provider. */
    async activate(entry: ModelEntry): Promise<void> {
        await this.context.globalState.update(STATE_ACTIVE_MODEL, entry);
        this.cachedProvider = undefined;
        this.cachedKey = undefined;
    }

    /** UI info for the status bar. */
    getActiveInfo(): LlmModelInfo {
        const e = this.getActiveEntry();
        return {
            providerId: e.providerId,
            model: e.model,
            displayName: e.label,
            local: e.local
        };
    }

    /** Build (or return cached) provider for the active entry. */
    async getProvider(): Promise<LlmProvider> {
        const entry = this.getActiveEntry();
        const key = entry.providerId === 'ollama' || entry.custom?.local ? '' : await getApiKey(entry.providerId);
        // Re-build if the entry or key changed since last build.
        if (this.cachedProvider && this.cachedProvider.id === entry.providerId && this.cachedProvider.model === entry.model && this.cachedKey === key) {
            return this.cachedProvider;
        }
        this.cachedProvider = this.buildProvider(entry, key);
        this.cachedKey = key;
        return this.cachedProvider;
    }

    private buildProvider(entry: ModelEntry, apiKey: string): LlmProvider {
        if (entry.providerId === 'ollama') {
            return new OllamaProvider(entry.model);
        }
        if (entry.providerId === 'anthropic') {
            return new AnthropicProvider({ model: entry.model, apiKey });
        }
        if (entry.providerId === 'custom' && entry.custom) {
            const cfg: OpenAiCompatConfig = {
                id: `custom:${entry.custom.name}`,
                model: entry.custom.model,
                vendor: entry.custom.name,
                baseUrl: entry.custom.baseUrl,
                apiKey,
                local: !!entry.custom.local
            };
            return new OpenAiCompatProvider(cfg);
        }
        const endpoint = OPENAI_COMPAT_ENDPOINTS[entry.providerId];
        if (!endpoint) {
            throw new Error(`AL Genius: Unknown provider ${entry.providerId}`);
        }
        const cfg: OpenAiCompatConfig = {
            id: entry.providerId,
            model: entry.model,
            vendor: entry.vendor,
            baseUrl: endpoint.baseUrl,
            chatPath: endpoint.chatPath,
            apiKey,
            local: false
        };
        return new OpenAiCompatProvider(cfg);
    }

    /**
     * Flat list of every model the user can pick from. Order:
     *   1. Local Ollama models (currently installed)
     *   2. Built-in cloud catalogue (grouped by vendor in the UI)
     *   3. User-added custom endpoints
     */
    async list(): Promise<ModelEntry[]> {
        const local = await listOllamaModels();
        const ollamaEntries: ModelEntry[] = local.map(m => ({
            id: `ollama:${m}`,
            providerId: 'ollama' as const,
            label: m,
            vendor: 'Ollama',
            model: m,
            local: true,
            description: 'Local'
        }));
        const customs = this.getCustomEndpoints().map<ModelEntry>(c => ({
            id: `custom:${c.name}`,
            providerId: 'custom' as const,
            label: `${c.model} (${c.name})`,
            vendor: c.name,
            model: c.model,
            local: !!c.local,
            description: c.local ? 'Local custom endpoint' : 'Custom endpoint',
            custom: c
        }));
        return [...ollamaEntries, ...BUILTIN_CLOUD, ...customs];
    }

    /** Read user-added custom endpoints from globalState. */
    getCustomEndpoints(): CustomEndpointConfig[] {
        return this.context.globalState.get<CustomEndpointConfig[]>(STATE_CUSTOM_ENDPOINTS, []);
    }

    /** Add a custom OpenAI-compatible endpoint and persist it. */
    async addCustomEndpoint(cfg: CustomEndpointConfig): Promise<void> {
        const list = this.getCustomEndpoints().filter(c => c.name !== cfg.name);
        list.push(cfg);
        await this.context.globalState.update(STATE_CUSTOM_ENDPOINTS, list);
        this.cachedProvider = undefined;
    }

    /** Remove a custom endpoint by name. */
    async removeCustomEndpoint(name: string): Promise<void> {
        const list = this.getCustomEndpoints().filter(c => c.name !== name);
        await this.context.globalState.update(STATE_CUSTOM_ENDPOINTS, list);
        this.cachedProvider = undefined;
    }
}
