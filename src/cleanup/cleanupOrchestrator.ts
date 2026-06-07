/**
 * AI Code Cleanup orchestrator.
 *
 * UX flow:
 *   1. Validate active editor is an AL file.
 *   2. Warn on very large files (token budget).
 *   3. Multi-pick QuickPick of cleanup categories (defaults checked).
 *   4. LLM call with file content + selected categories.
 *   5. Extract cleaned AL code block.
 *   6. Show vscode.diff between current and proposed file (always - this is
 *      the safety net for bulk edits, regardless of the global preview setting).
 *   7. User confirms via modal -> write file via WorkspaceEdit so it goes
 *      through the active editor (Keep/Undo + CodeLens light up like every
 *      other AL Genius edit).
 *
 * AI advantage over a regex-based cleaner:
 *   - Multiple categories applied in ONE coherent pass instead of N separate
 *     ones that may fight each other.
 *   - Captions / docs derived semantically, not from string-mangling.
 *   - Edge cases (e.g. "is this variable actually unused?") handled with
 *     intent understanding rather than fragile pattern matching.
 */

import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { EditSession, computeInsertedRange } from '../editTracker';
import { CLEANUP_CATEGORIES, CleanupCategory } from './cleanupCategories';
import {
    CLEANUP_SYSTEM_PROMPT,
    buildCleanupPrompt,
    extractAlCodeBlock
} from './cleanupPrompts';
import { confirmWithDiff } from '../diffPreview';

const MAX_INLINE_BYTES = 80 * 1024; // ~80 KB - above this we ask for confirmation

export async function runCleanupActiveFile(
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('AL Genius: Open the .al file you want to clean up first.');
        return;
    }
    const doc = editor.document;
    if (doc.languageId !== 'al' && !doc.fileName.toLowerCase().endsWith('.al')) {
        vscode.window.showWarningMessage('AL Genius: Active editor is not an AL file.');
        return;
    }
    if (doc.isDirty) {
        const save = await vscode.window.showInformationMessage(
            'AL Genius: This file has unsaved changes. Save before cleanup?',
            'Save and continue',
            'Cancel'
        );
        if (save !== 'Save and continue') { return; }
        await doc.save();
    }

    // Pick categories.
    const selected = await pickCategories();
    if (!selected || selected.length === 0) { return; }

    // Soft warning for huge files - the LLM may truncate or hallucinate.
    const bytes = Buffer.byteLength(doc.getText(), 'utf8');
    if (bytes > MAX_INLINE_BYTES) {
        const proceed = await vscode.window.showWarningMessage(
            `AL Genius: This file is ${(bytes / 1024).toFixed(1)} KB. Cleanup quality drops on very large files. Continue anyway?`,
            'Continue',
            'Cancel'
        );
        if (proceed !== 'Continue') { return; }
    }

    // LLM call.
    const cleaned = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `AL Genius: Cleaning up ${vscode.workspace.asRelativePath(doc.uri)}...`,
        cancellable: false
    }, async () => {
        const prompt = buildCleanupPrompt({
            fileContent: doc.getText(),
            relativePath: vscode.workspace.asRelativePath(doc.uri),
            selected
        });
        const raw = await client.generate(prompt, CLEANUP_SYSTEM_PROMPT);
        return extractAlCodeBlock(raw);
    });

    if (!cleaned) {
        vscode.window.showErrorMessage('AL Genius: The cleanup response did not contain a code block. Try again or pick fewer categories.');
        return;
    }
    if (cleaned.trim() === doc.getText().trim()) {
        vscode.window.showInformationMessage('AL Genius: Nothing to change - file already conforms to the selected categories.');
        return;
    }

    // Always show diff for cleanup (this is a bulk edit, safety first).
    const accepted = await confirmWithDiff(
        doc.uri,
        undefined,
        cleaned,
        `${vscode.workspace.asRelativePath(doc.uri)} (cleanup)`
    );
    if (!accepted) {
        vscode.window.showInformationMessage('AL Genius: Cleanup cancelled.');
        return;
    }

    // Apply the rewrite through the active editor so Keep/Undo + CodeLens light up.
    await applyFullRewrite(editor, cleaned, editSession, selected);
}

/**
 * Replace the entire document text in a single WorkspaceEdit, then
 * register the change with EditSession so it shows up in the inline
 * Keep / Undo CodeLens and the pending-edits picker.
 */
async function applyFullRewrite(
    editor: vscode.TextEditor,
    newText: string,
    editSession: EditSession,
    selected: CleanupCategory[]
): Promise<void> {
    const doc = editor.document;
    const fullRange = new vscode.Range(
        new vscode.Position(0, 0),
        doc.lineAt(doc.lineCount - 1).range.end
    );
    const originalText = doc.getText(fullRange);
    const startPos = fullRange.start;

    const success = await editor.edit(b => b.replace(fullRange, newText));
    if (!success) {
        vscode.window.showWarningMessage('AL Genius: Could not write cleaned-up content.');
        return;
    }
    await doc.save();

    const insertedRange = computeInsertedRange(startPos, newText);
    editSession.addEdit({
        uri: doc.uri,
        originalText,
        insertedText: newText,
        insertedRange,
        timestamp: Date.now()
    });

    const label = vscode.workspace.asRelativePath(doc.uri);
    const summary = `Applied ${selected.length} cleanup categor${selected.length === 1 ? 'y' : 'ies'} to ${label}.`;
    vscode.window.showInformationMessage(summary, 'Keep', 'Undo', 'Review All').then(async action => {
        if (action === 'Keep') { editSession.keepForFile(doc.uri); }
        else if (action === 'Undo') { await editSession.undoForFile(doc.uri); }
        else if (action === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
    });
}

interface CategoryItem extends vscode.QuickPickItem { category: CleanupCategory; }

async function pickCategories(): Promise<CleanupCategory[] | undefined> {
    const items: CategoryItem[] = CLEANUP_CATEGORIES.map(c => ({
        label: c.title,
        description: c.id,
        detail: c.description,
        category: c,
        picked: c.enabledByDefault
    }));
    const picked = await vscode.window.showQuickPick(items, {
        title: 'AL Genius: Pick cleanup categories to apply',
        placeHolder: 'All enabled by default. Uncheck what you do not want.',
        canPickMany: true,
        ignoreFocusOut: true,
        matchOnDescription: true,
        matchOnDetail: true
    });
    if (!picked) { return undefined; }
    return picked.map(p => p.category);
}
