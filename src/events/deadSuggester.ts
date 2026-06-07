/**
 * AI-powered "Did you mean" for dead subscribers.
 *
 * Heuristic ranking (deadDetector) gives us the top fuzzy candidates.
 * Then we ask the LLM to pick the single most likely intended
 * replacement, with a confidence rating and a short reason. This is
 * where AL Genius beats a pure indexing tool: the same dead-event
 * problem is solved with semantic understanding, not just string
 * similarity.
 */

import { OllamaClient } from '../ollama/ollamaClient';
import { PublishedEvent } from './eventTypes';
import { SubscriberRef } from './subscriberScanner';

export interface AiSuggestion {
    /** Index into the candidates list, or -1 when AI is unsure. */
    candidateIndex: number;
    confidence: 'high' | 'medium' | 'low';
    reason: string;
}

const AI_SUGGEST_SYSTEM = `
You help Microsoft Dynamics 365 Business Central developers repair broken AL event subscribers.

Given a dead subscriber (its event target no longer exists in the indexed
publishers) and a list of candidate replacement events, pick the SINGLE
candidate most likely intended.

Output STRICTLY a JSON object with this exact shape (no prose, no fences):

{
  "candidateIndex": <integer index into the candidates list, or -1 if uncertain>,
  "confidence": "high" | "medium" | "low",
  "reason": "<one short sentence>"
}

Selection rules:
- Prefer candidates on the SAME host object (most subscribers stay on the
  same codeunit / table / page after a rename).
- Prefer candidates with semantically equivalent names (e.g. OnBeforeXxx -> OnBeforeXxxV2,
  OnRunReturn -> OnAfterRun, OnAfterPost -> OnAfterPostV2).
- If multiple candidates look equally plausible OR none is a good match,
  return candidateIndex = -1 and confidence = "low".
- Never invent a candidate. You may only return an index that already exists.
- Output JSON only.
`.trim();

export async function suggestReplacement(
    client: OllamaClient,
    subscriber: SubscriberRef,
    candidates: PublishedEvent[]
): Promise<AiSuggestion | undefined> {
    if (candidates.length === 0) { return { candidateIndex: -1, confidence: 'low', reason: 'No candidate events were close enough to suggest.' }; }
    if (candidates.length === 1) {
        return { candidateIndex: 0, confidence: 'medium', reason: 'Only one plausible candidate was available.' };
    }

    const prompt = buildPrompt(subscriber, candidates);
    let raw: string;
    try {
        raw = await client.generate(prompt, AI_SUGGEST_SYSTEM);
    } catch {
        return undefined;
    }
    const json = extractJsonObject(raw);
    if (!json) { return undefined; }
    try {
        const parsed = JSON.parse(json);
        const idx = typeof parsed.candidateIndex === 'number' ? parsed.candidateIndex : -1;
        const conf = (parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low')
            ? parsed.confidence
            : 'low';
        const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
        if (idx < -1 || idx >= candidates.length) {
            return { candidateIndex: -1, confidence: 'low', reason: reason || 'AI returned an out-of-range candidate index.' };
        }
        return { candidateIndex: idx, confidence: conf, reason: reason || 'No reason supplied.' };
    } catch {
        return undefined;
    }
}

function buildPrompt(s: SubscriberRef, cands: PublishedEvent[]): string {
    const lines: string[] = [];
    lines.push('Dead subscriber details:');
    lines.push(`- Host object: ${s.targetObjectType} "${s.targetObjectName}"`);
    lines.push(`- Missing event: ${s.targetEventName}`);
    lines.push(`- Handler name in user code: ${s.handlerName}`);
    if (s.handlerParametersText) {
        lines.push(`- Handler params: (${s.handlerParametersText})`);
    }
    lines.push('');
    lines.push('Candidate replacement events:');
    cands.forEach((c, i) => {
        const summary = `${c.kind} on ${c.hostObjectType} "${c.hostObjectName}".${c.name}` +
            (c.parametersText ? ` (${c.parametersText})` : '');
        lines.push(`  [${i}] ${summary}`);
    });
    lines.push('');
    lines.push('Pick the most likely replacement. Output JSON only.');
    return lines.join('\n');
}

/** Tiny brace-balanced JSON extractor (handles models that wrap JSON in prose). */
function extractJsonObject(text: string): string | undefined {
    const start = text.indexOf('{');
    if (start === -1) { return undefined; }
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            if (escape) { escape = false; continue; }
            if (c === '\\') { escape = true; continue; }
            if (c === '"') { inString = false; }
            continue;
        }
        if (c === '"') { inString = true; continue; }
        if (c === '{') { depth++; continue; }
        if (c === '}') {
            depth--;
            if (depth === 0) { return text.slice(start, i + 1); }
        }
    }
    return undefined;
}
