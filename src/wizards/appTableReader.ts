/**
 * Extract tables (with fields) from Microsoft AL .app symbol packages.
 *
 * Modern BC .app files (v22+) embed the raw .al source files of every
 * object directly inside the ZIP archive - e.g. `Customer.Table.al`,
 * `SalesHeader.Table.al`. This is MUCH faster to read than the giant
 * 50+ MB `SymbolReference.json` that sits next to them.
 *
 * Strategy:
 *   1. Open each .app as a ZIP (after stripping the 40-byte AL header)
 *   2. Pull every entry ending in `.Table.al` or `.TableExt.al`
 *   3. Run the existing workspace table parser on each file
 *
 * This gives the Page wizard form access to every BC standard table
 * (Customer, Vendor, Item, Sales Header, ...) with its real fields.
 *
 * Reuses the existing `zipReader.ts` from the events subsystem.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { readAppFile, listAppEntries } from '../events/zipReader';
import { ScannedTable, extractTablesFromText } from './tableScanner';

/**
 * Find all Microsoft *.app packages in the workspace's `.alpackages` folder.
 * Returns absolute file URIs. Empty array when none found.
 */
export async function findSymbolPackages(): Promise<vscode.Uri[]> {
    const apps = await vscode.workspace.findFiles('**/.alpackages/*.app', undefined, 50);
    return apps;
}

/**
 * Read every table object out of a single .app file by extracting the
 * `.Table.al` / `.TableExt.al` entries and parsing each with the regular
 * workspace table scanner.
 *
 * `sourceLabel` is used as a human-readable origin tag (e.g. "Base App",
 * "System App") so the picker can show which package a table came from.
 */
export async function readTablesFromApp(appUri: vscode.Uri, sourceLabel: string): Promise<ScannedTable[]> {
    let bytes: Uint8Array;
    try { bytes = await vscode.workspace.fs.readFile(appUri); }
    catch { return []; }

    let entries: string[];
    try { entries = listAppEntries(bytes); }
    catch { return []; }

    const tableEntries = entries.filter(e => /\.(Table|TableExt)\.al$/i.test(e));
    const out: ScannedTable[] = [];

    for (const entry of tableEntries) {
        const text = readAppFile(bytes, entry);
        if (!text) { continue; }
        try {
            const parsed = extractTablesFromText(text, appUri);
            for (const t of parsed) {
                // Stamp the source label so the UI can show where the table came from.
                out.push({
                    ...t,
                    fileUri: appUri,
                    relativePath: `${sourceLabel}: ${t.name}`
                });
            }
        } catch {
            // Parse errors are non-fatal; skip the file and continue.
        }
    }

    return out;
}

/**
 * Helper used by the diagnostic command to introspect what's actually
 * inside a .app file.
 */
export async function describeAppPackage(appUri: vscode.Uri): Promise<{
    fileName: string;
    sizeBytes: number;
    entries: string[];
    tableSourceFileCount: number;
    sampleTableFiles: string[];
    tableCount: number;
    parseError?: string;
    note?: string;
}> {
    const fileName = path.basename(appUri.fsPath);
    let bytes: Uint8Array;
    try { bytes = await vscode.workspace.fs.readFile(appUri); }
    catch (err: any) {
        return { fileName, sizeBytes: 0, entries: [], tableSourceFileCount: 0, sampleTableFiles: [], tableCount: 0, parseError: String(err?.message ?? err) };
    }

    let entries: string[] = [];
    try { entries = listAppEntries(bytes); }
    catch (err: any) {
        return { fileName, sizeBytes: bytes.length, entries: [], tableSourceFileCount: 0, sampleTableFiles: [], tableCount: 0, parseError: 'ZIP read failed: ' + (err?.message ?? err) };
    }

    const tableEntries = entries.filter(e => /\.(Table|TableExt)\.al$/i.test(e));
    if (tableEntries.length === 0) {
        return {
            fileName,
            sizeBytes: bytes.length,
            entries,
            tableSourceFileCount: 0,
            sampleTableFiles: [],
            tableCount: 0,
            note: 'No .Table.al / .TableExt.al source files in this .app. Either it has no tables or uses an older binary symbol format.'
        };
    }

    const tables = await readTablesFromApp(appUri, fileName);
    return {
        fileName,
        sizeBytes: bytes.length,
        entries,
        tableSourceFileCount: tableEntries.length,
        sampleTableFiles: tableEntries.slice(0, 10),
        tableCount: tables.length
    };
}

/**
 * Scan every .app package in `.alpackages/` and merge the results.
 */
export async function readWorkspaceSymbolTables(token?: vscode.CancellationToken): Promise<ScannedTable[]> {
    const apps = await findSymbolPackages();
    const out: ScannedTable[] = [];
    for (const uri of apps) {
        if (token?.isCancellationRequested) { break; }
        const label = deriveAppLabel(uri);
        const tables = await readTablesFromApp(uri, label);
        out.push(...tables);
    }
    return out;
}

// ------------------------------------------------------------------
// internals
// ------------------------------------------------------------------

/**
 * Turn a .app file name like
 *   "Microsoft_Base Application_28.1.49838.51100.app"
 * into a friendly label like "Base App".
 */
function deriveAppLabel(uri: vscode.Uri): string {
    const base = path.basename(uri.fsPath, '.app');
    let name = base.replace(/^Microsoft_/, '');
    name = name.replace(/_\d+(\.\d+)*\.?\d*$/, '');
    const map: Record<string, string> = {
        'Base Application': 'Base App',
        'System Application': 'System App',
        'Business Foundation': 'Business Foundation',
        'Application': 'Application',
        'System': 'System'
    };
    return map[name] ?? name;
}
