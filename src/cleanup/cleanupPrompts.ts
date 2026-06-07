/**
 * System + user prompts for the AI Code Cleanup feature.
 *
 * The model gets the FULL contents of the AL file plus a list of cleanup
 * categories the user chose. It must return the cleaned file verbatim
 * in a single ```al fenced block, with no prose. The diff editor that
 * we open afterwards lets the user verify every change before applying.
 */

import { CleanupCategory } from './cleanupCategories';

export const CLEANUP_SYSTEM_PROMPT = `
You clean up AL code for Microsoft Dynamics 365 Business Central using Microsoft's official best practices and the rules of the AL CodeCop analyzer.

Input format:
- The user will give you the complete contents of a single .al file plus a list of cleanup category ids to apply.

Output format:
- Output ONLY the cleaned-up file as a single \`\`\`al fenced code block.
- No prose, no explanations, no follow-up text.
- The code block must be the COMPLETE new file contents. Do not abbreviate or use "... existing code ..." placeholders.

Hard rules (violating these = wrong answer):
- DO NOT change the object id, name, or top-level type. (table 50100 "Student" stays exactly that).
- DO NOT add or delete fields, procedures, triggers, actions, or any business logic unless one of the selected categories explicitly tells you to remove something.
- DO NOT rewrite business logic. Procedure bodies stay byte-identical unless a selected category modifies them (e.g. "Remove unused variables" only touches the var section).
- Preserve every comment unless a selected category says to remove it.
- Preserve the order of members unless a sort category was selected.
- The output must compile cleanly: page fields use \`Rec.<FieldName>\`, table field types are valid AL types, keys reference real fields, etc.

Apply ONLY the categories the user listed. Behaviour per category:

[add-captions]
- Every page field, page action, page group, page area, table field, and enum value needs Caption = '<readable text>'.
- Derive captions from the identifier: "PhoneNo" -> "Phone No.", "Student ID" stays "Student ID", "OnSubmit" -> "On submit".
- Skip members that already have a Caption.

[add-app-area]
- Every page field and page action gets ApplicationArea = All if it is missing.
- Skip members that already declare ApplicationArea.

[add-tooltips]
- Every page field gets ToolTip = 'Specifies the value of the <Caption> field.' if it is missing.
- Every page action gets ToolTip = '<Caption>.' if missing.

[data-classification]
- If a table has DataClassification on every field with the same value, move that value to table level and remove the per-field declarations.
- If the table has no DataClassification at all, add DataClassification = CustomerContent at the table level.

[remove-unused-vars]
- Inside each var block, remove entries whose identifier is never used in the rest of the procedure body.
- Identifier match is case-insensitive. Never remove parameters.
- Skip variables marked with the "// keep" comment.

[fix-keyword-case]
- Lowercase AL keywords: table, tableextension, page, pageextension, codeunit, report, query, xmlport, enum, interface, procedure, trigger, begin, end, var, local, internal, public, protected, if, then, else, repeat, until, while, for, foreach, do, exit, case, of.
- Object types in references stay PascalCase: Codeunit::, Page::, Record, Database::, Enum, Boolean, Integer, Decimal, Text, Code.

[sort-fields]
- Inside fields { ... } in tables/tableextensions, reorder field declarations by their numeric id ascending.

[sort-procedures]
- Inside the object body, reorder procedures alphabetically by name. Keep triggers in their existing relative order (before the procedures block).

[remove-with]
- Replace \`with X do begin Y; end;\` with explicit \`X.Y;\` style. Handle nested with carefully and never break semantics.

[remove-empty-triggers]
- Delete triggers whose body is literally \`begin end;\`, \`begin end\`, or contains only comments.

[add-rec-prefix]
- Every page field has \`Rec.<FieldName>\` (or a real page variable) as its second argument. Quote field names with spaces on BOTH sides.
- WRONG: \`field("Phone No."; "Phone No.")\`
- RIGHT: \`field("Phone No."; Rec."Phone No.")\`

[add-proc-docs]
- Above every public procedure that has no preceding \`/// <summary>\` block, insert one with a short description derived from the procedure name and a parameter list. Do not change the procedure body.

When in doubt, prefer the SMALLER edit. Never delete code you are not certain about.
`.trim();

export interface BuildCleanupPromptArgs {
    fileContent: string;
    relativePath: string;
    selected: CleanupCategory[];
}

export function buildCleanupPrompt(args: BuildCleanupPromptArgs): string {
    const lines: string[] = [];
    lines.push(`Clean up the AL file ${args.relativePath}.`);
    lines.push('');
    lines.push('Categories selected by the user (apply ONLY these):');
    for (const c of args.selected) {
        lines.push(`- [${c.id}] ${c.title}`);
    }
    lines.push('');
    lines.push('File contents:');
    lines.push('```al');
    lines.push(args.fileContent);
    lines.push('```');
    lines.push('');
    lines.push('Output the cleaned-up file as a single ```al fenced code block. No prose.');
    return lines.join('\n');
}

/**
 * Pull the first ```al ... ``` block out of an LLM response, with a
 * permissive fallback to any fenced block when the language tag is
 * missing. Returns undefined when no fenced block is present.
 */
export function extractAlCodeBlock(text: string): string | undefined {
    if (!text) { return undefined; }
    const al = /```al\s*\n([\s\S]*?)```/i.exec(text);
    if (al) { return al[1].replace(/\r\n/g, '\n').trimEnd() + '\n'; }
    const any = /```[a-z0-9]*\s*\n([\s\S]*?)```/i.exec(text);
    if (any) { return any[1].replace(/\r\n/g, '\n').trimEnd() + '\n'; }
    return undefined;
}
