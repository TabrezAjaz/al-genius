/**
 * Auto-fix loop for AL compile errors.
 *
 * High-level flow:
 *   1. Scan AL diagnostics from the workspace (live, no manual build).
 *   2. Confirm with the user (count + summary).
 *   3. For each iteration (up to MAX_ITERATIONS):
 *      a. For each error: build prompt, call LLM, apply replacement
 *         through the active editor, register the edit for Keep/Undo.
 *      b. Save touched files.
 *      c. Await the language server's next diagnostics-changed event
 *         (or a small timeout) so the next scan sees fresh state.
 *      d. Re-scan. If error count did not drop, stop (no progress).
 *   4. Final summary with Review All / Keep All / Undo All actions.
 *
 * AI is bounded by:
 *   - Per-error retry budget = 1 (we don't loop on the same error).
 *   - Per-loop iteration cap = 5.
 *   - User cancellation through the progress notification.
 *
 * Why this beats nothing-else-exists:
 *   No competitor in the AL ecosystem runs an AI fix loop against live
 *   compiler diagnostics. AL Code Outline transforms are mechanical;
 *   AL Productivity Pack only indexes events. We close the loop end-to-end.
 */

import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { EditSession, computeInsertedRange } from '../editTracker';
import {
    AlDiagnostic,
    scanAlDiagnostics,
    extractContext,
    waitForDiagnosticsRefresh
} from './diagnosticsScanner';
import {
    AUTO_FIX_SYSTEM_PROMPT,
    buildAutoFixPrompt,
    parseAutoFixResponse
} from './fixPrompts';

const MAX_ITERATIONS = 5;

export async function runAutoFixWorkspace(
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    const initial = scanAlDiagnostics(false);
    if (initial.length === 0) {
        vscode.window.showInformationMessage('AL Genius: No AL errors detected. Workspace is clean.');
        return;
    }

    const proceed = await vscode.window.showInformationMessage(
        `AL Genius: ${initial.length} AL error${initial.length === 1 ? '' : 's'} found across ${countFiles(initial)} file${countFiles(initial) === 1 ? '' : 's'}. Try to fix with AI?`,
        { modal: true, detail: previewDiagnostics(initial) },
        'Fix with AI',
        'Cancel'
    );
    if (proceed !== 'Fix with AI') { return; }

    let totalApplied = 0;
    let totalSkipped = 0;
    let cancelled = false;

    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'AL Genius: Auto-fixing AL errors...',
        cancellable: true
    }, async (progress, token) => {
        let prevCount = initial.length;
        let attemptedKeys = new Set<string>();

        for (let iter = 1; iter <= MAX_ITERATIONS; iter++) {
            if (token.isCancellationRequested) { cancelled = true; break; }
            const diags = scanAlDiagnostics(false);
            if (diags.length === 0) { break; }

            // Filter out errors we've already attempted this run to avoid
            // burning iterations on cases the AI consistently declines.
            const todo = diags.filter(d => !attemptedKeys.has(keyOf(d)));
            if (todo.length === 0) { break; }

            const touchedUris: vscode.Uri[] = [];
            for (let i = 0; i < todo.length; i++) {
                if (token.isCancellationRequested) { cancelled = true; break; }
                const d = todo[i];
                attemptedKeys.add(keyOf(d));
                progress.report({
                    message: `Iter ${iter}/${MAX_ITERATIONS} | (${i + 1}/${todo.length}) ${d.code || ''} ${shortMsg(d.message)}`,
                    increment: 100 / todo.length / MAX_ITERATIONS
                });
                const applied = await fixOne(client, editSession, d);
                if (applied) {
                    totalApplied++;
                    touchedUris.push(d.uri);
                } else {
                    totalSkipped++;
                }
            }

            // Save and let the language server re-analyse.
            for (const uri of dedupeUris(touchedUris)) {
                const doc = await vscode.workspace.openTextDocument(uri);
                if (doc.isDirty) { await doc.save(); }
            }
            if (touchedUris.length > 0) {
                await waitForDiagnosticsRefresh(dedupeUris(touchedUris), 3000);
            }

            const newDiags = scanAlDiagnostics(false);
            if (newDiags.length >= prevCount) { break; } // no progress -> bail
            prevCount = newDiags.length;
        }
    });

    const remaining = scanAlDiagnostics(false).length;
    const fixed = initial.length - remaining;
    const tail = cancelled ? ' (cancelled)' : '';
    const summary = `Auto-fix: ${fixed} fixed, ${remaining} remaining, ${totalSkipped} skipped${tail}.`;

    vscode.window.showInformationMessage(summary, 'Review All', 'Keep All', 'Undo All').then(act => {
        if (act === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
        else if (act === 'Keep All') { vscode.commands.executeCommand('alGenius.keepAllEdits'); }
        else if (act === 'Undo All') { vscode.commands.executeCommand('alGenius.undoAllEdits'); }
    });
}

/**
 * Fix a single diagnostic: ask the LLM, parse the response, apply the
 * replacement through the active editor of the affected document.
 * Returns true when an edit was applied; false when skipped or failed.
 *
 * Exported so the Code Action provider can reuse the exact same logic
 * for the inline lightbulb "AI Fix" quick fix.
 */
export async function fixOne(
    client: OllamaClient,
    editSession: EditSession,
    diag: AlDiagnostic
): Promise<boolean> {
    let ctx;
    try { ctx = await extractContext(diag, 4); }
    catch { return false; }

    const relativePath = vscode.workspace.asRelativePath(diag.uri);
    const prompt = buildAutoFixPrompt(diag, ctx, relativePath);

    let raw: string;
    try { raw = await client.generate(prompt, AUTO_FIX_SYSTEM_PROMPT); }
    catch { return false; }

    const parsed = parseAutoFixResponse(raw);
    if (!parsed || 'skip' in parsed) { return false; }

    // Apply via WorkspaceEdit so we don't require the file to be active.
    const we = new vscode.WorkspaceEdit();
    const replaceRange = ctx.replaceRange;
    we.replace(diag.uri, replaceRange, parsed.fix);
    const ok = await vscode.workspace.applyEdit(we);
    if (!ok) { return false; }

    const insertedRange = computeInsertedRange(replaceRange.start, parsed.fix);
    editSession.addEdit({
        uri: diag.uri,
        originalText: ctx.offendingLineText,
        insertedText: parsed.fix,
        insertedRange,
        timestamp: Date.now()
    });
    return true;
}

function keyOf(d: AlDiagnostic): string {
    return `${d.uri.toString()}|${d.line}|${d.code}|${d.message}`;
}

function countFiles(diags: AlDiagnostic[]): number {
    const set = new Set<string>();
    for (const d of diags) { set.add(d.uri.toString()); }
    return set.size;
}

function dedupeUris(uris: vscode.Uri[]): vscode.Uri[] {
    const seen = new Set<string>();
    const out: vscode.Uri[] = [];
    for (const u of uris) {
        const k = u.toString();
        if (seen.has(k)) { continue; }
        seen.add(k);
        out.push(u);
    }
    return out;
}

function shortMsg(msg: string): string {
    const collapsed = msg.replace(/\s+/g, ' ').trim();
    return collapsed.length > 60 ? collapsed.slice(0, 57) + '...' : collapsed;
}

function previewDiagnostics(diags: AlDiagnostic[]): string {
    const max = 8;
    const lines = diags.slice(0, max).map(d => {
        const rel = vscode.workspace.asRelativePath(d.uri);
        const code = d.code ? ` [${d.code}]` : '';
        return `* ${rel}:${d.line + 1}${code} ${shortMsg(d.message)}`;
    });
    if (diags.length > max) {
        lines.push(`... and ${diags.length - max} more`);
    }
    return lines.join('\n');
}
