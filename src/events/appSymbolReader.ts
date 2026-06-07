/**
 * Extract published events from a Microsoft AL .app symbol package.
 *
 * Modern BC .app files (v22+) embed the raw .al source files of every
 * object directly inside the ZIP archive - e.g. `Sales-Post.Codeunit.al`,
 * `Customer.Table.al`. We parse those for event publisher attributes
 * (`[IntegrationEvent]` / `[BusinessEvent]` / `[InternalEvent]`) instead
 * of parsing the giant SymbolReference.json that ships alongside (often
 * 50+ MB and slow / unreliable to parse).
 *
 * This lets the subscriber generator surface BC base-app events the user
 * could never realistically remember by name.
 */

import * as vscode from 'vscode';
import { readAppFile, listAppEntries } from './zipReader';
import { PublishedEvent, EventKind, EventParameter } from './eventTypes';

/**
 * Read every event publisher out of `appUri`.
 *
 * Modern BC .app files (v22+) embed raw .al source files for every object.
 * Parsing those is far faster and more reliable than the giant
 * SymbolReference.json that ships alongside (often 50+ MB, parse can
 * freeze VS Code). We:
 *   1. List archive entries
 *   2. Filter to *.Codeunit.al / *.Table.al / *.Page.al / *.Report.al
 *      / *.Query.al / *.Xmlport.al
 *   3. Run a regex sweep for [IntegrationEvent] / [BusinessEvent] /
 *      [InternalEvent] attributes and extract the procedure signature
 *      that follows.
 *
 * Returns an empty array on any failure so callers can safely concatenate.
 */
export async function readEventsFromApp(appUri: vscode.Uri): Promise<PublishedEvent[]> {
    let bytes: Uint8Array;
    try { bytes = await vscode.workspace.fs.readFile(appUri); }
    catch { return []; }

    let entries: string[];
    try { entries = listAppEntries(bytes); }
    catch { return []; }

    const HOST_TYPE_RE = /\.(Codeunit|Table|Page|Report|Query|Xmlport|TableExt|PageExt|ReportExt)\.al$/i;
    const out: PublishedEvent[] = [];

    for (const entry of entries) {
        if (!HOST_TYPE_RE.test(entry)) { continue; }
        const text = readAppFile(bytes, entry);
        if (!text) { continue; }

        const header = parseHeader(text);
        if (!header) { continue; }
        if (!['codeunit', 'table', 'page', 'report', 'query', 'xmlport'].includes(header.objectType)) { continue; }

        const events = extractEventsFromText(text, appUri, header);
        out.push(...events);
    }
    return out;
}

interface HostHeader {
    objectType: 'codeunit' | 'table' | 'page' | 'report' | 'query' | 'xmlport';
    objectId: number;
    objectName: string;
}

const HEADER_RE = /\b(codeunit|table|page|report|query|xmlport)\s+(\d+)\s+("([^"]+)"|([A-Za-z0-9_]+))/i;

function parseHeader(text: string): HostHeader | undefined {
    const m = HEADER_RE.exec(text);
    if (!m) { return undefined; }
    return {
        objectType: m[1].toLowerCase() as HostHeader['objectType'],
        objectId: parseInt(m[2], 10),
        objectName: m[4] ?? m[5] ?? ''
    };
}

/**
 * Walk the AL source looking for event-publisher procedures, i.e.
 *
 *   [IntegrationEvent(false, false)]
 *   local procedure OnBeforePostSalesDoc(var SalesHeader: Record "Sales Header"; ...)
 *
 * We deliberately stay tolerant of formatting: any combination of
 * whitespace, newlines and intervening comments between the attribute
 * and the procedure header is allowed.
 */
function extractEventsFromText(text: string, uri: vscode.Uri, host: HostHeader): PublishedEvent[] {
    const out: PublishedEvent[] = [];
    const attrRe = /\[\s*(IntegrationEvent|BusinessEvent|InternalEvent)\s*\(/gi;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(text)) !== null) {
        const kind = capitalizeKind(attrMatch[1]);

        // Find the procedure header AFTER this attribute (within ~2000 chars).
        const slice = text.slice(attrMatch.index, attrMatch.index + 2000);
        const procRe = /\bprocedure\s+([A-Za-z_]\w*)\s*\(([\s\S]*?)\)/;
        const proc = procRe.exec(slice);
        if (!proc) { continue; }

        const name = proc[1];
        const rawParams = proc[2].trim();
        const parameters = parseParameterList(rawParams);

        out.push({
            hostObjectType: host.objectType,
            hostObjectId: host.objectId,
            hostObjectName: host.objectName,
            kind,
            name,
            parametersText: parameters.map(p => `${p.isVar ? 'var ' : ''}${p.declaration}`).join('; '),
            parameters,
            uri,
            line: 0
        });
    }
    return out;
}

function capitalizeKind(raw: string): EventKind {
    const lower = raw.toLowerCase();
    if (lower === 'businessevent') { return 'BusinessEvent'; }
    if (lower === 'internalevent') { return 'InternalEvent'; }
    return 'IntegrationEvent';
}

/**
 * Split a parameter list (without enclosing parens) into structured
 * EventParameter records. Handles the `var` modifier and ignores
 * default values after `=`.
 */
function parseParameterList(raw: string): EventParameter[] {
    if (!raw.trim()) { return []; }

    // Split on `;` but respect string/quoted-name boundaries.
    const parts: string[] = [];
    let buf = '';
    let inQuote = false;
    let depth = 0;
    for (const ch of raw) {
        if (ch === '"') { inQuote = !inQuote; buf += ch; continue; }
        if (!inQuote) {
            if (ch === '(' || ch === '[') { depth++; }
            else if (ch === ')' || ch === ']') { depth--; }
            else if (ch === ';' && depth === 0) {
                parts.push(buf.trim());
                buf = '';
                continue;
            }
        }
        buf += ch;
    }
    if (buf.trim()) { parts.push(buf.trim()); }

    const out: EventParameter[] = [];
    for (let p of parts) {
        if (!p) { continue; }
        // Strip default-value tail.
        const eq = indexOfTopLevel(p, '=');
        if (eq >= 0) { p = p.slice(0, eq).trim(); }

        let isVar = false;
        const lower = p.toLowerCase();
        if (lower.startsWith('var ')) {
            isVar = true;
            p = p.slice(4).trim();
        } else if (lower.startsWith('temporary ')) {
            // rare but possible: temporary modifier without var
            p = p.slice('temporary '.length).trim();
        }

        out.push({ declaration: p, isVar });
    }
    return out;
}

function indexOfTopLevel(s: string, ch: string): number {
    let inQuote = false;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '"') { inQuote = !inQuote; continue; }
        if (inQuote) { continue; }
        if (c === '(' || c === '[') { depth++; }
        else if (c === ')' || c === ']') { depth--; }
        else if (c === ch && depth === 0) { return i; }
    }
    return -1;
}

/** Locate every .app file in the workspace's .alpackages folders. */
export async function findAppPackages(): Promise<vscode.Uri[]> {
    return await vscode.workspace.findFiles(
        '**/.alpackages/*.app',
        '**/{node_modules,out,bin,.snapshots}/**',
        200
    );
}
