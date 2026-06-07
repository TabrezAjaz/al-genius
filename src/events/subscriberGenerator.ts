/**
 * AI body generator for AL event subscribers.
 *
 * Given a chosen PublishedEvent and the user's natural-language intent,
 * we ask the LLM to write only the body lines that go between `begin`
 * and `end;`. The signature + attribute are assembled deterministically
 * by subscriberBuilder.ts so the model only has to produce real logic.
 *
 * Restricting the model to just the body keeps it accurate (no risk of
 * generating a malformed `[EventSubscriber]` attribute) and short.
 */

import { OllamaClient } from '../ollama/ollamaClient';
import { PublishedEvent } from './eventTypes';

const SUBSCRIBER_BODY_SYSTEM = `
You write the BODY of an AL event subscriber procedure for Microsoft
Dynamics 365 Business Central.

Output rules:
- Output ONLY the AL statements that go between \`begin\` and \`end;\`.
- DO NOT include the \`begin\` or \`end;\` keywords.
- DO NOT include the [EventSubscriber] attribute or the procedure signature.
- DO NOT wrap your answer in code fences. Plain AL only.
- DO NOT add prose, comments above your code, or follow-up text.
- Use the parameter names exactly as listed in the spec.
- Declare a local \`var\` block only if you actually use new variables, and place it on a line BEFORE \`begin\` is NOT possible here - so use inline \`Rec\` style instead, or declare locals inside the body using \`var\` block.

Wait - in AL the \`var\` block is part of the procedure signature, not the body.
Since you only emit the body, you cannot declare new variables. Therefore:
- Use only the parameters provided.
- Do NOT introduce variables that would need a \`var\` block.
- If the task truly needs a new variable, leave a single TODO comment explaining what's needed and call no methods that require it.

Style rules:
- Keep the body minimal - one or two statements unless the intent clearly needs more.
- Match the parameter case exactly (case-sensitive AL identifiers).
- For Messages use single quotes: \`Message('text');\`.
- For Errors use \`Error('text');\`.
- For inserting into a record use the parameter variable: \`SalesHeader.Insert();\` (only if SalesHeader was a parameter).
- Comments in the body start with \`//\`.
`.trim();

export interface GenerateBodyOptions {
    client: OllamaClient;
    event: PublishedEvent;
    /** The user's natural-language description of what the subscriber should do. */
    intent: string;
}

export async function generateSubscriberBody(opts: GenerateBodyOptions): Promise<string> {
    const prompt = buildBodyPrompt(opts.event, opts.intent);
    const raw = await opts.client.generate(prompt, SUBSCRIBER_BODY_SYSTEM);
    return cleanBody(raw);
}

function buildBodyPrompt(event: PublishedEvent, intent: string): string {
    const lines: string[] = [];
    lines.push('Generate the body for this AL event subscriber.');
    lines.push('');
    lines.push('Event details:');
    lines.push(`- Publisher: ${event.kind} on ${event.hostObjectType} "${event.hostObjectName}" (id ${event.hostObjectId})`);
    lines.push(`- Event name: ${event.name}`);
    if (event.parameters.length > 0) {
        lines.push(`- Parameters (use these exact names):`);
        for (const p of event.parameters) {
            lines.push(`    * ${p.isVar ? 'var ' : ''}${p.declaration}`);
        }
    } else {
        lines.push('- Parameters: (none)');
    }
    lines.push('');
    lines.push('User intent:');
    lines.push('"""');
    lines.push(intent);
    lines.push('"""');
    lines.push('');
    lines.push('Output only the AL statements that go between begin and end;. No fences, no signature, no [EventSubscriber] line.');
    return lines.join('\n');
}

/**
 * Strip stray fences, leading/trailing blank lines, and an accidental
 * `begin` / `end;` if the model included them. We never need them since
 * the assembler wraps the body anyway.
 */
function cleanBody(raw: string): string {
    let txt = raw.trim();
    txt = txt.replace(/^```[a-zA-Z0-9]*\s*\n?/, '').replace(/\n?```\s*$/, '');
    // Drop standalone leading `begin` and trailing `end;` lines if present.
    const lines = txt.split(/\r?\n/);
    while (lines.length && /^\s*begin\s*$/i.test(lines[0])) { lines.shift(); }
    while (lines.length && /^\s*end\s*;\s*$/i.test(lines[lines.length - 1])) { lines.pop(); }
    return lines.join('\n').trim();
}
