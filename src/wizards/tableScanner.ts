/**
 * Lightweight workspace AL table indexer used by the Page Wizard.
 *
 * Scans every `.al` file in the workspace, extracts table / tableextension
 * declarations and their fields, and returns a structured catalogue so
 * the user can pick a source table from a QuickPick and then multi-pick
 * which fields the page should display.
 *
 * Intentionally NOT using a real AL parser - a small regex sweep is enough
 * for the wizard scenario and stays dependency-free. False positives in
 * weird code don't matter: the user can always type a custom value.
 */

import * as vscode from 'vscode';

export interface ScannedField {
    /** Field number (e.g. 1, 2, 10). */
    id: number;
    /** Field name as declared, WITHOUT surrounding quotes. */
    name: string;
    /** Type clause as declared, e.g. `Code[20]`, `Decimal`, `Enum "Color"`. */
    type: string;
    /** True when the name needs quoting (contains spaces or punctuation). */
    needsQuotes: boolean;
}

export interface ScannedTable {
    /** Object id. 0 when this is a tableextension and the parser couldn't
     *  resolve the base table id from the AL keyword line. */
    id: number;
    /** Table name (without quotes). */
    name: string;
    /** 'table' or 'tableextension'. */
    kind: 'table' | 'tableextension';
    /** For tableextension, the base table name (without quotes). */
    extends?: string;
    /** Workspace-relative path of the source file. */
    relativePath: string;
    fileUri: vscode.Uri;
    fields: ScannedField[];
}

/**
 * Scan the entire workspace for AL tables. Returns an empty list when no
 * workspace is open or no AL files are found. Errors during read are
 * swallowed (the wizard always offers a manual-text fallback).
 */
export async function scanWorkspaceTables(token?: vscode.CancellationToken): Promise<ScannedTable[]> {
    const files = await vscode.workspace.findFiles(
        '**/*.al',
        '**/{node_modules,.alpackages,.snapshots,out,bin,.git}/**',
        5000,
        token
    );
    const out: ScannedTable[] = [];
    for (const uri of files) {
        if (token?.isCancellationRequested) { break; }
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const text = Buffer.from(bytes).toString('utf8');
            const tables = extractTablesFromText(text, uri);
            out.push(...tables);
        } catch {
            // Per-file parse errors are non-fatal; skip and continue.
        }
    }
    // Stable sort: real tables first, then extensions; within each group
    // by name so the QuickPick is predictable.
    out.sort((a, b) => {
        if (a.kind !== b.kind) { return a.kind === 'table' ? -1 : 1; }
        return a.name.localeCompare(b.name);
    });
    return out;
}

/**
 * Same as scanWorkspaceTables() but also merges every table declared in
 * the workspace's `.alpackages/*.app` symbol packages (Microsoft Base
 * Application, System Application, Business Foundation, etc.) so the
 * picker offers BC standard tables like Customer / Vendor / Item / Sales
 * Header alongside the user's own tables.
 *
 * De-dupes on name (workspace wins over symbol package).
 *
 * Symbol-package results are cached for 5 minutes since reading the .app
 * archives is the expensive part and they almost never change at runtime.
 */
let symbolCache: { at: number; tables: ScannedTable[] } | undefined;
const SYMBOL_CACHE_MS = 5 * 60 * 1000;

export async function scanAllTables(token?: vscode.CancellationToken): Promise<ScannedTable[]> {
    const { readWorkspaceSymbolTables } = await import('./appTableReader');
    const workspacePromise = scanWorkspaceTables(token);
    let symbolPromise: Promise<ScannedTable[]>;
    if (symbolCache && Date.now() - symbolCache.at < SYMBOL_CACHE_MS) {
        symbolPromise = Promise.resolve(symbolCache.tables);
    } else {
        symbolPromise = readWorkspaceSymbolTables(token).then(t => {
            symbolCache = { at: Date.now(), tables: t };
            return t;
        });
    }
    const [workspace, symbol] = await Promise.all([workspacePromise, symbolPromise]);
    const seen = new Set<string>(workspace.map(t => t.name.toLowerCase()));
    const merged: ScannedTable[] = [...workspace];
    for (const t of symbol) {
        const key = t.name.toLowerCase();
        if (seen.has(key)) { continue; }
        seen.add(key);
        merged.push(t);
    }
    merged.sort((a, b) => {
        if (a.kind !== b.kind) { return a.kind === 'table' ? -1 : 1; }
        return a.name.localeCompare(b.name);
    });
    return merged;
}

/** Clear cached symbol-package scan (e.g. after a user adds/removes .app files). */
export function invalidateSymbolCache(): void {
    symbolCache = undefined;
}

/**
 * Pull every `table N "Name"` and `tableextension N "Name" extends "Base"`
 * block from a single AL file. Stays tolerant of weird whitespace.
 *
 * Exported so symbol-package readers can reuse the same parser on the
 * raw .al sources extracted from BC .app archives.
 */
export function extractTablesFromText(text: string, uri: vscode.Uri): ScannedTable[] {
    const out: ScannedTable[] = [];
    // Match the object header. Captures: id, name, optional extends-base.
    const headerRe = /\b(table|tableextension)\s+(\d+)\s+("([^"]+)"|([A-Za-z0-9_]+))(?:\s+extends\s+("([^"]+)"|([A-Za-z0-9_]+)))?/gi;
    let match: RegExpExecArray | null;
    const matches: { header: RegExpExecArray; start: number }[] = [];
    while ((match = headerRe.exec(text)) !== null) {
        matches.push({ header: match, start: match.index });
    }
    for (let i = 0; i < matches.length; i++) {
        const { header, start } = matches[i];
        const end = i + 1 < matches.length ? matches[i + 1].start : text.length;
        const block = text.slice(start, end);
        const kind = header[1].toLowerCase() as 'table' | 'tableextension';
        const id = parseInt(header[2], 10);
        const name = header[4] ?? header[5] ?? '';
        const extendsName = header[7] ?? header[8] ?? undefined;
        const fields = extractFieldsFromBlock(block);
        out.push({
            id: isNaN(id) ? 0 : id,
            name,
            kind,
            extends: extendsName,
            relativePath: vscode.workspace.asRelativePath(uri),
            fileUri: uri,
            fields
        });
    }
    return out;
}

/**
 * Pull every `field(N; "Name"; Type) { ... }` declaration from inside a
 * single table / tableextension block. Field numbering and types are
 * recovered as raw strings so we don't need a typesystem.
 */
function extractFieldsFromBlock(block: string): ScannedField[] {
    const out: ScannedField[] = [];
    const seen = new Set<number>();
    // field(<id>; <name>; <type>) - the type can include nested parens
    // and brackets, so we capture until the next `)` at depth 0.
    const fieldRe = /\bfield\s*\(\s*(\d+)\s*;\s*("([^"]+)"|([A-Za-z0-9_]+))\s*;\s*/gi;
    let match: RegExpExecArray | null;
    while ((match = fieldRe.exec(block)) !== null) {
        const id = parseInt(match[1], 10);
        const name = match[3] ?? match[4] ?? '';
        if (!name || seen.has(id)) { continue; }
        // Walk forward from the end of the match to find the closing
        // `)` of the field header, honouring nested brackets/parens so
        // `Decimal[10,2]` and `Enum "Status"` don't trip us up.
        const headerStart = match.index + match[0].length;
        const type = readTypeClause(block, headerStart);
        if (!type) { continue; }
        seen.add(id);
        out.push({
            id,
            name,
            type,
            needsQuotes: /[\s\.\-,]/.test(name)
        });
    }
    out.sort((a, b) => a.id - b.id);
    return out;
}

/**
 * Starting at the type clause of a field declaration, return everything
 * up to (but excluding) the closing `)` of the field header.
 */
function readTypeClause(block: string, start: number): string {
    let depth = 0;
    let i = start;
    while (i < block.length) {
        const c = block[i];
        if (c === '(' || c === '[') { depth++; }
        else if (c === ')' || c === ']') {
            if (depth === 0) { break; }
            depth--;
        }
        i++;
    }
    return block.slice(start, i).trim();
}
