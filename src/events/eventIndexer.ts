/**
 * Workspace event indexer.
 *
 * Scans every .al file in the workspace for procedures decorated with
 * [IntegrationEvent], [BusinessEvent], or [InternalEvent], then records
 * the host object info (codeunit/table/...) so the subscriber generator
 * can produce the correct `[EventSubscriber(...)]` attribute.
 *
 * Note: We deliberately do NOT scan .alpackages because those .app files
 * are binary archives - the AL Language extension parses them with its
 * own runtime which we cannot reuse from a third-party extension. Users
 * subscribing to base-app events can type the publisher manually in the
 * "Custom event" fallback.
 */

import * as vscode from 'vscode';
import { PublishedEvent, EventParameter, EventKind } from './eventTypes';
import { findAppPackages, readEventsFromApp } from './appSymbolReader';

const OBJECT_HEADER_RE =
    /^\s*(codeunit|table|page|report|query|xmlport)\s+(\d+)\s+(?:"([^"]+)"|([A-Za-z_]\w*))/im;

// Matches: [IntegrationEvent(false, false)] or [BusinessEvent(false)] etc.
// followed (on the next non-empty line) by an optional `local`/`internal`
// modifier and the `procedure <Name>(<params>)` line. We allow flexible
// whitespace and ignore the boolean args inside the attribute.
const EVENT_PUBLISHER_RE =
    /\[(IntegrationEvent|BusinessEvent|InternalEvent)\s*(?:\([^)]*\))?\]\s*\r?\n\s*(?:local\s+|internal\s+|protected\s+)?procedure\s+([A-Za-z_]\w*)\s*\(([\s\S]*?)\)/g;

/** globalState cache key for serialized package events. */
const CACHE_KEY = 'alGenius.eventIndex.v2';

interface CachedAppEvents {
    /** Map of app file path -> { mtime, events } */
    apps: Record<string, { mtime: number; events: SerializedEvent[] }>;
}

interface SerializedEvent {
    hostObjectType: PublishedEvent['hostObjectType'];
    hostObjectId: number;
    hostObjectName: string;
    kind: EventKind;
    name: string;
    parametersText: string;
    parameters: EventParameter[];
    uri: string;
    line: number;
}

export class EventIndex {
    private workspaceEvents: PublishedEvent[] = [];
    private packageEvents: PublishedEvent[] = [];
    private lastBuilt = 0;

    /** Number of events currently in the index (workspace + packages). */
    size(): number { return this.workspaceEvents.length + this.packageEvents.length; }

    workspaceSize(): number { return this.workspaceEvents.length; }
    packageSize(): number { return this.packageEvents.length; }

    /** Snapshot of every indexed event, workspace first then packages. */
    all(): PublishedEvent[] {
        return [...this.workspaceEvents, ...this.packageEvents];
    }

    /** Last build timestamp (ms since epoch). 0 means never. */
    builtAt(): number { return this.lastBuilt; }

    /**
     * Rebuild the workspace portion of the index by scanning every .al file.
     * Returns the number of workspace events found. Package events are
     * untouched (call rebuildPackages or rebuildAll for those).
     */
    async rebuildWorkspace(progress?: vscode.Progress<{ message?: string; increment?: number }>): Promise<number> {
        const files = await vscode.workspace.findFiles(
            '**/*.al',
            '**/{.alpackages,node_modules,out,bin,.snapshots}/**',
            5000
        );
        const next: PublishedEvent[] = [];
        for (let i = 0; i < files.length; i++) {
            const uri = files[i];
            progress?.report({
                message: `Workspace ${i + 1}/${files.length}`,
                increment: files.length > 0 ? 100 / files.length : undefined
            });
            try {
                const bytes = await vscode.workspace.fs.readFile(uri);
                const text = Buffer.from(bytes).toString('utf8');
                const host = parseObjectHeader(text);
                if (!host) { continue; }
                if (!['codeunit', 'table', 'page', 'report', 'query', 'xmlport'].includes(host.type)) { continue; }
                const found = extractEvents(text, uri, host);
                next.push(...found);
            } catch { /* skip unreadable */ }
        }
        this.workspaceEvents = next;
        this.lastBuilt = Date.now();
        return next.length;
    }

    /**
     * Rebuild the package portion: load every .app from .alpackages, read
     * SymbolReference.json out of each, and harvest event publishers.
     * Uses an mtime-keyed cache so unchanged .app files are reused.
     */
    async rebuildPackages(
        context: vscode.ExtensionContext,
        progress?: vscode.Progress<{ message?: string; increment?: number }>
    ): Promise<number> {
        const apps = await findAppPackages();
        if (apps.length === 0) {
            this.packageEvents = [];
            return 0;
        }
        const cache: CachedAppEvents = context.globalState.get<CachedAppEvents>(CACHE_KEY) ?? { apps: {} };
        const nextCache: CachedAppEvents = { apps: {} };
        const next: PublishedEvent[] = [];

        for (let i = 0; i < apps.length; i++) {
            const appUri = apps[i];
            progress?.report({
                message: `Symbols ${i + 1}/${apps.length}: ${shortName(appUri)}`,
                increment: 100 / apps.length
            });
            let mtime = 0;
            try { mtime = (await vscode.workspace.fs.stat(appUri)).mtime; } catch { /* ignore */ }

            const cached = cache.apps[appUri.toString()];
            if (cached && cached.mtime === mtime) {
                // Reuse cached events (rehydrate URIs).
                for (const e of cached.events) {
                    next.push({ ...e, uri: vscode.Uri.parse(e.uri) });
                }
                nextCache.apps[appUri.toString()] = cached;
                continue;
            }

            try {
                const events = await readEventsFromApp(appUri);
                next.push(...events);
                nextCache.apps[appUri.toString()] = {
                    mtime,
                    events: events.map(e => ({
                        hostObjectType: e.hostObjectType,
                        hostObjectId: e.hostObjectId,
                        hostObjectName: e.hostObjectName,
                        kind: e.kind,
                        name: e.name,
                        parametersText: e.parametersText,
                        parameters: e.parameters,
                        uri: e.uri.toString(),
                        line: e.line
                    }))
                };
            } catch {
                // Skip apps we can't read; do not poison the cache.
            }
        }

        await context.globalState.update(CACHE_KEY, nextCache);
        this.packageEvents = next;
        this.lastBuilt = Date.now();
        return next.length;
    }

    /** Convenience: rebuild both workspace and packages in one progress. */
    async rebuildAll(
        context: vscode.ExtensionContext,
        progress?: vscode.Progress<{ message?: string; increment?: number }>
    ): Promise<{ workspace: number; packages: number }> {
        const ws = await this.rebuildWorkspace(progress);
        const pk = await this.rebuildPackages(context, progress);
        return { workspace: ws, packages: pk };
    }

    /**
     * One-shot loader: if the index is empty, hydrate it from the cache
     * (instant), then schedule a background package re-scan in the
     * common case where mtimes match. Workspace events always scan
     * fresh since they're cheap.
     */
    async ensureLoaded(context: vscode.ExtensionContext): Promise<void> {
        if (this.size() > 0) { return; }
        // Hydrate package portion from cache if present.
        const cache = context.globalState.get<CachedAppEvents>(CACHE_KEY);
        if (cache && cache.apps) {
            for (const key of Object.keys(cache.apps)) {
                for (const e of cache.apps[key].events) {
                    this.packageEvents.push({ ...e, uri: vscode.Uri.parse(e.uri) });
                }
            }
        }
        // Always do a fresh workspace scan (cheap) so newly-added publishers
        // appear without a manual refresh.
        await this.rebuildWorkspace();
    }
}

interface ObjectHeader {
    type: string;
    id: number;
    name: string;
    headerOffset: number;
}

function parseObjectHeader(text: string): ObjectHeader | undefined {
    const m = OBJECT_HEADER_RE.exec(text);
    if (!m) { return undefined; }
    return {
        type: m[1].toLowerCase(),
        id: parseInt(m[2], 10),
        name: (m[3] ?? m[4] ?? '').trim(),
        headerOffset: m.index
    };
}

function extractEvents(text: string, uri: vscode.Uri, host: ObjectHeader): PublishedEvent[] {
    const out: PublishedEvent[] = [];
    EVENT_PUBLISHER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EVENT_PUBLISHER_RE.exec(text)) !== null) {
        const kind = m[1] as EventKind;
        const name = m[2];
        const paramsRaw = m[3] ?? '';
        out.push({
            hostObjectType: host.type as PublishedEvent['hostObjectType'],
            hostObjectId: host.id,
            hostObjectName: host.name,
            kind,
            name,
            parametersText: collapseWhitespace(paramsRaw),
            parameters: parseParameters(paramsRaw),
            uri,
            line: offsetToLine(text, m.index)
        });
    }
    return out;
}

function parseParameters(raw: string): EventParameter[] {
    const trimmed = raw.trim();
    if (!trimmed) { return []; }
    const items = splitTopLevel(trimmed, ';');
    return items.map(part => {
        const t = part.trim();
        const isVar = /^var\s+/i.test(t);
        const decl = t.replace(/^(var|temporary)\s+/i, '').trim();
        return { declaration: decl, isVar };
    }).filter(p => p.declaration.length > 0);
}

function splitTopLevel(s: string, sep: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let buf = '';
    for (const c of s) {
        if (c === '[' || c === '(' || c === '{') { depth++; buf += c; continue; }
        if (c === ']' || c === ')' || c === '}') { depth = Math.max(0, depth - 1); buf += c; continue; }
        if (c === sep && depth === 0) { parts.push(buf); buf = ''; continue; }
        buf += c;
    }
    if (buf.length > 0) { parts.push(buf); }
    return parts;
}

function collapseWhitespace(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
}

function offsetToLine(text: string, offset: number): number {
    let line = 0;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text[i] === '\n') { line++; }
    }
    return line;
}

function shortName(uri: vscode.Uri): string {
    const p = uri.fsPath;
    const slash = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    return slash >= 0 ? p.slice(slash + 1) : p;
}
