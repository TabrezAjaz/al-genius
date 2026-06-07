/**
 * Solution Mode orchestrator.
 *
 * End-to-end UX flow (no webview - reuses existing VS Code primitives):
 *   1. InputBox    : free-text request from the user.
 *   2. Progress    : "Planning your solution..." (LLM call).
 *   3. QuickPick   : multi-select of planned objects (default all checked,
 *                    description shows id + type, detail shows purpose).
 *   4. Confirm     : modal showing what will be generated.
 *   5. Progress    : sequential per-object generation with object name + index.
 *   6. Apply loop  : reuses applyCodeAsAlFile for each generated block, so
 *                    cross-file resolution, conflict prompts, optional diff
 *                    preview and Keep/Undo all keep working.
 *   7. Toast       : final summary with Review All / Keep All / Undo All.
 *
 * Everything stays cancellable. Failures in one object do NOT abort the
 * whole batch - they are surfaced as warnings, the rest continues.
 */

import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { planSolution } from './solutionPlanner';
import { generateSolution } from './solutionExecutor';
import { ResolvedObject, ResolvedPlan, GeneratedObject } from './solutionTypes';
import { applyCodeAsAlFile } from '../alFileCreator';
import { EditSession } from '../editTracker';

export async function runSolutionBuilder(
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    // 1. Free-text request
    const request = await vscode.window.showInputBox({
        title: 'AL Genius: Build Solution',
        prompt: 'Describe the AL extension / module / feature you want to build.',
        placeHolder: 'e.g. Student Management with Student table, list & card pages, and a validation codeunit',
        ignoreFocusOut: true,
        validateInput: v => v.trim().length > 0 ? null : 'Enter a description.'
    });
    if (!request) { return; }

    // 2. Planner
    let plan: ResolvedPlan;
    try {
        const outcome = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Planning your solution...',
            cancellable: false
        }, async () => planSolution({ client, request }));
        plan = outcome.plan;
    } catch (err: any) {
        vscode.window.showErrorMessage(`AL Genius: ${err?.message ?? err}`);
        return;
    }

    // 3. QuickPick - let user pick which planned objects to actually generate
    const picked = await pickObjectsFromPlan(plan);
    if (!picked || picked.length === 0) { return; }

    // 4. Confirm
    const summary = picked.map(o => `* ${o.type} ${o.id} "${o.name}"`).join('\n');
    const confirm = await vscode.window.showInformationMessage(
        `Generate ${picked.length} object${picked.length > 1 ? 's' : ''} for "${plan.name}"?`,
        { modal: true, detail: summary + '\n\nThis will make one LLM call per object.' },
        'Generate'
    );
    if (confirm !== 'Generate') { return; }

    // 5. Sequential generation with progress + cancel
    const filteredPlan: ResolvedPlan = { ...plan, objects: picked };
    let generated: GeneratedObject[] = [];
    let cancelled = false;
    try {
        generated = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `AL Genius: Generating "${plan.name}"`,
            cancellable: true
        }, async (progress, token) => {
            return await generateSolution({
                client,
                plan: filteredPlan,
                isCancelled: () => { if (token.isCancellationRequested) { cancelled = true; } return cancelled; },
                onProgress: (i, total, current) => {
                    progress.report({
                        message: `(${i + 1}/${total}) ${current.type} "${current.name}"`,
                        increment: 100 / total
                    });
                }
            });
        });
    } catch (err: any) {
        vscode.window.showErrorMessage(`AL Genius: Generation failed - ${err?.message ?? err}`);
        return;
    }

    if (generated.length === 0) {
        vscode.window.showInformationMessage('AL Genius: No objects were generated.');
        return;
    }

    // 6. Apply loop - reuses the full Apply pipeline (cross-file mode,
    // conflict prompts, optional diff preview, Keep/Undo tracking).
    let applied = 0;
    let failed = 0;
    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `AL Genius: Creating ${generated.length} file${generated.length > 1 ? 's' : ''}...`,
        cancellable: true
    }, async (progress, token) => {
        for (let i = 0; i < generated.length; i++) {
            if (token.isCancellationRequested) { break; }
            const g = generated[i];
            progress.report({
                message: `(${i + 1}/${generated.length}) ${g.object.suggestedFileName}`,
                increment: 100 / generated.length
            });
            try {
                const result = await applyCodeAsAlFile(g.code, editSession);
                if (result) { applied++; } else { failed++; }
            } catch (err: any) {
                failed++;
                vscode.window.showWarningMessage(
                    `AL Genius: Could not apply ${g.object.suggestedFileName} - ${err?.message ?? err}`
                );
            }
        }
    });

    // 7. Final summary toast
    const pendingFiles = editSession.fileCount();
    const msg = failed === 0
        ? `Solution "${plan.name}": applied ${applied} file${applied > 1 ? 's' : ''}. ${pendingFiles} pending review.`
        : `Solution "${plan.name}": applied ${applied}, ${failed} skipped/failed. ${pendingFiles} pending review.`;
    vscode.window.showInformationMessage(msg, 'Review All', 'Keep All', 'Undo All').then(action => {
        if (action === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
        else if (action === 'Keep All') { vscode.commands.executeCommand('alGenius.keepAllEdits'); }
        else if (action === 'Undo All') { vscode.commands.executeCommand('alGenius.undoAllEdits'); }
    });
}

/**
 * Multi-select QuickPick over the planned objects. Defaults to all
 * picked so the common case is a single Enter press.
 */
async function pickObjectsFromPlan(plan: ResolvedPlan): Promise<ResolvedObject[] | undefined> {
    interface Item extends vscode.QuickPickItem { object: ResolvedObject; }
    const items: Item[] = plan.objects.map(o => ({
        label: `$(${iconFor(o.type)}) ${o.name}`,
        description: `${o.type} ${o.id}`,
        detail: composeDetail(o),
        object: o,
        picked: true
    }));

    const picked = await vscode.window.showQuickPick(items, {
        title: `Plan for "${plan.name}" - pick which objects to generate (${items.length} planned)`,
        canPickMany: true,
        ignoreFocusOut: true,
        matchOnDescription: true,
        matchOnDetail: true
    });
    if (!picked) { return undefined; }
    return picked.map(p => p.object);
}

function iconFor(type: string): string {
    switch (type) {
        case 'table': case 'tableextension': return 'table';
        case 'page': case 'pageextension': return 'browser';
        case 'codeunit': return 'symbol-method';
        case 'report': case 'reportextension': return 'file';
        case 'query': return 'search';
        case 'xmlport': return 'file-code';
        case 'enum': case 'enumextension': return 'symbol-enum';
        case 'interface': return 'symbol-interface';
        case 'permissionset': case 'permissionsetextension': return 'key';
        default: return 'package';
    }
}

function composeDetail(o: ResolvedObject): string {
    const parts: string[] = [];
    if (o.purpose) { parts.push(o.purpose); }
    if (o.extends) { parts.push(`extends "${o.extends}"`); }
    if (o.pageType) { parts.push(`PageType=${o.pageType}`); }
    if (o.sourceTable) { parts.push(`SourceTable="${o.sourceTable}"`); }
    if (o.fields && o.fields.length > 0) {
        parts.push(`${o.fields.length} field${o.fields.length > 1 ? 's' : ''}`);
    }
    if (o.procedures && o.procedures.length > 0) {
        parts.push(`${o.procedures.length} procedure${o.procedures.length > 1 ? 's' : ''}`);
    }
    parts.push(`-> ${o.suggestedFileName}`);
    return parts.join(' | ');
}
