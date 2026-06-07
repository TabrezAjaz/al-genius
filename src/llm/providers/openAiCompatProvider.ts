/**
 * OpenAI-compatible Chat Completions provider.
 *
 * Works with EVERY backend that speaks the OpenAI Chat Completions API:
 *   - OpenAI                (api.openai.com)
 *   - OpenRouter            (openrouter.ai)
 *   - Groq                  (api.groq.com)
 *   - DeepSeek API          (api.deepseek.com)
 *   - Mistral               (api.mistral.ai)
 *   - Together AI           (api.together.xyz)
 *   - Azure OpenAI          (custom endpoint per deployment)
 *   - Local LM Studio / vLLM / text-generation-webui (any localhost OpenAI-compat server)
 *   - User-defined custom endpoints
 *
 * One provider class, many vendors - the only differences are the base
 * URL and the API key header.
 */

import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';
import { LlmMessage, LlmOptions, LlmProvider, MissingApiKeyError } from '../llmProvider';

export interface OpenAiCompatConfig {
    /** Stable id used in the registry, e.g. 'openai' | 'openrouter' | 'groq'. */
    id: string;
    /** Wire model name, e.g. 'gpt-4o' | 'mistralai/mixtral-8x7b'. */
    model: string;
    /** Vendor label for UI, e.g. 'OpenAI' | 'OpenRouter'. */
    vendor: string;
    /** Base URL up to (but excluding) `/chat/completions`. */
    baseUrl: string;
    /** Bearer token. Empty string when not yet configured. */
    apiKey: string;
    /** Optional org / project headers (OpenAI only). */
    organization?: string;
    /** True when the backend runs on localhost / LAN. */
    local?: boolean;
    /** Override the path. Defaults to `/v1/chat/completions`. */
    chatPath?: string;
}

export class OpenAiCompatProvider implements LlmProvider {
    public readonly id: string;
    public readonly model: string;
    public readonly displayName: string;
    public readonly local: boolean;

    constructor(private readonly cfg: OpenAiCompatConfig) {
        this.id = cfg.id;
        this.model = cfg.model;
        this.displayName = `${cfg.model} (${cfg.vendor})`;
        this.local = !!cfg.local;
    }

    async isAvailable(): Promise<boolean> {
        // Cheapest reachability check: HEAD the base URL. Many providers
        // 404 on HEAD which is fine - we only care about TCP reachability.
        try {
            await this.httpRequest('HEAD', new URL(this.cfg.baseUrl), undefined, true);
            return true;
        } catch {
            return false;
        }
    }

    async chat(messages: LlmMessage[], systemPrompt?: string, opts?: LlmOptions): Promise<string> {
        this.requireKey();
        const body = this.buildBody(messages, systemPrompt, opts, false);
        const raw = await this.postJson(body);
        return extractContent(raw);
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
        // Local OpenAI-compatible servers (LM Studio, vLLM) often don't
        // need a key. Only enforce when the provider is remote.
        if (!this.local && !this.cfg.apiKey) {
            throw new MissingApiKeyError(this.id, this.cfg.vendor);
        }
    }

    private buildBody(messages: LlmMessage[], systemPrompt: string | undefined, opts: LlmOptions | undefined, stream: boolean) {
        const wire: { role: string; content: string }[] = [];
        if (systemPrompt) { wire.push({ role: 'system', content: systemPrompt }); }
        for (const m of messages) { wire.push({ role: m.role, content: m.content }); }
        const body: any = {
            model: this.model,
            messages: wire,
            stream
        };
        if (opts?.temperature !== undefined) { body.temperature = opts.temperature; }
        if (opts?.maxTokens !== undefined) { body.max_tokens = opts.maxTokens; }
        if (opts?.topP !== undefined) { body.top_p = opts.topP; }
        if (opts?.stop && opts.stop.length > 0) { body.stop = opts.stop; }
        return body;
    }

    private chatUrl(): URL {
        const base = this.cfg.baseUrl.replace(/\/+$/, '');
        const path = this.cfg.chatPath ?? '/v1/chat/completions';
        return new URL(base + path);
    }

    private headers(): Record<string, string> {
        const h: Record<string, string> = {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
        };
        if (this.cfg.apiKey) { h['Authorization'] = `Bearer ${this.cfg.apiKey}`; }
        if (this.cfg.organization) { h['OpenAI-Organization'] = this.cfg.organization; }
        // OpenRouter best-practice headers (harmless for other vendors)
        if (this.id === 'openrouter') {
            h['HTTP-Referer'] = 'https://github.com/al-genius';
            h['X-Title'] = 'AL Genius';
        }
        return h;
    }

    private async postJson(body: any): Promise<any> {
        const url = this.chatUrl();
        const data = await this.httpRequest('POST', url, JSON.stringify(body));
        try { return JSON.parse(data); }
        catch (e) { throw new Error(`AL Genius: Invalid JSON from ${this.cfg.vendor}: ${data.slice(0, 200)}`); }
    }

    private async *streamPost(body: any, signal?: AbortSignal): AsyncGenerator<string> {
        const url = this.chatUrl();
        const headers = this.headers();
        const isHttps = url.protocol === 'https:';
        const lib = isHttps ? https : http;
        const options: https.RequestOptions = {
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname + url.search,
            method: 'POST',
            headers: { ...headers, 'Content-Length': Buffer.byteLength(JSON.stringify(body)) }
        };

        const queue: string[] = [];
        let done = false;
        let error: Error | undefined;
        let resolver: (() => void) | undefined;

        if (signal?.aborted) { return; }

        const req = lib.request(options, (res) => {
            if (res.statusCode && res.statusCode >= 400) {
                let errBody = '';
                res.on('data', c => errBody += c.toString());
                res.on('end', () => {
                    error = new Error(`AL Genius: ${this.cfg.vendor} returned HTTP ${res.statusCode}: ${errBody.slice(0, 300)}`);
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
                    const payload = line.slice(5).trim();
                    if (payload === '[DONE]') { continue; }
                    try {
                        const parsed = JSON.parse(payload);
                        const delta = parsed?.choices?.[0]?.delta?.content;
                        if (typeof delta === 'string' && delta.length > 0) {
                            queue.push(delta);
                            resolver?.();
                        }
                    } catch { /* keep streaming */ }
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
        req.write(JSON.stringify(body));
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

    private httpRequest(method: string, url: URL, body?: string, ignore404 = false): Promise<string> {
        return new Promise((resolve, reject) => {
            const isHttps = url.protocol === 'https:';
            const lib = isHttps ? https : http;
            const headers = this.headers();
            if (body) { headers['Content-Length'] = String(Buffer.byteLength(body)); }
            const options: https.RequestOptions = {
                hostname: url.hostname,
                port: url.port || (isHttps ? 443 : 80),
                path: url.pathname + url.search,
                method,
                headers
            };
            const req = lib.request(options, (res) => {
                let data = '';
                res.on('data', c => data += c.toString());
                res.on('end', () => {
                    if (res.statusCode && res.statusCode >= 400 && !(ignore404 && res.statusCode === 404)) {
                        reject(new Error(`AL Genius: ${this.cfg.vendor} HTTP ${res.statusCode}: ${data.slice(0, 300)}`));
                        return;
                    }
                    resolve(data);
                });
            });
            req.on('error', reject);
            if (body) { req.write(body); }
            req.end();
        });
    }
}

function extractContent(raw: any): string {
    // OpenAI Chat Completions: choices[0].message.content
    const c = raw?.choices?.[0]?.message?.content;
    if (typeof c === 'string') { return c; }
    // Some vendors wrap content in an array of parts (vision-capable models)
    if (Array.isArray(c)) {
        return c.map((p: any) => p?.text ?? '').join('');
    }
    return '';
}
