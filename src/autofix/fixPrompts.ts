/**
 * Per-error fix prompts for the auto-fix loop.
 *
 * The AI gets the minimum it needs to make a surgical edit: an error
 * code, the message, and a numbered snippet around the offending line.
 * It must output either the replacement code (a single ```al block
 * containing the new version of the offending line, possibly spanning
 * multiple lines) or the literal token NO_FIX_AVAILABLE so the loop
 * can skip the error gracefully.
 */

import { AlDiagnostic, DiagnosticContext } from './diagnosticsScanner';

export const AUTO_FIX_SYSTEM_PROMPT = `
You fix Microsoft Dynamics 365 Business Central AL compile errors.

You receive a single AL diagnostic with an error code, the message and a
small code window. Your job is to output the SMALLEST possible code
change that resolves the error.

Output format:
- A single \`\`\`al fenced code block containing the replacement for the
  offending line (and only the surrounding lines that genuinely need to
  change). Match the indentation of the original line exactly.
- OR the literal token NO_FIX_AVAILABLE (no fences, no quotes) when the
  fix needs business context you do not have.

Hard rules:
- DO NOT echo unrelated lines from the snippet.
- DO NOT rewrite the whole file or whole procedure.
- DO NOT change identifiers, ids or names beyond what the error requires.
- If multiple things look wrong on the line, fix ONLY the issue reported
  by the diagnostic code/message.
- Preserve all existing comments on the affected lines.

Common AL fixes you should recognise:
- AL0118 "name does not exist": add a \`Rec.\` qualifier on a page field
  source expression. Quote field names with spaces on BOTH sides:
  WRONG: \`field("Phone No."; "Phone No.") { }\`
  RIGHT: \`field("Phone No."; Rec."Phone No.") { }\`
- AL0432 / obsolete: replace the deprecated symbol with the documented
  modern equivalent. If unsure, output NO_FIX_AVAILABLE.
- AL0246 / missing reference: add the correct qualifier.
- AA0008 / missing parentheses on method call: add ().
- AA0137 / unused variable: delete that variable's line from its var block.
- AA0228 / missing ApplicationArea: add \`ApplicationArea = All;\` inside
  the field/action property block.
- AS0020 / missing Caption: add \`Caption = '<readable text>';\` inside
  the field/action property block.

When the offending construct cannot be repaired without business
context, output NO_FIX_AVAILABLE. Do not guess.
`.trim();

export function buildAutoFixPrompt(diag: AlDiagnostic, ctx: DiagnosticContext, relativePath: string): string {
    const lines: string[] = [];
    lines.push(`File: ${relativePath}`);
    lines.push(`Error code: ${diag.code || 'unknown'}`);
    lines.push(`Message: ${diag.message}`);
    lines.push(`Offending line: ${diag.line + 1}`);
    lines.push('');
    lines.push('Code window (line ' + (diag.line + 1) + ' is marked with >>>):');
    lines.push('```');
    lines.push(ctx.snippet);
    lines.push('```');
    lines.push('');
    lines.push('Output the replacement code as a single ```al block, or NO_FIX_AVAILABLE.');
    return lines.join('\n');
}

/**
 * Extract the AL replacement block from the LLM response. Returns
 * { fix: <code> } for a normal fix, { skip: true } when the model
 * declined, or undefined when the response is unparseable.
 */
export function parseAutoFixResponse(raw: string): { fix: string } | { skip: true } | undefined {
    if (!raw) { return undefined; }
    const trimmed = raw.trim();
    if (/^NO_FIX_AVAILABLE\b/i.test(trimmed)) { return { skip: true }; }

    const al = /```al\s*\n([\s\S]*?)```/i.exec(raw);
    if (al) { return { fix: stripTrailingNewline(al[1]) }; }
    const any = /```[a-z0-9]*\s*\n([\s\S]*?)```/i.exec(raw);
    if (any) { return { fix: stripTrailingNewline(any[1]) }; }
    return undefined;
}

function stripTrailingNewline(s: string): string {
    return s.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}
