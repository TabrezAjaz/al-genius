import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';

export interface OllamaGenerateRequest {
    model: string;
    prompt: string;
    system?: string;
    stream?: boolean;
    /** How long Ollama keeps the model loaded in VRAM after this request.
     *  Default Ollama behaviour unloads after 5m, which means a cold reload
     *  on every chat turn after a short pause. We keep it warm for 30m. */
    keep_alive?: string;
    options?: {
        temperature?: number;
        num_predict?: number;
        num_ctx?: number;
        top_p?: number;
        top_k?: number;
        stop?: string[];
    };
}

export interface OllamaChatMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface OllamaChatRequest {
    model: string;
    messages: OllamaChatMessage[];
    stream?: boolean;
    keep_alive?: string;
    options?: {
        temperature?: number;
        num_predict?: number;
        num_ctx?: number;
        top_p?: number;
        top_k?: number;
        stop?: string[];
    };
}

export interface OllamaResponse {
    model: string;
    response: string;
    done: boolean;
}

export interface OllamaChatResponse {
    model: string;
    message: OllamaChatMessage;
    done: boolean;
}

export interface OllamaModel {
    name: string;
    size: number;
    digest: string;
    modified_at: string;
}

export class OllamaClient {
    private endpoint: string;
    private model: string;

    constructor() {
        const config = vscode.workspace.getConfiguration('alGenius');
        this.endpoint = config.get<string>('ollamaEndpoint', 'http://localhost:11434');
        this.model = config.get<string>('model', 'deepseek-coder-v2:latest');
    }

    private getConfig() {
        const config = vscode.workspace.getConfiguration('alGenius');
        this.endpoint = config.get<string>('ollamaEndpoint', 'http://localhost:11434');
        this.model = config.get<string>('model', 'deepseek-coder-v2:latest');
        return config;
    }

    /** Build the `options` object sent on every Ollama request. Reads
     *  speed-related settings so users can dial latency vs. quality.
     *  Per-request overrides (from LlmOptions) take priority over settings. */
    private buildOptions(overrides?: { temperature?: number; maxTokens?: number; contextWindow?: number }): NonNullable<OllamaGenerateRequest['options']> {
        const config = vscode.workspace.getConfiguration('alGenius');
        return {
            temperature: overrides?.temperature ?? config.get<number>('temperature', 0.3),
            num_predict: overrides?.maxTokens ?? config.get<number>('maxTokens', 1024),
            // CRITICAL: num_ctx must be large enough to hold the system prompt or
            // Ollama truncates context every turn and the KV cache is never reused.
            // AL_SYSTEM_PROMPT alone is ~3000 tokens, so 2048 was causing full
            // re-evaluation on every single turn (→ 100s latency).
            // Non-AL fast path passes contextWindow=1024 for tiny prompts.
            num_ctx: overrides?.contextWindow ?? config.get<number>('contextWindow', 8192),
            top_p: 0.9,
            top_k: 40
        };
    }

    /** Keep model loaded in VRAM between turns. Without this, Ollama unloads
     *  the model after 5 minutes of idle time, making the next request feel
     *  cold-slow (full reload from disk). 30 minutes is a safe default. */
    private buildKeepAlive(): string {
        return vscode.workspace.getConfiguration('alGenius').get<string>('keepAlive', '30m');
    }

    async isAvailable(): Promise<boolean> {
        try {
            const response = await this.httpGet(`${this.endpoint}/api/tags`);
            return response.statusCode === 200;
        } catch {
            return false;
        }
    }

    async listModels(): Promise<OllamaModel[]> {
        try {
            const response = await this.httpGet(`${this.endpoint}/api/tags`);
            if (response.statusCode === 200 && response.body) {
                const data = JSON.parse(response.body);
                return data.models || [];
            }
            return [];
        } catch {
            return [];
        }
    }

    /**
     * Fire-and-forget preload. Sends an empty-prompt request that simply
     * forces Ollama to load the model into VRAM, so the very first user
     * chat doesn't pay the cold-start cost (often 5-20 seconds for a
     * large model). Safe to call on extension activation.
     */
    async preload(): Promise<void> {
        this.getConfig();
        const requestBody = {
            model: this.model,
            prompt: '',
            keep_alive: this.buildKeepAlive(),
            stream: false
        };
        try {
            await this.httpPost(`${this.endpoint}/api/generate`, JSON.stringify(requestBody));
        } catch {
            // Preload is best-effort; never block startup on it.
        }
    }

    async generate(prompt: string, systemPrompt?: string, opts?: { temperature?: number; maxTokens?: number; contextWindow?: number }): Promise<string> {
        this.getConfig();

        const requestBody: OllamaGenerateRequest = {
            model: this.model,
            prompt: prompt,
            system: systemPrompt,
            stream: false,
            keep_alive: this.buildKeepAlive(),
            options: this.buildOptions(opts)
        };

        const response = await this.httpPost(
            `${this.endpoint}/api/generate`,
            JSON.stringify(requestBody)
        );

        if (response.statusCode !== 200) {
            throw new Error(`Ollama API error (${response.statusCode}): ${response.body}`);
        }

        const data = JSON.parse(response.body);
        return data.response || '';
    }

    async chat(messages: OllamaChatMessage[], systemPrompt?: string, opts?: { temperature?: number; maxTokens?: number; contextWindow?: number }): Promise<string> {
        this.getConfig();

        const allMessages: OllamaChatMessage[] = [];
        if (systemPrompt) {
            allMessages.push({ role: 'system', content: systemPrompt });
        }
        allMessages.push(...messages);

        const requestBody: OllamaChatRequest = {
            model: this.model,
            messages: allMessages,
            stream: false,
            keep_alive: this.buildKeepAlive(),
            options: this.buildOptions(opts)
        };

        const response = await this.httpPost(
            `${this.endpoint}/api/chat`,
            JSON.stringify(requestBody)
        );

        if (response.statusCode !== 200) {
            throw new Error(`Ollama API error (${response.statusCode}): ${response.body}`);
        }

        const data = JSON.parse(response.body);
        return data.message?.content || '';
    }

    async *generateStream(prompt: string, systemPrompt?: string, signal?: AbortSignal, opts?: { temperature?: number; maxTokens?: number; contextWindow?: number }): AsyncGenerator<string> {
        this.getConfig();

        const requestBody: OllamaGenerateRequest = {
            model: this.model,
            prompt: prompt,
            system: systemPrompt,
            stream: true,
            keep_alive: this.buildKeepAlive(),
            options: this.buildOptions(opts)
        };

        const url = new URL(`${this.endpoint}/api/generate`);
        const body = JSON.stringify(requestBody);

        yield* this.streamRequest(url, body, signal);
    }

    async *chatStream(messages: OllamaChatMessage[], systemPrompt?: string, signal?: AbortSignal, opts?: { temperature?: number; maxTokens?: number; contextWindow?: number }): AsyncGenerator<string> {
        this.getConfig();

        const allMessages: OllamaChatMessage[] = [];
        if (systemPrompt) {
            allMessages.push({ role: 'system', content: systemPrompt });
        }
        allMessages.push(...messages);

        const requestBody: OllamaChatRequest = {
            model: this.model,
            messages: allMessages,
            stream: true,
            keep_alive: this.buildKeepAlive(),
            options: this.buildOptions(opts)
        };

        const url = new URL(`${this.endpoint}/api/chat`);
        const body = JSON.stringify(requestBody);

        for await (const chunk of this.streamRequest(url, body, signal)) {
            yield chunk;
        }
    }

    private async *streamRequest(url: URL, body: string, signal?: AbortSignal): AsyncGenerator<string> {
        const lib = url.protocol === 'https:' ? https : http;

        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            if (signal?.aborted) { reject(new Error('AbortError')); return; }
            const req = lib.request(
                {
                    hostname: url.hostname,
                    port: url.port,
                    path: url.pathname,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(body),
                    },
                    timeout: 120000,
                },
                resolve
            );
            req.on('error', reject);
            // Wire AbortSignal → destroy the TCP connection immediately.
            signal?.addEventListener('abort', () => req.destroy(new Error('AbortError')));
            req.write(body);
            req.end();
        });

        let buffer = '';

        for await (const chunk of response) {
            if (signal?.aborted) { response.destroy(); return; }
            buffer += chunk.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (!line.trim()) {continue;}
                try {
                    const parsed = JSON.parse(line);
                    const text = parsed.response || parsed.message?.content || '';
                    if (text) {
                        yield text;
                    }
                } catch {
                    // Skip malformed JSON lines
                }
            }
        }

        // Process remaining buffer
        if (buffer.trim()) {
            try {
                const parsed = JSON.parse(buffer);
                const text = parsed.response || parsed.message?.content || '';
                if (text) {
                    yield text;
                }
            } catch {
                // Skip malformed JSON
            }
        }
    }

    private httpGet(urlStr: string): Promise<{ statusCode: number; body: string }> {
        return new Promise((resolve, reject) => {
            const url = new URL(urlStr);
            const lib = url.protocol === 'https:' ? https : http;

            const req = lib.get(
                {
                    hostname: url.hostname,
                    port: url.port,
                    path: url.pathname + url.search,
                    timeout: 10000,
                },
                (res) => {
                    let body = '';
                    res.on('data', (chunk) => (body += chunk));
                    res.on('end', () => resolve({ statusCode: res.statusCode || 0, body }));
                }
            );
            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Request timed out'));
            });
        });
    }

    private httpPost(urlStr: string, body: string): Promise<{ statusCode: number; body: string }> {
        return new Promise((resolve, reject) => {
            const url = new URL(urlStr);
            const lib = url.protocol === 'https:' ? https : http;

            const req = lib.request(
                {
                    hostname: url.hostname,
                    port: url.port,
                    path: url.pathname,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(body),
                    },
                    timeout: 120000,
                },
                (res) => {
                    let responseBody = '';
                    res.on('data', (chunk) => (responseBody += chunk));
                    res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: responseBody }));
                }
            );
            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Request timed out'));
            });
            req.write(body);
            req.end();
        });
    }
}
