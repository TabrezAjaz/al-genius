import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_CODE_REVIEW_PROMPT, buildReviewPrompt } from '../prompts/alPrompts';

export async function reviewALCode(ollamaClient: OllamaClient) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('AL Genius: Open an AL file first.');
        return;
    }

    if (editor.document.languageId !== 'al') {
        vscode.window.showWarningMessage('AL Genius: This command works only with AL files.');
        return;
    }

    const code = editor.selection.isEmpty
        ? editor.document.getText()
        : editor.document.getText(editor.selection);

    if (!code.trim()) {
        vscode.window.showWarningMessage('AL Genius: No code to review.');
        return;
    }

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Reviewing code...',
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 20, message: 'Analyzing code...' });

                const prompt = buildReviewPrompt(code);
                const response = await ollamaClient.generate(prompt, AL_CODE_REVIEW_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 60, message: 'Formatting review...' });

                // Show review in a new document
                const doc = await vscode.workspace.openTextDocument({
                    content: response,
                    language: 'markdown'
                });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);

                progress.report({ increment: 20, message: 'Done!' });
            } catch (error: any) {
                vscode.window.showErrorMessage(`AL Genius Review: ${error.message}`);
            }
        }
    );
}
