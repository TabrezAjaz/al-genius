/**
 * Convert structured wizard input into a precise AL prompt for the LLM.
 *
 * Wizards deliberately produce a richer, less ambiguous prompt than the
 * user would have typed by hand. The LLM then turns that spec into AL
 * code following our existing system rules (minimal vars, no echo, etc).
 */

export interface FieldSpec {
    name: string;
    type: string;
}

export interface TableSpec {
    id: number;
    name: string;
    fields: FieldSpec[];
    /** Free-text notes the user added in the "extras" step. */
    extras?: string;
}

export interface CodeunitSpec {
    id: number;
    name: string;
    /** Short description of what the codeunit does. */
    purpose: string;
    /** Optional list of procedure signatures the user wants. */
    procedures?: string[];
    extras?: string;
}

export interface PageSpec {
    id: number;
    name: string;
    pageType: string;
    sourceTable?: string;
    fields?: string[];
    /** UsageCategory value (None / Lists / Tasks / ReportsAndAnalysis / Documents / History / Administration). */
    usageCategory?: string;
    /** ApplicationArea value (All / Basic / Suite / Manufacturing / Service / ...). */
    applicationArea?: string;
    /** Captions for actions / page-level (free text, optional). */
    caption?: string;
    /** For List pages: linked Card page id used by the View action. */
    cardPageId?: number;
    /** For List pages: Editable property (true/false). */
    editable?: boolean;
    /** Common action ids the user wants on the page (e.g. "Post", "Reopen"). */
    actions?: string[];
    /** Optional fragment - inserts a `area(FactBoxes)` with related-record FactBoxes. */
    addFactBoxes?: boolean;
    extras?: string;
}

export function buildTablePrompt(spec: TableSpec): string {
    const lines: string[] = [];
    lines.push(`Create an AL table with the following specification:`);
    lines.push('');
    lines.push(`- Object id: ${spec.id}`);
    lines.push(`- Object name: "${spec.name}"`);
    lines.push(`- Fields:`);
    for (const f of spec.fields) {
        lines.push(`    * ${f.name} (${f.type})`);
    }
    lines.push('');
    lines.push('Requirements:');
    lines.push('- Add Caption to every field (use the field name as caption).');
    lines.push('- Set DataClassification = CustomerContent at the table level unless the extras say otherwise.');
    lines.push('- Add a primary key clustered on the first field. Use the same quoting as the field declaration.');
    lines.push('- Quote any field name that contains a space or punctuation on BOTH the field declaration AND in the keys section.');
    lines.push('- Do NOT add unused variables, dummy procedures, or sample data.');
    lines.push('- Output exactly one ```al fenced code block containing only the table object.');
    if (spec.extras && spec.extras.trim().length > 0) {
        lines.push('');
        lines.push(`Additional requirements (from user): ${spec.extras.trim()}`);
    }
    return lines.join('\n');
}

export function buildCodeunitPrompt(spec: CodeunitSpec): string {
    const lines: string[] = [];
    lines.push(`Create an AL codeunit with the following specification:`);
    lines.push('');
    lines.push(`- Object id: ${spec.id}`);
    lines.push(`- Object name: "${spec.name}"`);
    lines.push(`- Purpose: ${spec.purpose}`);
    if (spec.procedures && spec.procedures.length > 0) {
        lines.push('- Procedures to include:');
        for (const p of spec.procedures) {
            lines.push(`    * ${p}`);
        }
    }
    lines.push('');
    lines.push('Requirements:');
    lines.push('- Only declare variables that are actually used by the procedures.');
    lines.push('- Use clear, descriptive parameter and variable names.');
    lines.push('- Do NOT add HTTP client, JSON, or external integrations unless the purpose explicitly asks for them.');
    lines.push('- Output exactly one ```al fenced code block containing only the codeunit object.');
    if (spec.extras && spec.extras.trim().length > 0) {
        lines.push('');
        lines.push(`Additional requirements (from user): ${spec.extras.trim()}`);
    }
    return lines.join('\n');
}

export function buildPagePrompt(spec: PageSpec): string {
    const lines: string[] = [];
    lines.push(`Create an AL page with the following specification:`);
    lines.push('');
    lines.push(`- Object id: ${spec.id}`);
    lines.push(`- Object name: "${spec.name}"`);
    lines.push(`- PageType: ${spec.pageType}`);
    if (spec.sourceTable) {
        lines.push(`- SourceTable: "${spec.sourceTable}"`);
    }
    if (spec.usageCategory) {
        lines.push(`- UsageCategory: ${spec.usageCategory}`);
    }
    const appArea = spec.applicationArea ?? 'All';
    lines.push(`- ApplicationArea (page-level + every field): ${appArea}`);
    if (spec.caption && spec.caption.trim()) {
        lines.push(`- Page Caption: "${spec.caption.trim()}"`);
    }
    if (spec.editable === false) {
        lines.push(`- Page-level Editable = false (read-only page).`);
    }
    if (spec.cardPageId !== undefined && spec.cardPageId > 0) {
        lines.push(`- CardPageId: ${spec.cardPageId} (link the standard "View"/"Edit" actions to this card page).`);
    }
    if (spec.fields && spec.fields.length > 0) {
        lines.push(`- Fields to display (in this exact order):`);
        for (const f of spec.fields) {
            lines.push(`    * ${f}`);
        }
    }
    if (spec.actions && spec.actions.length > 0) {
        lines.push(`- Actions to add (in area(Processing) unless context dictates otherwise):`);
        for (const a of spec.actions) {
            lines.push(`    * ${a}`);
        }
    }
    if (spec.addFactBoxes) {
        lines.push(`- Add an empty \`area(FactBoxes)\` ready for related-record parts.`);
    }
    lines.push('');
    lines.push('Requirements:');
    lines.push(`- Add ApplicationArea = ${appArea} to every field AND every action.`);
    lines.push('- Add Caption to every field (use the field name as caption).');
    lines.push('- Add a brief ToolTip on every field (start with "Specifies ...").');
    lines.push('- For List / ListPart pages: wrap fields in `repeater(Group)` inside `area(Content)`.');
    lines.push('- For Card / CardPart pages: organise fields in a `group(General)` inside `area(Content)`.');
    lines.push('- For Document pages: use `group(General)` for header fields and a `part(...)` placeholder for the lines subpage.');
    lines.push('- For RoleCenter / NavigatePage / HeadlinePart / ConfirmationDialog: do NOT add SourceTable or fields; output the appropriate structure (cuegroup / navigation steps / confirmation message / headlines).');
    lines.push('- The SECOND argument of every `field(...)` MUST be `Rec.<FieldName>` to avoid AL0118.');
    lines.push('  CORRECT: `field("Phone No."; Rec."Phone No.") { ApplicationArea = All; Caption = \'Phone No.\'; ToolTip = \'Specifies the phone number.\'; }`');
    lines.push('  WRONG:   `field("Phone No."; "Phone No.")` (compile error AL0118).');
    lines.push('- Quote field names that contain spaces or punctuation on BOTH the page side AND the Rec.<> reference.');
    lines.push('- Do NOT add unused variables, dummy actions, or external integrations unless the extras ask.');
    lines.push('- Output exactly one ```al fenced code block containing only the page object.');
    if (spec.extras && spec.extras.trim().length > 0) {
        lines.push('');
        lines.push(`Additional requirements (from user): ${spec.extras.trim()}`);
    }
    return lines.join('\n');
}

/**
 * Parse a "FieldName:Type, FieldName:Type" string into structured specs.
 * Whitespace around items is tolerated. Items without a colon are skipped.
 */
export function parseFieldList(raw: string): FieldSpec[] {
    if (!raw) { return []; }
    const out: FieldSpec[] = [];
    // Split on commas that are NOT inside square brackets (so Code[20]
    // doesn't get torn apart by a stray comma like Decimal[10,2]).
    const items = splitTopLevel(raw, ',');
    for (const item of items) {
        const trimmed = item.trim();
        if (!trimmed) { continue; }
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx === -1) { continue; }
        const name = trimmed.slice(0, colonIdx).trim();
        const type = trimmed.slice(colonIdx + 1).trim();
        if (name && type) { out.push({ name, type }); }
    }
    return out;
}

function splitTopLevel(s: string, sep: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let buf = '';
    for (const c of s) {
        if (c === '[' || c === '(' || c === '{') { depth++; buf += c; continue; }
        if (c === ']' || c === ')' || c === '}') { depth = Math.max(0, depth - 1); buf += c; continue; }
        if (c === sep && depth === 0) {
            parts.push(buf);
            buf = '';
            continue;
        }
        buf += c;
    }
    if (buf.length > 0) { parts.push(buf); }
    return parts;
}
