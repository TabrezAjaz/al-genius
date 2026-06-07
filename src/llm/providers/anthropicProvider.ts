/**
 * Anthropic Claude provider.
 *
 * Uses the Messages API at `https://api.anthropic.com/v1/messages`.
 * Differences from OpenAI-compat:
 *   - Auth header is `x-api-key` (not `Authorization: Bearer`)
 *   - System prompt is a top-level `system` field, not a message role
 *   - Streaming uses Server-Sent Events with `event: content_block_delta`
 *   - Always requires `max_tokens`
 */

import * as https from 'https';
import { URL } from 'url';
import { LlmMessage, LlmOptions, LlmProvider, MissingApiKeyError } from '../llmProvider';

export interface AnthropicConfig {
    /** Wire model, e.g. 'claude-3-5-sonnet-latest' | 'claude-3-opus-20240229'. */
    model: string;
    /** API key (sk-ant-...). Empty when not configured. */
    apiKey: string;
    /** Anthropic API version. Sent as `anthropic-version` header. */
    apiVersion?: string;
    /** Base URL override (e.g. for proxies). */
    baseUrl?: string;
}

export class AnthropicProvider implements LlmProvider {
    public readonly id = 'anthropic';
    public readonly local = false;
    public readonly model: string;
    public readonly displayName: string;

    constructor(private readonly cfg: AnthropicConfig) {
        this.model = cfg.model;
        this.displayName = `${cfg.model} (Anthropic)`;
    }

    async isAvailable(): Promise<boolean> {
        // No cheap /ping endpoint - assume reachable if we have a key.
        // Network errors surface lazily on first chat call.
        return !!this.cfg.apiKey;
    }

    async chat(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions): Promise<string> {
        this.requireKey();
        const body = this.buildBody(messages, systemPrompt, opts, false);
        const data = await this.httpPost(body);
        const parsed = JSON.parse(data);
        return extractText(parsed);
    }

    async *chatStream(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions, signal?: AbortSignal): AsyncGenerator<string> {
        this.requireKey();
        const body = this.buildBody(messages, systemPrompt, opts, true);
        yield* this.streamPost(body, signal);
    }

    async generate(prompt: string, systemPrompt?: string, opts?: LlmOptions): Promise<string> {
        return this.chat([{ role: 'user', content: prompt }], systemPrompt, opts);
    }

    async *generateStream(prompt: string, systemPrompt?: string, opts?: LlmOptions, signal?: AbortSignal): AsyncGenerator<string> {
        yield* this.chatStream([{ role: 'user', content: prompt }], systemPrompt, opts, signal);
    }

    // ------------------------------------------------------------------
    // internals
    // ------------------------------------------------------------------

    private requireKey(): void {
        if (!this.cfg.apiKey) {
            throw new MissingApiKeyError(this.id, 'Anthropic');
        }
    }

    private buildBody(messages: LlmMessage[], systemPrompt: string | undefined, opts: LlmOptions | undefined, stream: boolean) {
        // Anthropic disallows the 'system' role inside messages; it must
        // be passed as a top-level field instead.
        const wire = messages
            .filter(m => m.role !== 'system')
            .map(m => ({ role: m.role, content: m.content }));
        const body: any = {
            model: this.model,
            messages: wire,
            max_tokens: opts?.maxTokens ?? 4096,
            stream
        };
        if (systemPrompt) { body.system = systemPrompt; }
        if (opts?.temperature !== undefined) { body.temperature = opts.temperature; }
        if (opts?.topP !== undefined) { body.top_p = opts.topP; }
        if (opts?.stop && opts.stop.length > 0) { body.stop_sequences = opts.stop; }
        return body;
    }

    private endpointUrl(): URL {
        const base = (this.cfg.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
        return new URL(base + '/v1/messages');
    }

    private headers(extra?: Record<string, string>): Record<string, string> {
        return {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'x-api-key': this.cfg.apiKey,
            'anthropic-version': this.cfg.apiVersion ?? '2023-06-01',
            ...extra
        };
    }

    private httpPost(body: any): Promise<string> {
        const url = this.endpointUrl();
        const payload = JSON.stringify(body);
        const headers = { ...this.headers(), 'Content-Length': String(Buffer.byteLength(payload)) };
        const options: https.RequestOptions = {
            hostname: url.hostname,
            port: url.port || 443,
            path: url.pathname,
            method: 'POST',
            headers
        };
        return new Promise((resolve, reject) => {
            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', c => data += c.toString());
                res.on('end', () => {
                    if (res.statusCode && res.statusCode >= 400) {
                        reject(new Error(`AL Genius: Anthropic HTTP ${res.statusCode}: ${data.slice(0, 300)}`));
                        return;
                    }
                    resolve(data);
                });
            });
            req.on('error', reject);
            req.write(payload);
            req.end();
        });
    }

    private async *streamPost(body: any, signal?: AbortSignal): AsyncGenerator<string> {
        const url = this.endpointUrl();
        const payload = JSON.stringify(body);
        const headers = { ...this.headers({ 'Accept': 'text/event-stream' }), 'Content-Length': String(Buffer.byteLength(payload)) };
        const options: https.RequestOptions = {
            hostname: url.hostname,
            port: url.port || 443,
            path: url.pathname,
            method: 'POST',
            headers
        };

        const queue: string[] = [];
        let done = false;
        let error: Error | undefined;
        let resolver: (() => void) | undefined;

        if (signal?.aborted) { return; }

        const req = https.request(options, (res) => {
            if (res.statusCode && res.statusCode >= 400) {
                let errBody = '';
                res.on('data', c => errBody += c.toString());
                res.on('end', () => {
                    error = new Error(`AL Genius: Anthropic HTTP ${res.statusCode}: ${errBody.slice(0, 300)}`);
                    done = true;
                    resolver?.();
                });
                return;
            }
            let buffer = '';
            res.on('data', (chunk: Buffer) => {
                buffer += chunk.toString('utf8');
                let idx: number;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line.startsWith('data:')) { continue; }
                    const payloadStr = line.slice(5).trim();
                    if (!payloadStr || payloadStr === '[DONE]') { continue; }
                    try {
                        const evt = JSON.parse(payloadStr);
                        if (evt?.type === 'content_block_delta' && evt?.delta?.type === 'text_delta') {
                            const text = evt.delta.text;
                            if (typeof text === 'string' && text.length > 0) {
                                queue.push(text);
                                resolver?.();
                            }
                        }
                    } catch { /* keep going */ }
                }
            });
            res.on('end', () => { done = true; resolver?.(); });
            res.on('error', (e) => { error = e; done = true; resolver?.(); });
        });

        req.on('error', (e) => {
            // AbortError from req.destroy() - treat as a clean stop, not an error.
            if (e.message === 'AbortError') { done = true; resolver?.(); return; }
            error = e; done = true; resolver?.();
        });
        // Wire AbortSignal → destroy the TCP connection immediately.
        signal?.addEventListener('abort', () => req.destroy(new Error('AbortError')));
        req.write(payload);
        req.end();

        while (!done || queue.length > 0) {
            if (signal?.aborted && queue.length === 0) { break; }
            if (queue.length > 0) {
                yield queue.shift()!;
                continue;
            }
            await new Promise<void>(r => { resolver = r; });
            resolver = undefined;
        }
        if (error) { throw error; }
    }
}

function extractText(raw: any): string {
    // Anthropic returns content as an array of blocks: [{ type: 'text', text: '...' }]
    if (Array.isArray(raw?.content)) {
        return raw.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
    }
    return '';
}
