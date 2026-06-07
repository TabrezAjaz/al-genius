/**
 * System + user prompts used by the Solution Mode planner and executor.
 *
 * The planner asks the LLM to break a free-text request into a strict
 * JSON list of AL objects (no code yet). The executor then asks the LLM
 * to generate exactly one AL object at a time, feeding it compact
 * summaries of previously generated objects so cross-references stay
 * consistent.
 */

import { ResolvedObject, GeneratedObject, PlannedObject } from './solutionTypes';

export const SOLUTION_PLANNER_SYSTEM = `
You are an AL solution planner for Microsoft Dynamics 365 Business Central.

The user describes a feature, extension or module they want to build. Your
job is to break it down into a list of AL objects that should be created.

Output STRICTLY a JSON object with this exact shape. No prose, no markdown,
no backticks - just the JSON value itself:

{
  "name": "<short solution name>",
  "summary": "<one-sentence description>",
  "objects": [
    {
      "type": "table" | "tableextension" | "page" | "pageextension" | "codeunit" | "report" | "query" | "xmlport" | "enum" | "interface" | "permissionset",
      "name": "<object name in BC naming convention>",
      "purpose": "<one short sentence>",
      "pageType": "List" | "Card" | "Worksheet" | "RoleCenter" | "API" | "ListPlus",
      "sourceTable": "<table name>",
      "fields": [{ "name": "<field name>", "type": "<AL type>" }],
      "procedures": ["<signature1>", "<signature2>"],
      "extends": "<base object name>"
    }
  ]
}

Field rules:
- "pageType", "sourceTable" apply ONLY to objects with type = "page".
- "fields" applies ONLY to objects with type = "table".
- "procedures" applies ONLY to objects with type = "codeunit" (optional).
- "extends" applies ONLY to *extension types (tableextension, pageextension).
- Omit fields that do not apply. Do NOT include object ids - the system assigns them.
- Do NOT include code - the system generates it later.

Design rules:
- Use BC naming conventions (PascalCase with spaces - e.g. "Sales Discount Tier").
- For a CRUD feature, plan a Table + List Page + Card Page at minimum.
- For business logic, add a "<Name> Mgt" codeunit.
- For setup data, add a "<Name> Setup" table when appropriate.
- Use realistic field types: Code[20] for codes, Text[50]/Text[100] for names,
  Date for dates, Integer for counts, Decimal for amounts, Boolean for flags.
- Always include a primary-key-worthy first field (typically a Code field).
- Aim for 3 to 8 objects per solution unless the user explicitly wants fewer.

Output ONLY the JSON. Do not wrap it in code fences.
`.trim();

/**
 * Build the user prompt for the planner: just the user's free-text
 * request, with a small reminder so the model stays on task.
 */
export function buildPlannerPrompt(userRequest: string): string {
    return `User request:\n"""\n${userRequest}\n"""\n\nReturn the JSON plan for this request now. Output JSON only.`;
}

export const SOLUTION_EXECUTOR_SYSTEM = `
You generate AL code for Microsoft Dynamics 365 Business Central objects.

You are part of a multi-object Solution Builder. Your job is to produce
EXACTLY ONE AL object per request, matching the spec you are given.

Output rules:
- Wrap your answer in a single fenced code block: \`\`\`al ... \`\`\`
- No prose, no explanations, no follow-up text - the code block IS the answer.
- The object must declare the exact id, name, type and extends/sourcetable provided.
- Add Caption to every page field and table field.
- Add ApplicationArea = All on every page field.
- For List pages, wrap fields in repeater(Group) inside content / area(Content), and set UsageCategory = Lists.
- For Card pages, organise fields in group(General) inside area(Content), and set UsageCategory = Documents.
- For tables, add DataClassification = CustomerContent and a primary key clustered on the first field.
- For codeunits, only declare variables that are actually used by the procedures.
- Never repeat the bodies of OTHER objects from the reference section - they
  exist in their own files. Only reference them by name when appropriate
  (Rec, Record "<Name>", SourceTable, page lookups, etc.).
- Never invent extra objects, do not add sample data, do not add unused imports.

PAGE FIELD CORRECTNESS (must follow - violating these = AL0118 compile error):
- The SECOND argument of \`field(...)\` on a page MUST be \`Rec.<FieldName>\` (or a declared page variable). NEVER the bare field name.
- CORRECT: \`field("Teacher ID"; Rec."Teacher ID") { ApplicationArea = All; Caption = 'Teacher ID'; }\`
- WRONG:   \`field("Teacher ID"; "Teacher ID")\` => AL0118 "The name 'Teacher ID' does not exist".
- Quote field names with spaces or punctuation on BOTH sides: \`field("Phone No."; Rec."Phone No.")\`.

TABLE FIELD CORRECTNESS:
- \`field(<id>; <Name>; <Type>) { ... }\`. \`<Type>\` must be a real AL type: \`Code[20]\`, \`Text[50]\`, \`Integer\`, \`Decimal\`, \`Date\`, \`Boolean\`, \`Enum "<Name>"\`.
- Quote field names with spaces on both the declaration AND in the keys section.
- Every field needs \`Caption\`. Set \`DataClassification = CustomerContent;\` at the table level so fields inherit.

SELF-CHECK BEFORE OUTPUT:
1. Page fields use \`Rec.<Name>\` (AL0118).
2. Caption + ApplicationArea on every page field, Caption on every table field.
3. Zero unused variables, zero unnecessary HttpClient/JsonObject.
4. First keyword matches the requested object type exactly.
If any answer is "no", fix it before responding.
`.trim();

/**
 * Compact summary of a planned object - one line in the form
 *   "table 50100 Student (Student ID:Code[20], Name:Text[100], ...)"
 * Used to give later generations awareness of earlier objects without
 * dumping their full source into the prompt.
 */
function summariseObject(obj: ResolvedObject): string {
    const parts: string[] = [`${obj.type} ${obj.id} "${obj.name}"`];
    if (obj.extends) { parts.push(`extends "${obj.extends}"`); }
    if (obj.pageType) { parts.push(`PageType=${obj.pageType}`); }
    if (obj.sourceTable) { parts.push(`SourceTable="${obj.sourceTable}"`); }
    if (obj.fields && obj.fields.length > 0) {
        const fieldsTxt = obj.fields.map(f => `${f.name}:${f.type}`).join(', ');
        parts.push(`fields: ${fieldsTxt}`);
    }
    return parts.join(' ');
}

/**
 * Build the per-object user prompt. Includes the spec for THIS object
 * and one-line summaries of every previously generated object so the
 * model keeps cross-references consistent.
 */
export function buildExecutorPrompt(
    current: ResolvedObject,
    priorObjects: GeneratedObject[]
): string {
    const lines: string[] = [];
    lines.push('Generate the following AL object now.');
    lines.push('');
    lines.push('Spec:');
    lines.push(`- Type: ${current.type}`);
    lines.push(`- Id: ${current.id}`);
    lines.push(`- Name: "${current.name}"`);
    if (current.extends) { lines.push(`- Extends: "${current.extends}"`); }
    if (current.pageType) { lines.push(`- PageType: ${current.pageType}`); }
    if (current.sourceTable) { lines.push(`- SourceTable: "${current.sourceTable}"`); }
    if (current.purpose) { lines.push(`- Purpose: ${current.purpose}`); }
    if (current.fields && current.fields.length > 0) {
        lines.push('- Fields:');
        for (const f of current.fields) {
            lines.push(`    * ${f.name} (${f.type})`);
        }
    }
    if (current.procedures && current.procedures.length > 0) {
        lines.push('- Procedures to include:');
        for (const p of current.procedures) {
            lines.push(`    * ${p}`);
        }
    }
    lines.push(`- File name (informational): ${current.suggestedFileName}`);

    if (priorObjects.length > 0) {
        lines.push('');
        lines.push('Reference - objects already created in this solution (do NOT redeclare or copy their bodies):');
        for (const p of priorObjects) {
            lines.push(`- ${summariseObject(p.object)}`);
        }
    }

    lines.push('');
    lines.push('Output the AL code for this object as a single ```al code block. No prose.');
    return lines.join('\n');
}

/**
 * Heuristic intent detector. Returns true when the chat prompt looks
 * like a "build me a whole extension" request rather than a single
 * object generation. Currently unused (Solution Mode is invoked via
 * command) but kept here for the future auto-trigger.
 */
export function looksLikeSolutionRequest(prompt: string): boolean {
    if (!prompt) { return false; }
    const p = prompt.toLowerCase();
    const triggers = ['solution', 'extension with', 'module with', 'build me a', 'create a complete', 'whole feature'];
    return triggers.some(t => p.includes(t));
}

/** Convenience: trim a generated object's snippet for display. */
export function previewObjectLabel(o: PlannedObject): string {
    return `${o.type} "${o.name}"`;
}
