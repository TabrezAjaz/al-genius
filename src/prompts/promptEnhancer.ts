/**
 * Prompt enhancer: takes a casual / short / vague user request and rewrites it
 * as a precise, unambiguous AL task specification before sending it to the
 * main code-generation model.
 *
 * This solves a common failure mode where the model fills in unrequested
 * details (extra variables, HTTP boilerplate, etc.) because the original
 * prompt was too sparse to constrain it.
 */

import { OllamaClient } from '../ollama/ollamaClient';

export const PROMPT_ENHANCER_SYSTEM = `You rewrite vague AL / Business Central code requests into precise specifications for a code-generation model.

Output ONLY the rewritten request as a single short paragraph. No preamble, no markdown, no quotes, no headings, no explanations.

CRITICAL OBJECT-TYPE PRESERVATION (violating these = wrong answer):
- NEVER change the AL object type the user asked for.
- If the user says "page", the spec must say "new page" (NOT "page extension" or "pageextension").
- If the user says "table", keep it "table" (NOT "tableextension").
- If the user says "codeunit", keep it "codeunit". Same for report, query, xmlport, enum, interface, permissionset.
- Only use the word "extension" / "pageextension" / "tableextension" / "enumextension" when the user EXPLICITLY wrote those exact words (or "extend", "add field to existing", "addafter", "modify existing", etc.).
- "Create a page for this table" => NEW page object with SourceTable = "<that table>". Never a pageextension.
- "Add a field to Customer" with no other hint => tableextension only if the table is a base BC table; otherwise prefer modifying the existing table directly.
- If unsure between extension vs new object, default to NEW object.

Rewriting rules:
- Identify WHAT to create or modify (action, field, table, procedure, page, codeunit, etc.). Keep the object type verbatim.
- Identify WHERE it goes (which object, which section: actions{}, fields{}, layout{}, etc.) if it can be inferred.
- Identify the EXACT behavior expected, no more.
- Explicitly state what must be OMITTED. Examples to use when relevant:
  * "Declare only the variables actually used."
  * "Do not add HTTP, JSON, Record, or any helper variables that are not needed."
  * "Do not add error handling, logging, or extra procedures unless asked."
  * "Do not copy patterns from surrounding code."
  * "Do not invent base objects that may not exist - if creating a new page, do not extend a page that has not been provided."
- Preserve every literal value the user gave (strings, numbers, object names, field names) verbatim, including quotes and punctuation.
- Preserve the user's intent language exactly. Do not invent new requirements.
- If the user wrote in Hindi/Hinglish/another language, restate the requirement in English but keep literal strings verbatim AND keep the object type they specified.
- Keep the rewrite to 2-5 sentences, plain prose, no lists.
- If the original request is already precise and complete, return it unchanged.`;

/**
 * Optional hints derived from the user's editor that help the enhancer
 * disambiguate "this", "here", "the page", etc.
 */
export interface EnhancerHints {
    activeFilePath?: string;
    activeFileLanguage?: string;
    hasSelection?: boolean;
}

export function buildEnhancerPrompt(raw: string, hints?: EnhancerHints): string {
    const lines: string[] = [];
    lines.push('Rewrite the following user request as a precise AL task specification.');
    lines.push('');
    lines.push('User request:');
    lines.push('"""');
    lines.push(raw);
    lines.push('"""');
    if (hints?.activeFilePath) {
        lines.push('');
        lines.push(`Editor context: the user is currently editing ${hints.activeFilePath}` +
            (hints.hasSelection ? ' (with an active selection).' : '.'));
    }
    lines.push('');
    lines.push('Rewritten specification (single paragraph, no preamble):');
    return lines.join('\n');
}

/**
 * Cleans up a model's enhanced-prompt output: strips wrapping quotes, common
 * preambles, and stray markdown. Falls back to the original text if cleaning
 * leaves an empty string.
 */
export function cleanEnhancedPrompt(raw: string, original: string): string {
    let text = raw.trim();

    // Strip leading "Rewritten:", "Enhanced:", "Specification:" preambles.
    text = text.replace(/^(rewritten(\s+specification)?|enhanced(\s+prompt)?|specification|output|result)\s*:\s*/i, '');

    // Strip surrounding triple-quotes or single/double quotes if the whole
    // response is wrapped in them.
    text = text.replace(/^"""\s*([\s\S]*?)\s*"""$/, '$1');
    text = text.replace(/^["'`]([\s\S]*)["'`]$/, '$1');

    // Strip a single leading bullet/dash if the model produced a list-like output.
    text = text.replace(/^[-*]\s+/, '');

    text = text.trim();
    return text.length > 0 ? text : original;
}

/**
 * Calls the LLM to enhance a user prompt. Returns the original prompt on any
 * failure so chat never breaks because of the enhancer.
 *
 * Skips enhancement automatically for very long prompts (already detailed) and
 * for prompts that look like full specifications (start with "Generate", contain
 * fenced code, etc.).
 */
export async function enhanceUserPrompt(
    client: OllamaClient,
    raw: string,
    hints?: EnhancerHints
): Promise<string> {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return raw;
    }
    // Skip very long prompts - likely already detailed enough.
    if (trimmed.length > 600) {
        return raw;
    }
    // Skip prompts that contain code fences - user already gave structure.
    if (trimmed.includes('```')) {
        return raw;
    }

    try {
        const enhanced = await client.generate(
            buildEnhancerPrompt(raw, hints),
            PROMPT_ENHANCER_SYSTEM
        );
        return cleanEnhancedPrompt(enhanced, raw);
    } catch {
        return raw;
    }
}
