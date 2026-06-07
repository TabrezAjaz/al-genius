/**
 * Solution Executor: walks the resolved plan and generates AL code for
 * each object in sequence, feeding the model compact summaries of all
 * previously generated objects so cross-references stay consistent.
 */

import { OllamaClient } from '../ollama/ollamaClient';
import { SOLUTION_EXECUTOR_SYSTEM, buildExecutorPrompt } from './solutionPrompts';
import { ResolvedPlan, ResolvedObject, GeneratedObject } from './solutionTypes';

export interface ExecutorOptions {
    client: OllamaClient;
    plan: ResolvedPlan;
    onProgress?: (index: number, total: number, current: ResolvedObject) => void;
    /** Cancellation hook: return true to stop the loop. */
    isCancelled?: () => boolean;
}

export async function generateSolution(opts: ExecutorOptions): Promise<GeneratedObject[]> {
    const out: GeneratedObject[] = [];
    const total = opts.plan.objects.length;

    for (let i = 0; i < total; i++) {
        if (opts.isCancelled && opts.isCancelled()) { break; }
        const current = opts.plan.objects[i];
        opts.onProgress?.(i, total, current);

        const prompt = buildExecutorPrompt(current, out);
        let raw: string;
        try {
            raw = await opts.client.generate(prompt, SOLUTION_EXECUTOR_SYSTEM);
        } catch (err: any) {
            throw new Error(`Failed generating ${current.type} "${current.name}": ${err?.message ?? err}`);
        }
        const code = extractAlCodeBlock(raw);
        if (!code) {
            // Fall back to the raw response - the user can still review it
            // even if the model forgot the fence.
            out.push({ object: current, code: raw.trim() });
            continue;
        }
        out.push({ object: current, code });
    }
    return out;
}

/**
 * Pull the first \`\`\`al ... \`\`\` block out of an LLM response. If no
 * `al` language tag is present, any fenced block is accepted as a
 * fallback. Returns undefined when no fenced block exists.
 */
export function extractAlCodeBlock(text: string): string | undefined {
    if (!text) { return undefined; }
    // Strict: ```al ... ```
    const al = /```al\s*\n([\s\S]*?)```/i.exec(text);
    if (al) { return al[1].trim(); }
    // Permissive: any fenced block
    const any = /```[a-z0-9]*\s*\n([\s\S]*?)```/i.exec(text);
    if (any) { return any[1].trim(); }
    return undefined;
}
