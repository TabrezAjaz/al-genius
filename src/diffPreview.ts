/**
 * Diff preview for AL Genius "Apply" flow.
 *
 * When the `alGenius.previewBeforeApply` setting is enabled, the Apply
 * flow first opens a VS Code diff editor showing the current file on
 * the left and the proposed merged content on the right. The user can
 * inspect the change, then accept or cancel via a notification.
 *
 * Implementation notes:
 *   - The right-hand side is served by a TextDocumentContentProvider
 *     registered under the `algenius-preview:` URI scheme. This avoids
 *     creating temp files on disk.
 *   - The left-hand side is the real file URI for existing documents.
 *     For brand-new files (file-create flow) we use an empty preview URI
 *     so the diff shows the snippet as "added lines".
 */

import * as vscode from 'vscode';

export const PREVIEW_SCHEME = 'algenius-preview';

export class PreviewContentProvider implements vscode.TextDocumentContentProvider {
    private readonly contents = new Map<string, string>();
    private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
    public readonly onDidChange = this.emitter.event;

    /** Register or replace the content served at `uri`. */
    setContent(uri: vscode.Uri, content: string): void {
        this.contents.set(uri.toString(), content);
        this.emitter.fire(uri);
    }

    /** Forget a preview URI; called after the diff is dismissed. */
    clearContent(uri: vscode.Uri): void {
        this.contents.delete(uri.toString());
    }

    provideTextDocumentContent(uri: vscode.Uri): string {
        return this.contents.get(uri.toString()) ?? '';
    }
}

/** Singleton instance bound by activate(). */
let providerInstance: PreviewContentProvider | undefined;
export function bindPreviewProvider(p: PreviewContentProvider): void {
    providerInstance = p;
}

/** True when the preview-before-apply setting is on. */
export function isPreviewEnabled(): boolean {
    return vscode.workspace
        .getConfiguration('alGenius')
        .get<boolean>('previewBeforeApply', false);
}

/**
 * Show a diff editor between `leftUri` (current state) and a synthesised
 * preview of `proposedText`. Returns true when the user accepts the
 * change, false when they cancel or close the diff.
 */
export async function confirmWithDiff(
    leftUri: vscode.Uri,
    leftFallbackContent: string | undefined,
    proposedText: string,
    title: string
): Promise<boolean> {
    if (!providerInstance) {
        // Shouldn't happen - we always register the provider on activate.
        return true;
    }

    // Unique preview URI per call so concurrent previews don't collide.
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const previewUri = vscode.Uri.parse(`${PREVIEW_SCHEME}:/preview/${id}.al?proposed`);
    providerInstance.setContent(previewUri, proposedText);

    // If the real file does not exist yet (file-create flow), synthesise
    // an empty left side as well.
    let leftDiffUri = leftUri;
    if (leftFallbackContent !== undefined) {
        leftDiffUri = vscode.Uri.parse(`${PREVIEW_SCHEME}:/current/${id}.al?current`);
        providerInstance.setContent(leftDiffUri, leftFallbackContent);
    }

    try {
        await vscode.commands.executeCommand(
            'vscode.diff',
            leftDiffUri,
            previewUri,
            `AL Genius Preview: ${title}`,
            { preview: true }
        );

        const choice = await vscode.window.showInformationMessage(
            `Apply this change to ${title}?`,
            { modal: true },
            'Apply',
            'Cancel'
        );
        return choice === 'Apply';
    } finally {
        providerInstance.clearContent(previewUri);
        if (leftFallbackContent !== undefined) {
            providerInstance.clearContent(leftDiffUri);
        }
        // Best-effort: close the diff tab so the user lands back on their editor.
        try {
            for (const tab of vscode.window.tabGroups.all.flatMap(g => g.tabs)) {
                const input = tab.input as any;
                if (input && input.modified && input.modified.toString() === previewUri.toString()) {
                    await vscode.window.tabGroups.close(tab);
                }
            }
        } catch { /* ignore */ }
    }
}
