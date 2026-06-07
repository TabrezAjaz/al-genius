import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_ERROR_FIX_PROMPT, buildFixPrompt } from '../prompts/alPrompts';

export async function fixALError(ollamaClient: OllamaClient) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('AL Genius: Open an AL file first.');
        return;
    }

    // Get selected code
    let code: string;
    if (!editor.selection.isEmpty) {
        code = editor.document.getText(editor.selection);
    } else {
        code = editor.document.getText();
    }

    // Get error message from user or diagnostics
    let errorMessage = '';

    // Try to get diagnostics for current file
    const diagnostics = vscode.languages.getDiagnostics(editor.document.uri);
    const errors = diagnostics.filter(d => d.severity === vscode.DiagnosticSeverity.Error);

    if (errors.length > 0) {
        // Let user pick which error to fix
        const errorItems = errors.map(e => ({
            label: e.message,
            description: `Line ${e.range.start.line + 1}`,
            detail: e.source || '',
            error: e
        }));

        const picked = await vscode.window.showQuickPick(errorItems, {
            placeHolder: 'Select error to fix (or press Escape to enter manually)',
            title: 'AL Genius: Select Error'
        });

        if (picked) {
            errorMessage = picked.label;
            // Use code around the error location
            const errorLine = picked.error.range.start.line;
            const startLine = Math.max(0, errorLine - 5);
            const endLine = Math.min(editor.document.lineCount - 1, errorLine + 10);
            const range = new vscode.Range(startLine, 0, endLine, editor.document.lineAt(endLine).text.length);
            code = editor.document.getText(range);
        }
    }

    if (!errorMessage) {
        const input = await vscode.window.showInputBox({
            placeHolder: 'Paste the error message here...',
            prompt: 'What error are you getting?',
            title: 'AL Genius: Fix Error'
        });
        if (!input) {return;}
        errorMessage = input;
    }

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Fixing error...',
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 30, message: 'Analyzing error...' });

                const prompt = buildFixPrompt(code, errorMessage);
                const response = await ollamaClient.generate(prompt, AL_ERROR_FIX_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 50, message: 'Done!' });

                // Show fix suggestion
                const doc = await vscode.workspace.openTextDocument({
                    content: `# Error Fix\n\n**Error:** ${errorMessage}\n\n${response}`,
                    language: 'markdown'
                });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
            } catch (error: any) {
                vscode.window.showErrorMessage(`AL Genius Fix: ${error.message}`);
            }
        }
    );
}
