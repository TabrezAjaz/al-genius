/**
 * Inline Keep / Undo CodeLens for AL Genius edits.
 *
 * For every pending edit tracked by EditSession we emit a CodeLens on
 * the first line of the inserted range, with clickable links:
 *
 *   $(check) Keep   $(discard) Undo   $(eye) Review All   AL Genius
 *
 * Lenses re-render whenever the edit set changes (via EditSession.onDidChange)
 * or when the document is edited.
 */

import * as vscode from 'vscode';
import { EditSession } from './editTracker';

export class AlGeniusCodeLensProvider implements vscode.CodeLensProvider {
    private readonly emitter = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses = this.emitter.event;

    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly editSession: EditSession) {
        // Refresh when the edit set changes (Apply, Keep, Undo, etc.).
        this.disposables.push(editSession.onDidChange(() => this.emitter.fire()));

        // Refresh when the user edits the document so the ranges, even if
        // they have drifted, still re-render at their best-effort positions.
        this.disposables.push(
            vscode.workspace.onDidChangeTextDocument(() => this.emitter.fire())
        );

        // Respect the user setting toggle.
        this.disposables.push(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('alGenius.showInlineCodeLens')) {
                    this.emitter.fire();
                }
            })
        );
    }

    provideCodeLenses(document: vscode.TextDocument): vscode.ProviderResult<vscode.CodeLens[]> {
        const enabled = vscode.workspace
            .getConfiguration('alGenius')
            .get<boolean>('showInlineCodeLens', true);
        if (!enabled) { return []; }

        const edits = this.editSession.getEditsForUri(document.uri);
        if (edits.length === 0) { return []; }

        const lenses: vscode.CodeLens[] = [];
        for (const edit of edits) {
            // Anchor the lens at the first line of the inserted range so it
            // floats just above the new code, matching Copilot's UX.
            const anchorLine = Math.min(edit.insertedRange.start.line, document.lineCount - 1);
            const lineRange = document.lineAt(anchorLine).range;

            lenses.push(new vscode.CodeLens(lineRange, {
                title: '$(check) Keep',
                tooltip: 'Accept this AL Genius change and stop tracking it.',
                command: 'alGenius.keepThisEdit',
                arguments: [edit.id]
            }));
            lenses.push(new vscode.CodeLens(lineRange, {
                title: '$(discard) Undo',
                tooltip: 'Revert this AL Genius change.',
                command: 'alGenius.undoThisEdit',
                arguments: [edit.id]
            }));
            lenses.push(new vscode.CodeLens(lineRange, {
                title: '$(list-unordered) Review all',
                tooltip: 'Open the pending edits picker.',
                command: 'alGenius.viewPendingEdits'
            }));
        }
        return lenses;
    }

    dispose(): void {
        for (const d of this.disposables) { d.dispose(); }
        this.emitter.dispose();
    }
}
