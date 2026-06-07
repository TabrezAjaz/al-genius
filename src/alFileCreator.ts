/**
 * Agentic file creation for AL Genius.
 *
 * Given a code snippet from the chat, this module:
 *   1. parses the AL object header (see alFileParser),
 *   2. picks a sensible target folder using existing project layout,
 *   3. creates the .al file on disk,
 *   4. opens it in the editor,
 *   5. registers a Keep/Undo entry with EditSession so the user can roll back.
 *
 * Design notes:
 *   - We do NOT silently overwrite files. If a target exists, we ask first.
 *   - The "Undo" affordance for a freshly created file deletes the file
 *     instead of trying to replace its content (since originalText is empty).
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { parseAlObject, folderForType, AlObjectInfo, classifyFragment } from './alFileParser';
import { EditSession } from './editTracker';
import { insertFragmentIntoActiveAlFile } from './alInserter';
import { confirmWithDiff, isPreviewEnabled } from './diffPreview';

export interface ApplyResult {
    uri: vscode.Uri;
    created: boolean;
    overwritten: boolean;
}

/**
 * Public entry point invoked by the chat panel when the user clicks "Apply".
 * Returns the created file's URI, or undefined if the user cancelled or the
 * snippet was not an AL object.
 */
export async function applyCodeAsAlFile(
    code: string,
    editSession: EditSession
): Promise<ApplyResult | undefined> {
    // Step 1: classify the snippet. Fragments (triggers, procedures, fields,
    // page actions, var blocks) belong INSIDE an existing host object; we
    // hand them off to the smart inserter instead of creating a new file.
    const fragment = classifyFragment(code);
    if (fragment.kind !== 'object' && fragment.kind !== 'unknown') {
        const outcome = await insertFragmentIntoActiveAlFile(code, fragment, editSession);
        if (outcome) {
            return { uri: outcome.uri, created: false, overwritten: false };
        }
        return undefined;
    }

    const info = parseAlObject(code);
    if (!info) {
        // Unknown shape - offer to insert at cursor in the active editor, OR
        // fall back to picking a save location for arbitrary content.
        const editor = vscode.window.activeTextEditor;
        const choices = ['Insert at cursor', 'Choose location...', 'Cancel'];
        if (!editor) { choices.splice(0, 1); }
        const choice = await vscode.window.showWarningMessage(
            'AL Genius: This code block does not declare a top-level AL object.',
            { modal: false },
            ...choices
        );
        if (choice === 'Insert at cursor') {
            vscode.commands.executeCommand('alGenius.insertAtCursor', code);
            return undefined;
        }
        if (choice !== 'Choose location...') { return undefined; }
        return await saveViaDialog(code, undefined, editSession);
    }

    const workspaceFolder = pickWorkspaceFolder();
    if (!workspaceFolder) {
        vscode.window.showWarningMessage('AL Genius: Open a folder before applying files.');
        return undefined;
    }

    // Compute candidate target paths in priority order.
    const candidates = await computeTargetCandidates(workspaceFolder, info);
    const defaultUri = candidates[0];

    const action = await promptForTarget(info, candidates, defaultUri);
    if (!action) { return undefined; }

    if (action.kind === 'dialog') {
        return await saveViaDialog(code, defaultUri, editSession);
    }

    const targetUri = action.uri;
    return await writeFile(code, targetUri, editSession);
}

/**
 * Decide which workspace folder to drop the file into. Prefer the folder
 * containing the active editor; otherwise the first folder in the workspace.
 */
function pickWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.uri.scheme === 'file') {
        const wf = vscode.workspace.getWorkspaceFolder(editor.document.uri);
        if (wf) { return wf; }
    }
    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length > 0 ? folders[0] : undefined;
}

/**
 * Build a ranked list of likely target locations:
 *   1. Beside any existing file of the same AL object type.
 *   2. Inside <workspace>/src/<TypeFolder>/ if a src/ tree exists.
 *   3. Inside <workspace>/<TypeFolder>/.
 *   4. Inside the workspace root.
 * Duplicates are removed while keeping the first occurrence.
 */
async function computeTargetCandidates(
    workspaceFolder: vscode.WorkspaceFolder,
    info: AlObjectInfo
): Promise<vscode.Uri[]> {
    const results: vscode.Uri[] = [];
    const seen = new Set<string>();
    const push = (uri: vscode.Uri) => {
        const key = uri.fsPath.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            results.push(uri);
        }
    };

    const wsRoot = workspaceFolder.uri.fsPath;
    const typeFolder = folderForType(info.type);

    // 1. Look at existing files of the same suffix to mirror the project's layout.
    try {
        const pattern = new vscode.RelativePattern(workspaceFolder, `**/*.${suffixForType(info.type)}.al`);
        const existing = await vscode.workspace.findFiles(pattern, '**/{.alpackages,node_modules,out,bin}/**', 5);
        if (existing.length > 0) {
            const dir = path.dirname(existing[0].fsPath);
            push(vscode.Uri.file(path.join(dir, info.suggestedFileName)));
        }
    } catch {
        // best-effort; ignore failures
    }

    // 2. <workspace>/src/<TypeFolder>/
    push(vscode.Uri.file(path.join(wsRoot, 'src', typeFolder, info.suggestedFileName)));

    // 3. <workspace>/<TypeFolder>/
    push(vscode.Uri.file(path.join(wsRoot, typeFolder, info.suggestedFileName)));

    // 4. Workspace root.
    push(vscode.Uri.file(path.join(wsRoot, info.suggestedFileName)));

    return results;
}

function suffixForType(type: AlObjectInfo['type']): string {
    // Mirrors the suffix used in AlObjectInfo.suggestedFileName so glob
    // findFiles can locate siblings.
    const map: Record<string, string> = {
        table: 'Table',
        tableextension: 'TableExt',
        page: 'Page',
        pageextension: 'PageExt',
        codeunit: 'Codeunit',
        report: 'Report',
        reportextension: 'ReportExt',
        query: 'Query',
        xmlport: 'XmlPort',
        enum: 'Enum',
        enumextension: 'EnumExt',
        interface: 'Interface',
        permissionset: 'PermissionSet',
        permissionsetextension: 'PermissionSetExt',
        profile: 'Profile',
        controladdin: 'ControlAddIn',
        entitlement: 'Entitlement'
    };
    return map[type] ?? 'Object';
}

interface TargetChoice {
    kind: 'path' | 'dialog';
    uri: vscode.Uri;
}

/**
 * Show a QuickPick with the candidate paths plus an "Other location..." entry.
 * Default selection is the first candidate.
 */
async function promptForTarget(
    info: AlObjectInfo,
    candidates: vscode.Uri[],
    _defaultUri: vscode.Uri
): Promise<TargetChoice | undefined> {
    interface Item extends vscode.QuickPickItem {
        choice: TargetChoice;
    }
    const items: Item[] = candidates.map((uri, idx) => ({
        label: idx === 0 ? '$(star-full) ' + vscode.workspace.asRelativePath(uri) : vscode.workspace.asRelativePath(uri),
        description: idx === 0 ? '(recommended)' : undefined,
        choice: { kind: 'path', uri }
    }));
    items.push({
        label: '$(folder-opened) Choose another location...',
        description: 'Pick a folder via the save dialog',
        choice: { kind: 'dialog', uri: candidates[0] }
    });

    const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `Save ${info.type} "${info.name}" as ${info.suggestedFileName}`,
        matchOnDescription: true
    });
    return picked?.choice;
}

/**
 * Fallback path: open the platform Save dialog so the user can place the
 * file anywhere they like (including outside the workspace).
 */
async function saveViaDialog(
    code: string,
    suggestedUri: vscode.Uri | undefined,
    editSession: EditSession
): Promise<ApplyResult | undefined> {
    const saveUri = await vscode.window.showSaveDialog({
        defaultUri: suggestedUri,
        filters: { 'AL files': ['al'] },
        saveLabel: 'Create AL file'
    });
    if (!saveUri) { return undefined; }
    return await writeFile(code, saveUri, editSession);
}

/**
 * Create or overwrite the target file and register it for Keep/Undo.
 * Prompts before overwriting; never blindly clobbers user content.
 */
async function writeFile(
    code: string,
    targetUri: vscode.Uri,
    editSession: EditSession
): Promise<ApplyResult | undefined> {
    const exists = await fileExists(targetUri);
    let overwriting = false;
    if (exists) {
        const pick = await vscode.window.showWarningMessage(
            `${vscode.workspace.asRelativePath(targetUri)} already exists.`,
            { modal: true },
            'Overwrite',
            'Open instead',
            'Cancel'
        );
        if (pick === 'Cancel' || !pick) { return undefined; }
        if (pick === 'Open instead') {
            const doc = await vscode.workspace.openTextDocument(targetUri);
            await vscode.window.showTextDocument(doc, { preview: false });
            return { uri: targetUri, created: false, overwritten: false };
        }
        overwriting = true;
    } else {
        // Ensure the destination directory exists.
        const dir = vscode.Uri.file(path.dirname(targetUri.fsPath));
        try { await vscode.workspace.fs.createDirectory(dir); } catch { /* exists */ }
    }

    // Optional diff preview before we touch disk. For a brand-new file we
    // diff against an empty string so the user sees the whole snippet as
    // "added lines". For overwrite we diff against the current contents.
    if (isPreviewEnabled()) {
        const proposed = ensureTrailingNewline(code);
        let leftContent: string | undefined = '';
        if (overwriting) {
            try {
                const existingBytes = await vscode.workspace.fs.readFile(targetUri);
                leftContent = Buffer.from(existingBytes).toString('utf8');
            } catch {
                leftContent = '';
            }
        }
        const ok = await confirmWithDiff(targetUri, leftContent, proposed, vscode.workspace.asRelativePath(targetUri));
        if (!ok) { return undefined; }
    }

    const data = Buffer.from(ensureTrailingNewline(code), 'utf8');
    await vscode.workspace.fs.writeFile(targetUri, data);

    const doc = await vscode.workspace.openTextDocument(targetUri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });

    // Register the whole file as a tracked edit so the existing Keep/Undo
    // flow lights up. We mark it as a creation so undoForFile knows to
    // delete the file rather than try to restore "empty content".
    const fullRange = new vscode.Range(
        new vscode.Position(0, 0),
        editor.document.lineAt(editor.document.lineCount - 1).range.end
    );
    editSession.addEdit({
        uri: targetUri,
        originalText: '',
        insertedText: data.toString('utf8'),
        insertedRange: fullRange,
        timestamp: Date.now(),
        wasFileCreation: !overwriting
    });

    const label = vscode.workspace.asRelativePath(targetUri);
    vscode.window.showInformationMessage(
        overwriting
            ? `AL Genius: Overwrote ${label}.`
            : `AL Genius: Created ${label}.`,
        'Keep', 'Undo', 'Review All'
    ).then(async action => {
        if (action === 'Keep') { editSession.keepForFile(targetUri); }
        else if (action === 'Undo') { await editSession.undoForFile(targetUri); }
        else if (action === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
    });

    return { uri: targetUri, created: !overwriting, overwritten: overwriting };
}

function ensureTrailingNewline(s: string): string {
    return s.endsWith('\n') ? s : s + '\n';
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri);
        return true;
    } catch {
        return false;
    }
}
