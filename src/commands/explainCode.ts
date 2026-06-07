import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_EXPLAIN_PROMPT, buildExplainPrompt } from '../prompts/alPrompts';

export async function explainALCode(ollamaClient: OllamaClient) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('AL Genius: Open an AL file first.');
        return;
    }

    const selection = editor.selection;
    if (selection.isEmpty) {
        vscode.window.showWarningMessage('AL Genius: Select the code you want explained.');
        return;
    }

    const code = editor.document.getText(selection);

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Explaining code...',
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 30, message: 'Analyzing...' });

                const prompt = buildExplainPrompt(code);
                const response = await ollamaClient.generate(prompt, AL_EXPLAIN_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 50, message: 'Done!' });

                const doc = await vscode.workspace.openTextDocument({
                    content: `# Code Explanation\n\n${response}`,
                    language: 'markdown'
                });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
            } catch (error: any) {
                vscode.window.showErrorMessage(`AL Genius Explain: ${error.message}`);
            }
        }
    );
}
