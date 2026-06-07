/**
 * AL object id allocation.
 *
 * Reads the workspace `app.json` to discover the allowed object id
 * range(s), then scans existing .al files to figure out which ids are
 * already taken so wizards can suggest the next free id by object type.
 *
 * BC convention: ids are scoped per object type. table 50100 does NOT
 * conflict with page 50100, so we track used ids per type.
 */

import * as vscode from 'vscode';
import { AlObjectType } from '../alFileParser';

export interface IdRange {
    from: number;
    to: number;
}

export interface AppManifest {
    /** Path to the app.json that produced this manifest. */
    uri: vscode.Uri;
    name?: string;
    publisher?: string;
    version?: string;
    /** All declared id ranges. We support both `idRange` (legacy) and `idRanges`. */
    ranges: IdRange[];
}

const DEFAULT_RANGE: IdRange = { from: 50000, to: 99999 };

/**
 * Locate the closest app.json - prefer the one owning the active
 * editor's file, fall back to the first .alpackages-less workspace folder.
 * Returns undefined when no AL project structure exists.
 */
export async function findAppManifest(): Promise<AppManifest | undefined> {
    const candidates = await vscode.workspace.findFiles(
        '**/app.json',
        '**/{node_modules,.alpackages,out,bin}/**',
        20
    );
    if (candidates.length === 0) { return undefined; }

    // Prefer the one nearest the active editor's file.
    const active = vscode.window.activeTextEditor?.document.uri.fsPath;
    let chosen = candidates[0];
    if (active) {
        let best = -1;
        for (const c of candidates) {
            const len = sharedPrefixLen(active, c.fsPath);
            if (len > best) {
                best = len;
                chosen = c;
            }
        }
    }
    return await readAppManifest(chosen);
}

async function readAppManifest(uri: vscode.Uri): Promise<AppManifest | undefined> {
    try {
        const bytes = await vscode.workspace.fs.readFile(uri);
        const json = JSON.parse(Buffer.from(bytes).toString('utf8'));
        const ranges = extractRanges(json);
        return {
            uri,
            name: typeof json.name === 'string' ? json.name : undefined,
            publisher: typeof json.publisher === 'string' ? json.publisher : undefined,
            version: typeof json.version === 'string' ? json.version : undefined,
            ranges: ranges.length > 0 ? ranges : [DEFAULT_RANGE]
        };
    } catch {
        return undefined;
    }
}

function extractRanges(json: any): IdRange[] {
    const out: IdRange[] = [];
    if (Array.isArray(json.idRanges)) {
        for (const r of json.idRanges) {
            if (typeof r?.from === 'number' && typeof r?.to === 'number') {
                out.push({ from: r.from, to: r.to });
            }
        }
    }
    if (out.length === 0 && json.idRange && typeof json.idRange.from === 'number' && typeof json.idRange.to === 'number') {
        out.push({ from: json.idRange.from, to: json.idRange.to });
    }
    return out;
}

function sharedPrefixLen(a: string, b: string): number {
    let i = 0;
    while (i < a.length && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) { i++; }
    return i;
}

/**
 * Collect the set of ids already used by AL objects of `type` across the
 * entire workspace. We use a single regex on each .al file head rather
 * than a full parse - good enough for id discovery.
 */
export async function scanUsedIds(type: AlObjectType): Promise<Set<number>> {
    const used = new Set<number>();
    const files = await vscode.workspace.findFiles(
        '**/*.al',
        '**/{node_modules,.alpackages,out,bin,.snapshots}/**',
        5000
    );
    const headerRe = new RegExp(`^\\s*${type}\\b\\s+(\\d+)\\b`, 'im');
    for (const uri of files) {
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const head = Buffer.from(bytes).toString('utf8').slice(0, 800);
            const m = headerRe.exec(head);
            if (m) {
                const id = parseInt(m[1], 10);
                if (!isNaN(id)) { used.add(id); }
            }
        } catch {
            // unreadable file: skip
        }
    }
    return used;
}

/**
 * Suggest the next free id for `type` inside any of the manifest's
 * ranges. Returns the smallest unused number across all ranges, or
 * undefined when every range is exhausted (highly unlikely).
 */
export async function suggestNextId(
    type: AlObjectType,
    manifest: AppManifest | undefined
): Promise<{ id: number; range: IdRange; manifest?: AppManifest } | undefined> {
    const ranges = manifest?.ranges ?? [DEFAULT_RANGE];
    const used = await scanUsedIds(type);
    for (const range of ranges) {
        for (let id = range.from; id <= range.to; id++) {
            if (!used.has(id)) {
                return { id, range, manifest };
            }
        }
    }
    return undefined;
}

/**
 * Validate that `id` is inside at least one manifest range AND not
 * already used by another object of the same type.
 */
export async function validateId(
    type: AlObjectType,
    id: number,
    manifest: AppManifest | undefined
): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!Number.isInteger(id) || id <= 0) {
        return { ok: false, reason: 'Id must be a positive integer.' };
    }
    const ranges = manifest?.ranges ?? [DEFAULT_RANGE];
    const inRange = ranges.some(r => id >= r.from && id <= r.to);
    if (!inRange) {
        const labels = ranges.map(r => `${r.from}..${r.to}`).join(', ');
        return { ok: false, reason: `Id ${id} is outside the allowed range(s) ${labels}.` };
    }
    const used = await scanUsedIds(type);
    if (used.has(id)) {
        return { ok: false, reason: `Id ${id} is already used by another ${type} in this workspace.` };
    }
    return { ok: true };
}
