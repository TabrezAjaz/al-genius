/**
 * AL Genius Code Action provider.
 *
 * Registers a QuickFix-kind action for every AL diagnostic in the active
 * editor so the user can trigger an AI fix from VS Code's lightbulb
 * (Ctrl+. on the line) without opening the command palette.
 *
 * One action per diagnostic ("AI Fix: <message>"), plus a single
 * "AI Fix all errors in this file" entry when the line has multiple
 * errors or the file has more than one.
 *
 * The provider only emits the CodeAction shells; the actual fix is
 * performed by the registered command `alGenius.fixSingleDiagnostic`
 * which calls back into the auto-fix module so logic stays in one place.
 */

import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { EditSession } from '../editTracker';
import { AlDiagnostic, scanAlDiagnostics } from './diagnosticsScanner';
import { fixOne } from './autoFixOrchestrator';

export class AutoFixCodeActionProvider implements vscode.CodeActionProvider {
    public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

    constructor(private client: OllamaClient, private editSession: EditSession) {}

    provideCodeActions(
        document: vscode.TextDocument,
        _range: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext
    ): vscode.ProviderResult<vscode.CodeAction[]> {
        if (document.languageId !== 'al' && !document.fileName.toLowerCase().endsWith('.al')) {
            return undefined;
        }
        const errorDiags = context.diagnostics.filter(d => d.severity === vscode.DiagnosticSeverity.Error);
        if (errorDiags.length === 0) { return undefined; }

        const actions: vscode.CodeAction[] = [];

        for (const d of errorDiags) {
            const action = new vscode.CodeAction(
                `$(sparkle) AL Genius: AI Fix${codeBadge(d)} - ${shortMessage(d.message)}`,
                vscode.CodeActionKind.QuickFix
            );
            action.diagnostics = [d];
            action.isPreferred = true;
            action.command = {
                title: 'AI Fix',
                command: 'alGenius.fixSingleDiagnostic',
                arguments: [serializeDiagnostic(document.uri, d)]
            };
            actions.push(action);
        }

        // Bulk action whenever the file has more than one error overall.
        const allInFile = vscode.languages.getDiagnostics(document.uri)
            .filter(d => d.severity === vscode.DiagnosticSeverity.Error);
        if (allInFile.length > 1) {
            const bulk = new vscode.CodeAction(
                `$(sparkle) AL Genius: AI Fix all ${allInFile.length} errors in this file`,
                vscode.CodeActionKind.QuickFix
            );
            bulk.command = {
                title: 'AI Fix all in file',
                command: 'alGenius.fixAllInActiveFile'
            };
            actions.push(bulk);
        }

        return actions;
    }
}

/** Serializable shape so the command can rebuild an AlDiagnostic. */
export interface SerializedDiagnostic {
    uri: string;
    line: number;
    range: { startLine: number; startChar: number; endLine: number; endChar: number };
    severity: number;
    code: string;
    message: string;
    source?: string;
}

function serializeDiagnostic(uri: vscode.Uri, d: vscode.Diagnostic): SerializedDiagnostic {
    return {
        uri: uri.toString(),
        line: d.range.start.line,
        range: {
            startLine: d.range.start.line,
            startChar: d.range.start.character,
            endLine: d.range.end.line,
            endChar: d.range.end.character
        },
        severity: d.severity,
        code: codeString(d.code),
        message: d.message,
        source: d.source
    };
}

function codeString(code: vscode.Diagnostic['code']): string {
    if (typeof code === 'string') { return code; }
    if (typeof code === 'number') { return String(code); }
    if (code && typeof code === 'object' && 'value' in code) { return String((code as any).value); }
    return '';
}

function codeBadge(d: vscode.Diagnostic): string {
    const c = codeString(d.code);
    return c ? ` [${c}]` : '';
}

function shortMessage(msg: string): string {
    const m = msg.replace(/\s+/g, ' ').trim();
    return m.length > 70 ? m.slice(0, 67) + '...' : m;
}

/**
 * Register the helper commands invoked by the code actions above.
 * Returns the disposables so the caller can push them into
 * context.subscriptions.
 */
export function registerAutoFixCommands(
    client: OllamaClient,
    editSession: EditSession
): vscode.Disposable[] {
    const fixOneCmd = vscode.commands.registerCommand(
        'alGenius.fixSingleDiagnostic',
        async (sd: SerializedDiagnostic) => {
            if (!sd) { return; }
            const diag = deserializeDiagnostic(sd);
            const ok = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `AL Genius: Fixing ${diag.code || 'error'}...`,
                cancellable: false
            }, () => fixOne(client, editSession, diag));
            if (!ok) {
                vscode.window.showInformationMessage(
                    `AL Genius: Could not auto-fix this ${diag.code || 'error'} - try refining the surrounding code or use Chat.`
                );
            } else {
                // Save so the AL language server re-analyses immediately.
                const doc = await vscode.workspace.openTextDocument(diag.uri);
                if (doc.isDirty) { await doc.save(); }
            }
        }
    );

    const fixActiveFile = vscode.commands.registerCommand(
        'alGenius.fixAllInActiveFile',
        async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) { return; }
            const uri = editor.document.uri;
            const diags = scanAlDiagnostics(false).filter(d => d.uri.toString() === uri.toString());
            if (diags.length === 0) {
                vscode.window.showInformationMessage('AL Genius: No AL errors on this file.');
                return;
            }
            let applied = 0;
            let skipped = 0;
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `AL Genius: Fixing ${diags.length} errors in ${vscode.workspace.asRelativePath(uri)}...`,
                cancellable: true
            }, async (progress, token) => {
                for (let i = 0; i < diags.length; i++) {
                    if (token.isCancellationRequested) { break; }
                    progress.report({
                        message: `(${i + 1}/${diags.length}) ${diags[i].code || ''}`,
                        increment: 100 / diags.length
                    });
                    const ok = await fixOne(client, editSession, diags[i]);
                    if (ok) { applied++; } else { skipped++; }
                }
            });
            if (editor.document.isDirty) { await editor.document.save(); }
            vscode.window.showInformationMessage(`AL Genius: ${applied} fixed, ${skipped} skipped.`);
        }
    );

    return [fixOneCmd, fixActiveFile];
}

function deserializeDiagnostic(sd: SerializedDiagnostic): AlDiagnostic {
    return {
        uri: vscode.Uri.parse(sd.uri),
        line: sd.line,
        range: new vscode.Range(
            new vscode.Position(sd.range.startLine, sd.range.startChar),
            new vscode.Position(sd.range.endLine, sd.range.endChar)
        ),
        severity: sd.severity as vscode.DiagnosticSeverity,
        code: sd.code,
        message: sd.message,
        source: sd.source
    };
}
