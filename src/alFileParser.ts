/**
 * Lightweight parser for AL code snippets.
 *
 * Used by the "Apply" agent flow: given a code block string, detect the
 * AL object declared at the top so we can derive a sensible filename and
 * folder for auto-creation.
 *
 * We intentionally do NOT try to be a full AL parser - we just need the
 * object header on the first non-blank, non-comment line.
 */

export type AlObjectType =
    | 'table'
    | 'tableextension'
    | 'page'
    | 'pageextension'
    | 'codeunit'
    | 'report'
    | 'reportextension'
    | 'query'
    | 'xmlport'
    | 'enum'
    | 'enumextension'
    | 'interface'
    | 'permissionset'
    | 'permissionsetextension'
    | 'profile'
    | 'controladdin'
    | 'entitlement';

export interface AlObjectInfo {
    /** Lower-case AL object type (e.g. "tableextension"). */
    type: AlObjectType;
    /** Object id, if present (e.g. 50100). undefined for objects without numeric ids (interface, profile, etc.). */
    id?: number;
    /** Object name as declared (without surrounding quotes). */
    name: string;
    /** Name of the base object for *extension types (e.g. "Vendor"). */
    extendsName?: string;
    /** Suggested file name following Microsoft AL conventions. */
    suggestedFileName: string;
}

const OBJECT_HEADER_RE =
    /^\s*(table|tableextension|page|pageextension|codeunit|report|reportextension|query|xmlport|enum|enumextension|interface|permissionset|permissionsetextension|profile|controladdin|entitlement)\b\s*(\d+)?\s*(?:"([^"]+)"|([A-Za-z_][\w]*))(?:\s+extends\s+(?:"([^"]+)"|([A-Za-z_][\w]*)))?/i;

const TYPE_SUFFIX: Record<AlObjectType, string> = {
    table: 'Table',
    tableextension: 'TableExt',
    page: 'Page',
    pageextension: 'PageExt',
    codeunit: 'Codeunit',
    report: 'Report',
    reportextension: 'ReportExt',
    query: 'Query',
    xmlport: 'XmlPort',
    enum: 'Enum',
    enumextension: 'EnumExt',
    interface: 'Interface',
    permissionset: 'PermissionSet',
    permissionsetextension: 'PermissionSetExt',
    profile: 'Profile',
    controladdin: 'ControlAddIn',
    entitlement: 'Entitlement'
};

/**
 * Strip a leading line if it looks like a markdown fence or AL comment.
 * Returns the cleaned source so the header regex hits line 1.
 */
function stripPrelude(code: string): string {
    const lines = code.split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
        const l = lines[i].trim();
        if (l === '') { i++; continue; }
        if (l.startsWith('//')) { i++; continue; }
        if (l.startsWith('/*')) {
            // skip block comment
            while (i < lines.length && !lines[i].includes('*/')) { i++; }
            i++; // consume the closing line
            continue;
        }
        break;
    }
    return lines.slice(i).join('\n');
}

/**
 * Sanitize an AL identifier into something safe for a Windows filename:
 * strip illegal characters, collapse whitespace, ensure non-empty.
 */
function sanitizeForFileName(raw: string): string {
    const cleaned = raw
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '') // illegal NTFS chars
        .replace(/\s+/g, '')
        .trim();
    return cleaned.length > 0 ? cleaned : 'Object';
}

/**
 * Parse the first AL object header found in the snippet.
 * Returns undefined when no recognisable AL object is present (e.g. the
 * block is just a `codeunit` body fragment, a snippet of XML, etc.).
 */
export function parseAlObject(code: string): AlObjectInfo | undefined {
    if (!code || !code.trim()) { return undefined; }
    const cleaned = stripPrelude(code);
    // Inspect only the first few lines - AL headers always sit at the top.
    const head = cleaned.split(/\r?\n/).slice(0, 6).join('\n');
    const m = OBJECT_HEADER_RE.exec(head);
    if (!m) { return undefined; }

    const type = m[1].toLowerCase() as AlObjectType;
    const id = m[2] ? parseInt(m[2], 10) : undefined;
    const name = (m[3] ?? m[4] ?? '').trim();
    const extendsName = (m[5] ?? m[6] ?? '').trim() || undefined;
    if (!name) { return undefined; }

    const suffix = TYPE_SUFFIX[type] ?? 'Object';
    const safe = sanitizeForFileName(name);
    const suggestedFileName = `${safe}.${suffix}.al`;

    return { type, id, name, extendsName, suggestedFileName };
}

/**
 * Pluralised folder name for grouping objects on disk.
 * E.g. "table" -> "Tables", "pageextension" -> "PageExtensions".
 */
export function folderForType(type: AlObjectType): string {
    const map: Record<AlObjectType, string> = {
        table: 'Tables',
        tableextension: 'TableExtensions',
        page: 'Pages',
        pageextension: 'PageExtensions',
        codeunit: 'Codeunits',
        report: 'Reports',
        reportextension: 'ReportExtensions',
        query: 'Queries',
        xmlport: 'XmlPorts',
        enum: 'Enums',
        enumextension: 'EnumExtensions',
        interface: 'Interfaces',
        permissionset: 'PermissionSets',
        permissionsetextension: 'PermissionSetExtensions',
        profile: 'Profiles',
        controladdin: 'ControlAddIns',
        entitlement: 'Entitlements'
    };
    return map[type];
}

/* --------------------------------------------------------------------------
 * Fragment classification
 *
 * Many chat replies don't return a full AL object - they return a snippet
 * meant to live inside an existing object (a trigger body, a procedure, a
 * single field, a single page action, ...). The Apply flow needs to know
 * which kind of snippet it's dealing with so it can pick the right host
 * location inside the active .al file.
 * ------------------------------------------------------------------------ */

export type FragmentKind =
    | 'object'      // full top-level AL object (table, page, codeunit, ...)
    | 'trigger'     // trigger XYZ() / trigger OnXxx()
    | 'procedure'   // [local|internal] procedure Foo(...)
    | 'field'       // field(N; "Name"; Type) { ... }
    | 'action'      // action(Name) { ... } or actionref(...)
    | 'var'         // var declaration block
    | 'unknown';

export interface FragmentInfo {
    kind: FragmentKind;
    /** Member name for triggers/procedures (best-effort). */
    name?: string;
}

const TRIGGER_RE   = /^\s*trigger\s+([A-Za-z_]\w*)\s*\(/i;
const PROCEDURE_RE = /^\s*(?:local\s+|internal\s+|protected\s+)?procedure\s+("([^"]+)"|([A-Za-z_]\w*))\s*\(/i;
const FIELD_RE     = /^\s*field\s*\(/i;
const ACTION_RE    = /^\s*(?:action|actionref|area|group)\s*\(/i;
const VAR_RE       = /^\s*var\b/i;

/**
 * Classify a code snippet. Returns 'object' when the snippet declares a
 * top-level AL object (which is what parseAlObject() also handles), or one
 * of the fragment kinds when the snippet is meant to be merged into an
 * existing host object.
 */
export function classifyFragment(code: string): FragmentInfo {
    if (!code || !code.trim()) { return { kind: 'unknown' }; }
    const cleaned = stripPrelude(code);
    const firstLine = (cleaned.split(/\r?\n/).find(l => l.trim().length > 0) ?? '');

    // Full object takes precedence so we never treat a real object as a fragment.
    if (parseAlObject(code)) { return { kind: 'object' }; }

    let m: RegExpExecArray | null;
    if ((m = TRIGGER_RE.exec(firstLine))) {
        return { kind: 'trigger', name: m[1] };
    }
    if ((m = PROCEDURE_RE.exec(firstLine))) {
        return { kind: 'procedure', name: (m[2] ?? m[3] ?? '').trim() };
    }
    if (FIELD_RE.test(firstLine))   { return { kind: 'field' }; }
    if (ACTION_RE.test(firstLine))  { return { kind: 'action' }; }
    if (VAR_RE.test(firstLine))     { return { kind: 'var' }; }
    return { kind: 'unknown' };
}

/* --------------------------------------------------------------------------
 * Brace-matched section finder
 *
 * Given the full text of an AL file, locate the body range of a named
 * section (e.g. "fields", "actions", "keys") OR the body range of the
 * top-level object. We use a tiny brace counter that respects strings and
 * comments so we don't get fooled by braces inside string literals.
 * ------------------------------------------------------------------------ */

export interface BraceRange {
    /** Offset of the opening '{'. */
    openOffset: number;
    /** Offset of the matching '}'. */
    closeOffset: number;
}

/**
 * Find the brace range that follows the first occurrence of `keyword` at
 * a top-level position inside the object body. Returns undefined if not
 * found (e.g. a table without any `fields { ... }` block).
 *
 * Heuristic: case-insensitive word search, then scan forward to the next
 * '{' and brace-match from there.
 */
export function findSectionRange(text: string, keyword: string): BraceRange | undefined {
    const re = new RegExp(`\\b${keyword}\\b`, 'i');
    let searchFrom = 0;
    while (searchFrom < text.length) {
        const slice = text.slice(searchFrom);
        const m = re.exec(slice);
        if (!m) { return undefined; }
        const wordOffset = searchFrom + m.index;
        // Skip occurrences that are inside a string or comment.
        if (isInsideStringOrComment(text, wordOffset)) {
            searchFrom = wordOffset + m[0].length;
            continue;
        }
        const braceOffset = findNextChar(text, wordOffset + m[0].length, '{');
        if (braceOffset === -1) { return undefined; }
        const close = matchBrace(text, braceOffset);
        if (close === -1) { return undefined; }
        return { openOffset: braceOffset, closeOffset: close };
    }
    return undefined;
}

/**
 * Range of the top-level object body: from the first '{' that opens the
 * object down to its matching '}'. Returns undefined if the document has
 * no recognisable object yet.
 */
export function findObjectBodyRange(text: string): BraceRange | undefined {
    const m = OBJECT_HEADER_RE.exec(text);
    if (!m) { return undefined; }
    const headerEnd = m.index + m[0].length;
    const braceOffset = findNextChar(text, headerEnd, '{');
    if (braceOffset === -1) { return undefined; }
    const close = matchBrace(text, braceOffset);
    if (close === -1) { return undefined; }
    return { openOffset: braceOffset, closeOffset: close };
}

function findNextChar(text: string, from: number, ch: string): number {
    for (let i = from; i < text.length; i++) {
        if (isInsideStringOrComment(text, i)) { continue; }
        if (text[i] === ch) { return i; }
    }
    return -1;
}

/**
 * Standard brace-matching scan starting at the position of an opening '{'.
 * Returns the offset of the matching '}' or -1 if unbalanced.
 */
export function matchBrace(text: string, openOffset: number): number {
    if (text[openOffset] !== '{') { return -1; }
    let depth = 0;
    for (let i = openOffset; i < text.length; i++) {
        if (isInsideStringOrComment(text, i)) { continue; }
        const c = text[i];
        if (c === '{') { depth++; }
        else if (c === '}') {
            depth--;
            if (depth === 0) { return i; }
        }
    }
    return -1;
}

/**
 * Lightweight check: is `offset` inside an AL string literal ('...') or a
 * comment ( // line or /* block * / )? We scan from the start of the
 * containing line for strings and from the start of the file for block
 * comments. Good enough for our brace-matching needs without pulling in
 * a real lexer.
 */
function isInsideStringOrComment(text: string, offset: number): boolean {
    // Block-comment scan from start of file.
    let i = 0;
    let inBlock = false;
    let inLine = false;
    let inString = false;
    while (i < offset) {
        const c = text[i];
        const next = text[i + 1];
        if (inBlock) {
            if (c === '*' && next === '/') { inBlock = false; i += 2; continue; }
            i++; continue;
        }
        if (inLine) {
            if (c === '\n') { inLine = false; }
            i++; continue;
        }
        if (inString) {
            if (c === "'") {
                if (next === "'") { i += 2; continue; } // doubled quote escape
                inString = false;
            }
            i++; continue;
        }
        if (c === '/' && next === '/') { inLine = true; i += 2; continue; }
        if (c === '/' && next === '*') { inBlock = true; i += 2; continue; }
        if (c === "'") { inString = true; i++; continue; }
        i++;
    }
    return inBlock || inLine || inString;
}

/* --------------------------------------------------------------------------
 * Member finders (for conflict detection)
 *
 * Locate existing triggers / procedures / fields / actions inside an AL
 * document so the Apply flow can decide whether the new fragment would
 * collide with something already there.
 *
 * Each finder returns a MemberRange describing the full text range of the
 * member declaration, so the caller can either replace it (Replace flow)
 * or just present the conflict to the user.
 * ------------------------------------------------------------------------ */

export interface MemberRange {
    /** Offset of the first character of the member (start of `trigger`/`procedure`/`field`/`action` keyword). */
    startOffset: number;
    /** Offset just past the final character of the member declaration (inclusive of trailing ';' or '}'). */
    endOffset: number;
}

const PROC_HEADER_RE   = /\b(?:local\s+|internal\s+|protected\s+)?procedure\s+(?:"([^"]+)"|([A-Za-z_]\w*))\s*\(/gi;
const TRIG_HEADER_RE   = /\btrigger\s+([A-Za-z_]\w*)\s*\(/gi;
const FIELD_HEADER_RE  = /\bfield\s*\(\s*(\d+)\s*;\s*(?:"([^"]+)"|([A-Za-z_]\w*))\s*;/gi;
const ACTION_HEADER_RE = /\b(?:action|actionref)\s*\(\s*(?:"([^"]+)"|([A-Za-z_]\w*))\s*\)/gi;

/**
 * Find a member by scanning with `re` and matching its captured name(s)
 * against `targetName` (case-insensitive). For each candidate we then
 * compute its full range (begin/end body for trigger/procedure, brace
 * body for field/action) so the caller can replace it cleanly.
 */
function findMemberByName(
    text: string,
    re: RegExp,
    targetName: string,
    rangeKind: 'beginEnd' | 'braces'
): MemberRange | undefined {
    re.lastIndex = 0;
    const target = targetName.toLowerCase();
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        if (isInsideStringOrComment(text, m.index)) { continue; }
        // Pull whichever capture group holds the name.
        const captured = (m[1] ?? m[2] ?? '').toString();
        if (captured.toLowerCase() !== target) { continue; }
        const end = rangeKind === 'beginEnd'
            ? findEndOfBeginEndMember(text, m.index)
            : findEndOfBraceMember(text, m.index + m[0].length - 1);
        if (end === -1) { continue; }
        return { startOffset: m.index, endOffset: end };
    }
    return undefined;
}

export function findTriggerByName(text: string, name: string): MemberRange | undefined {
    return findMemberByName(text, TRIG_HEADER_RE, name, 'beginEnd');
}

export function findProcedureByName(text: string, name: string): MemberRange | undefined {
    return findMemberByName(text, PROC_HEADER_RE, name, 'beginEnd');
}

/**
 * Locate a field by numeric id. Returns the brace-bounded member range.
 */
export function findFieldById(text: string, id: number): MemberRange | undefined {
    FIELD_HEADER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FIELD_HEADER_RE.exec(text)) !== null) {
        if (isInsideStringOrComment(text, m.index)) { continue; }
        const foundId = parseInt(m[1], 10);
        if (foundId !== id) { continue; }
        const end = findEndOfBraceMember(text, text.indexOf('{', m.index + m[0].length - 1));
        if (end === -1) { continue; }
        return { startOffset: m.index, endOffset: end };
    }
    return undefined;
}

export function findFieldByName(text: string, name: string): MemberRange | undefined {
    FIELD_HEADER_RE.lastIndex = 0;
    const target = name.toLowerCase();
    let m: RegExpExecArray | null;
    while ((m = FIELD_HEADER_RE.exec(text)) !== null) {
        if (isInsideStringOrComment(text, m.index)) { continue; }
        const captured = (m[2] ?? m[3] ?? '').toString();
        if (captured.toLowerCase() !== target) { continue; }
        const end = findEndOfBraceMember(text, text.indexOf('{', m.index + m[0].length - 1));
        if (end === -1) { continue; }
        return { startOffset: m.index, endOffset: end };
    }
    return undefined;
}

export function findActionByName(text: string, name: string): MemberRange | undefined {
    return findMemberByName(text, ACTION_HEADER_RE, name, 'braces');
}

/**
 * Return the smallest field id strictly greater than every existing field
 * id in the text. If no fields exist, returns `startFrom`.
 */
export function findNextFreeFieldId(text: string, startFrom: number): number {
    FIELD_HEADER_RE.lastIndex = 0;
    let max = startFrom - 1;
    let m: RegExpExecArray | null;
    while ((m = FIELD_HEADER_RE.exec(text)) !== null) {
        if (isInsideStringOrComment(text, m.index)) { continue; }
        const id = parseInt(m[1], 10);
        if (id > max) { max = id; }
    }
    return max + 1;
}

/**
 * For trigger/procedure members: scan from the header to find the matching
 * end of the begin/end body. Counts nested `begin`/`end` (and treats
 * `case` blocks specially since they end with `end;` too).
 *
 * Returns the offset JUST PAST the trailing `;`, or -1 if not found.
 */
function findEndOfBeginEndMember(text: string, headerStart: number): number {
    // Walk forward to the first `begin` at depth 0.
    let i = headerStart;
    const len = text.length;
    while (i < len) {
        if (isInsideStringOrComment(text, i)) { i++; continue; }
        if (matchKeyword(text, i, 'begin') || matchKeyword(text, i, 'case')) {
            break;
        }
        i++;
    }
    if (i >= len) { return -1; }

    // Now walk forward counting begin/case (+1) and end (-1).
    let depth = 0;
    while (i < len) {
        if (isInsideStringOrComment(text, i)) { i++; continue; }
        if (matchKeyword(text, i, 'begin') || matchKeyword(text, i, 'case')) {
            depth++;
            i += 5; // 'begin' or 'case ' length-ish
            continue;
        }
        if (matchKeyword(text, i, 'end')) {
            depth--;
            i += 3;
            if (depth === 0) {
                // Consume trailing ';' and any whitespace before the next token.
                while (i < len && (text[i] === ' ' || text[i] === '\t')) { i++; }
                if (text[i] === ';') { i++; }
                return i;
            }
            continue;
        }
        i++;
    }
    return -1;
}

/**
 * For brace-bounded members (field/action): pass the offset of (or near)
 * the opening '{' of the body. We find the next '{' from `near` and
 * brace-match. Returns the offset just past the closing '}'.
 */
function findEndOfBraceMember(text: string, near: number): number {
    const open = findNextChar(text, near < 0 ? 0 : near, '{');
    if (open === -1) { return -1; }
    const close = matchBrace(text, open);
    if (close === -1) { return -1; }
    return close + 1;
}

/**
 * Whole-word, case-insensitive keyword matcher at a given offset.
 */
function matchKeyword(text: string, offset: number, keyword: string): boolean {
    if (offset > 0) {
        const prev = text[offset - 1];
        if (/[A-Za-z0-9_]/.test(prev)) { return false; }
    }
    const slice = text.substr(offset, keyword.length);
    if (slice.toLowerCase() !== keyword.toLowerCase()) { return false; }
    const after = text[offset + keyword.length];
    if (after && /[A-Za-z0-9_]/.test(after)) { return false; }
    return true;
}

/* --------------------------------------------------------------------------
 * Snippet introspection (used for conflict-aware renaming)
 *
 * Pull the first member name/id out of a fragment snippet without parsing
 * the whole thing. Lets us know what to look for in the host file.
 * ------------------------------------------------------------------------ */

export interface SnippetMemberRef {
    kind: 'trigger' | 'procedure' | 'field' | 'action';
    name?: string;
    id?: number;
}

/** Extract member info from the top of a fragment snippet. */
export function extractSnippetMember(code: string): SnippetMemberRef | undefined {
    const cleaned = code.trim();
    let m: RegExpExecArray | null;

    m = /^\s*trigger\s+([A-Za-z_]\w*)\s*\(/i.exec(cleaned);
    if (m) { return { kind: 'trigger', name: m[1] }; }

    m = /^\s*(?:local\s+|internal\s+|protected\s+)?procedure\s+(?:"([^"]+)"|([A-Za-z_]\w*))\s*\(/i.exec(cleaned);
    if (m) { return { kind: 'procedure', name: (m[1] ?? m[2] ?? '').trim() }; }

    m = /^\s*field\s*\(\s*(\d+)\s*;\s*(?:"([^"]+)"|([A-Za-z_]\w*))/i.exec(cleaned);
    if (m) {
        return {
            kind: 'field',
            id: parseInt(m[1], 10),
            name: (m[2] ?? m[3] ?? '').trim()
        };
    }

    m = /^\s*(?:action|actionref)\s*\(\s*(?:"([^"]+)"|([A-Za-z_]\w*))\s*\)/i.exec(cleaned);
    if (m) { return { kind: 'action', name: (m[1] ?? m[2] ?? '').trim() }; }

    return undefined;
}

/**
 * Produce a copy of `code` with the leading member renamed. Used for the
 * "Insert as Foo2" path in conflict resolution.
 */
export function renameSnippetMember(code: string, oldName: string, newName: string): string {
    // Rename only the FIRST occurrence on the header line (don't touch
    // body references). We anchor on the same keywords used above.
    return code.replace(
        new RegExp(
            `(\\b(?:trigger|procedure|action|actionref)\\s+(?:"))(${escapeRe(oldName)})(")`,
            'i'
        ),
        `$1${newName}$3`
    ).replace(
        new RegExp(
            `(\\b(?:trigger|procedure|action|actionref)\\s+)(${escapeRe(oldName)})\\b`,
            'i'
        ),
        `$1${newName}`
    );
}

/**
 * Produce a copy of `code` with the leading field id replaced.
 */
export function replaceSnippetFieldId(code: string, newId: number): string {
    return code.replace(/^(\s*field\s*\(\s*)\d+/i, `$1${newId}`);
}

function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
