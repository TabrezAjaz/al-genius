/**
 * Tracks code insertions performed by AL Genius so the user can review,
 * Keep, or Undo them (like GitHub Copilot's inline-edit "Keep / Undo" bar).
 *
 * Responsibilities:
 *  - Record every insertion: target URI, original text, inserted text, range.
 *  - Highlight inserted ranges with a subtle decoration in the editor.
 *  - Show a status-bar item summarising "N file(s) changed".
 *  - Expose Keep / Undo operations at both the per-file and global level.
 *
 * Notes:
 *  - We track ranges as they were RIGHT AFTER the edit. If the user edits
 *    the document in between insertion and undo, the range may drift. That
 *    is acceptable for the common case; for harder cases users can fall
 *    back to VS Code's native Ctrl+Z.
 *  - The session is process-wide (single instance for the whole extension).
 */

import * as vscode from 'vscode';

export interface TrackedEdit {
    /** Stable identifier so individual edits can be addressed (e.g. by CodeLens). */
    id: string;
    /** Document the insertion happened in. */
    uri: vscode.Uri;
    /** Text that was in the replaced range before the insertion (empty for pure inserts). */
    originalText: string;
    /** Text that AL Genius inserted. */
    insertedText: string;
    /** Range now occupied by the inserted text. */
    insertedRange: vscode.Range;
    /** Wall-clock timestamp for ordering undo operations. */
    timestamp: number;
    /** True when this edit represents AL Genius creating a brand-new file.
     *  In that case `Undo` deletes the file instead of replacing its content. */
    wasFileCreation?: boolean;
}

/** Shape accepted by addEdit - the `id` is auto-assigned if omitted. */
export type NewEdit = Omit<TrackedEdit, 'id'> & { id?: string };

export class EditSession {
    private readonly edits: TrackedEdit[] = [];
    private readonly statusBarItem: vscode.StatusBarItem;
    private readonly decorationType: vscode.TextEditorDecorationType;
    private readonly decorationsByUri = new Map<string, vscode.Range[]>();
    private readonly editorChangeSub: vscode.Disposable;
    private readonly changeEmitter = new vscode.EventEmitter<void>();
    private editIdCounter = 0;

    /** Fires whenever the set of pending edits changes. Used by the CodeLens
     *  provider to refresh inline Keep / Undo buttons in real time. */
    public readonly onDidChange = this.changeEmitter.event;

    constructor() {
        this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
        this.statusBarItem.command = 'alGenius.viewPendingEdits';
        this.statusBarItem.hide();

        this.decorationType = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground'),
            isWholeLine: true,
            overviewRulerColor: new vscode.ThemeColor('diffEditorOverview.insertedForeground'),
            overviewRulerLane: vscode.OverviewRulerLane.Right
        });

        // When the user switches editors, re-apply the highlight so freshly
        // visible documents show their pending insertions.
        this.editorChangeSub = vscode.window.onDidChangeVisibleTextEditors(() => this.applyDecorations());
    }

    /** Add a tracked edit and refresh UI affordances. */
    addEdit(edit: NewEdit): TrackedEdit {
        const stored: TrackedEdit = {
            ...edit,
            id: edit.id ?? this.nextId()
        };
        this.edits.push(stored);
        this.refreshDecorationsFor(stored.uri);
        this.updateStatusBar();
        this.changeEmitter.fire();
        return stored;
    }

    private nextId(): string {
        this.editIdCounter++;
        return `edit-${Date.now()}-${this.editIdCounter}`;
    }

    /** All currently pending edits (defensive copy). */
    getEdits(): TrackedEdit[] {
        return this.edits.slice();
    }

    /** All pending edits in a specific document. */
    getEditsForUri(uri: vscode.Uri): TrackedEdit[] {
        const key = uri.toString();
        return this.edits.filter(e => e.uri.toString() === key);
    }

    /** Look up an edit by its id. */
    getEditById(id: string): TrackedEdit | undefined {
        return this.edits.find(e => e.id === id);
    }

    /** Accept (stop tracking) a single edit by id. */
    keepEdit(id: string): boolean {
        const idx = this.edits.findIndex(e => e.id === id);
        if (idx === -1) { return false; }
        const [removed] = this.edits.splice(idx, 1);
        this.refreshDecorationsFor(removed.uri);
        this.updateStatusBar();
        this.changeEmitter.fire();
        return true;
    }

    /** Revert and stop tracking a single edit by id. */
    async undoEdit(id: string): Promise<boolean> {
        const edit = this.getEditById(id);
        if (!edit) { return false; }
        await this.applyUndo(edit);
        return this.keepEdit(id);
    }

    /** Number of distinct files with pending edits. */
    fileCount(): number {
        const uris = new Set(this.edits.map(e => e.uri.toString()));
        return uris.size;
    }

    /** Total number of pending insertions across all files. */
    editCount(): number {
        return this.edits.length;
    }

    /** Aggregated view per file, for the QuickPick UI. */
    getFiles(): { uri: vscode.Uri; count: number }[] {
        const map = new Map<string, { uri: vscode.Uri; count: number }>();
        for (const edit of this.edits) {
            const key = edit.uri.toString();
            const existing = map.get(key);
            if (existing) {
                existing.count++;
            } else {
                map.set(key, { uri: edit.uri, count: 1 });
            }
        }
        return Array.from(map.values());
    }

    /** Accept all pending edits across all files: stops tracking, clears highlights. */
    keepAll(): void {
        this.edits.length = 0;
        this.decorationsByUri.clear();
        this.applyDecorations();
        this.updateStatusBar();
        this.changeEmitter.fire();
    }

    /** Revert every pending edit, newest first, then clear tracking. */
    async undoAll(): Promise<void> {
        const ordered = [...this.edits].sort((a, b) => b.timestamp - a.timestamp);
        for (const edit of ordered) {
            await this.applyUndo(edit);
        }
        this.keepAll();
    }

    /** Accept (stop tracking) every pending edit for a single file. */
    keepForFile(uri: vscode.Uri): void {
        const key = uri.toString();
        for (let i = this.edits.length - 1; i >= 0; i--) {
            if (this.edits[i].uri.toString() === key) {
                this.edits.splice(i, 1);
            }
        }
        this.decorationsByUri.delete(key);
        this.applyDecorations();
        this.updateStatusBar();
        this.changeEmitter.fire();
    }

    /** Revert every pending edit in a single file, newest first. */
    async undoForFile(uri: vscode.Uri): Promise<void> {
        const key = uri.toString();
        const fileEdits = this.edits
            .filter(e => e.uri.toString() === key)
            .sort((a, b) => b.timestamp - a.timestamp);
        for (const edit of fileEdits) {
            await this.applyUndo(edit);
        }
        this.keepForFile(uri);
    }

    private async applyUndo(edit: TrackedEdit): Promise<void> {
        if (edit.wasFileCreation) {
            // Close any editor showing the file, then delete it from disk.
            try {
                for (const tab of vscode.window.tabGroups.all.flatMap(g => g.tabs)) {
                    const input = tab.input as any;
                    if (input && input.uri && input.uri.toString() === edit.uri.toString()) {
                        await vscode.window.tabGroups.close(tab);
                    }
                }
                await vscode.workspace.fs.delete(edit.uri, { useTrash: true });
            } catch (err: any) {
                vscode.window.showWarningMessage(`AL Genius: Could not delete ${edit.uri.fsPath}: ${err?.message ?? err}`);
            }
            return;
        }
        const we = new vscode.WorkspaceEdit();
        we.replace(edit.uri, edit.insertedRange, edit.originalText);
        await vscode.workspace.applyEdit(we);
    }

    private refreshDecorationsFor(uri: vscode.Uri): void {
        const ranges = this.edits
            .filter(e => e.uri.toString() === uri.toString())
            .map(e => e.insertedRange);
        this.decorationsByUri.set(uri.toString(), ranges);
        this.applyDecorations();
    }

    private applyDecorations(): void {
        for (const editor of vscode.window.visibleTextEditors) {
            const ranges = this.decorationsByUri.get(editor.document.uri.toString()) ?? [];
            editor.setDecorations(this.decorationType, ranges);
        }
    }

    private updateStatusBar(): void {
        const files = this.fileCount();
        if (files === 0) {
            this.statusBarItem.hide();
            this.statusBarItem.backgroundColor = undefined;
            return;
        }
        const edits = this.editCount();
        this.statusBarItem.text = `$(sync) AL Genius: ${files} file${files > 1 ? 's' : ''} changed`;
        this.statusBarItem.tooltip = `${edits} pending insert${edits > 1 ? 's' : ''}. Click to Keep / Undo.`;
        this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        this.statusBarItem.show();
    }

    dispose(): void {
        this.statusBarItem.dispose();
        this.decorationType.dispose();
        this.editorChangeSub.dispose();
        this.changeEmitter.dispose();
    }
}

/**
 * Computes the range that newly inserted text occupies, given the start
 * position and the inserted string. Lines are split on \n; CRLF is normalized.
 */
export function computeInsertedRange(start: vscode.Position, insertedText: string): vscode.Range {
    const normalized = insertedText.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const lastLineLen = lines[lines.length - 1].length;
    const endLine = start.line + lines.length - 1;
    const endChar = lines.length === 1 ? start.character + lastLineLen : lastLineLen;
    return new vscode.Range(start, new vscode.Position(endLine, endChar));
}

/**
 * Opens an interactive QuickPick listing every file with pending edits and
 * exposing per-file Keep / Undo buttons plus global Keep All / Undo All
 * actions in the title bar. Auto-closes when the session becomes empty.
 */
export async function showPendingEditsPicker(session: EditSession): Promise<void> {
    if (session.editCount() === 0) {
        vscode.window.showInformationMessage('AL Genius: No pending edits.');
        return;
    }

    const keepAllBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('check-all'),
        tooltip: 'Keep All'
    };
    const undoAllBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('discard'),
        tooltip: 'Undo All'
    };
    const keepBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('check'),
        tooltip: 'Keep changes in this file'
    };
    const undoBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('discard'),
        tooltip: 'Undo changes in this file'
    };

    interface FileItem extends vscode.QuickPickItem {
        uri: vscode.Uri;
    }

    const qp = vscode.window.createQuickPick<FileItem>();
    qp.title = 'AL Genius: Pending edits';
    qp.placeholder = 'Click a file to open it. Use the per-file buttons to Keep or Undo. Title bar = Keep All / Undo All.';
    qp.buttons = [keepAllBtn, undoAllBtn];
    qp.ignoreFocusOut = true;

    const refresh = () => {
        const files = session.getFiles();
        if (files.length === 0) {
            qp.hide();
            return;
        }
        qp.items = files.map(f => ({
            label: '$(file-code) ' + vscode.workspace.asRelativePath(f.uri),
            description: `${f.count} change${f.count > 1 ? 's' : ''}`,
            uri: f.uri,
            buttons: [keepBtn, undoBtn]
        }));
        qp.title = `AL Genius: ${session.editCount()} pending insert${session.editCount() > 1 ? 's' : ''} across ${files.length} file${files.length > 1 ? 's' : ''}`;
    };
    refresh();

    qp.onDidTriggerItemButton(async (e) => {
        const uri = e.item.uri;
        if (e.button === keepBtn) {
            session.keepForFile(uri);
        } else if (e.button === undoBtn) {
            await session.undoForFile(uri);
        }
        refresh();
    });

    qp.onDidTriggerButton(async (btn) => {
        if (btn === keepAllBtn) {
            session.keepAll();
            qp.hide();
        } else if (btn === undoAllBtn) {
            await session.undoAll();
            qp.hide();
        }
    });

    qp.onDidAccept(async () => {
        const selected = qp.selectedItems[0];
        if (selected) {
            await vscode.window.showTextDocument(selected.uri);
        }
    });

    qp.onDidHide(() => qp.dispose());
    qp.show();
}
