/**
 * Read live AL compiler diagnostics from VS Code.
 *
 * The Microsoft AL Language extension publishes diagnostics through the
 * Language Server Protocol as soon as the user opens or edits a file, so
 * we never need to invoke `al.package` ourselves - we just read what is
 * already there.
 *
 * Helpers:
 *   - scanAlDiagnostics(): every Error severity diagnostic on .al files.
 *   - extractContext(): the offending line plus a handful of surrounding
 *     lines, used by the AI fixer to know what to replace.
 *   - waitForDiagnosticsRefresh(): a Promise that resolves the next time
 *     diagnostics change for any of the listed URIs (with timeout). The
 *     auto-fix loop awaits this between iterations so the language
 *     server has a chance to re-analyse after a fix.
 */

import * as vscode from 'vscode';

export interface AlDiagnostic {
    uri: vscode.Uri;
    line: number;        // 0-based
    range: vscode.Range;
    severity: vscode.DiagnosticSeverity;
    code: string;        // e.g. "AL0118", "AA0137"
    message: string;
    source?: string;
}

/**
 * Collect every Error-severity diagnostic on .al files in the workspace.
 * Warnings and info diagnostics are returned only when `includeWarnings`
 * is true (used by the picker, not by the bulk fix loop).
 */
export function scanAlDiagnostics(includeWarnings = false): AlDiagnostic[] {
    const out: AlDiagnostic[] = [];
    const all = vscode.languages.getDiagnostics();
    for (const [uri, diags] of all) {
        if (!isAlUri(uri)) { continue; }
        for (const d of diags) {
            if (d.severity !== vscode.DiagnosticSeverity.Error && !includeWarnings) {
                continue;
            }
            out.push({
                uri,
                line: d.range.start.line,
                range: d.range,
                severity: d.severity,
                code: codeString(d.code),
                message: d.message,
                source: d.source
            });
        }
    }
    // Sort: by file, then by line ascending.
    out.sort((a, b) => {
        const aPath = a.uri.fsPath.toLowerCase();
        const bPath = b.uri.fsPath.toLowerCase();
        if (aPath < bPath) { return -1; }
        if (aPath > bPath) { return 1; }
        return a.line - b.line;
    });
    return out;
}

function codeString(code: vscode.Diagnostic['code']): string {
    if (typeof code === 'string') { return code; }
    if (typeof code === 'number') { return String(code); }
    if (code && typeof code === 'object' && 'value' in code) { return String((code as any).value); }
    return '';
}

function isAlUri(uri: vscode.Uri): boolean {
    return uri.scheme === 'file' && uri.fsPath.toLowerCase().endsWith('.al');
}

export interface DiagnosticContext {
    /** Document the diagnostic lives in. */
    document: vscode.TextDocument;
    /** The full text of the offending line. */
    offendingLineText: string;
    /** Range that covers the offending line (or a small window around it). */
    replaceRange: vscode.Range;
    /** Numbered code snippet with the offending line marked by >>>. */
    snippet: string;
}

/**
 * Build a small line-numbered snippet around the diagnostic so the AI
 * fixer has just enough context to replace the right text. We default
 * to 4 lines before and after, but never extend past the document edges.
 */
export async function extractContext(
    diag: AlDiagnostic,
    contextLines = 4
): Promise<DiagnosticContext> {
    const doc = await vscode.workspace.openTextDocument(diag.uri);
    const startLine = Math.max(0, diag.line - contextLines);
    const endLine = Math.min(doc.lineCount - 1, diag.line + contextLines);

    const lines: string[] = [];
    for (let i = startLine; i <= endLine; i++) {
        const marker = i === diag.line ? '>>>' : '   ';
        lines.push(`${pad(i + 1, 4)} | ${marker} ${doc.lineAt(i).text}`);
    }

    return {
        document: doc,
        offendingLineText: doc.lineAt(diag.line).text,
        // Replace the whole offending line by default; AI may return more
        // than one line and that is fine - the editor edit handles it.
        replaceRange: doc.lineAt(diag.line).range,
        snippet: lines.join('\n')
    };
}

function pad(n: number, width: number): string {
    const s = String(n);
    return s.length >= width ? s : ' '.repeat(width - s.length) + s;
}

/**
 * Resolve once the diagnostics collection for any of the given URIs
 * changes, or after `timeoutMs` (best-effort - the AL language server
 * usually re-analyses within ~500-1500 ms of a save).
 */
export function waitForDiagnosticsRefresh(uris: vscode.Uri[], timeoutMs = 3000): Promise<void> {
    const wanted = new Set(uris.map(u => u.toString()));
    return new Promise<void>(resolve => {
        const timer = setTimeout(() => { sub.dispose(); resolve(); }, timeoutMs);
        const sub = vscode.languages.onDidChangeDiagnostics(e => {
            for (const u of e.uris) {
                if (wanted.has(u.toString())) {
                    clearTimeout(timer);
                    sub.dispose();
                    resolve();
                    return;
                }
            }
        });
    });
}
