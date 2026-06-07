import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_TEST_GENERATOR_PROMPT, buildTestPrompt } from '../prompts/alPrompts';

export async function generateALTest(ollamaClient: OllamaClient) {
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
        vscode.window.showWarningMessage('AL Genius: No code to generate tests for.');
        return;
    }

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Generating tests...',
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 20, message: 'Analyzing code structure...' });

                const prompt = buildTestPrompt(code);
                const response = await ollamaClient.generate(prompt, AL_TEST_GENERATOR_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 60, message: 'Creating test file...' });

                // Extract AL code from response
                const testCode = extractTestCode(response);

                const doc = await vscode.workspace.openTextDocument({
                    content: testCode,
                    language: 'al'
                });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);

                progress.report({ increment: 20, message: 'Done!' });
                vscode.window.showInformationMessage('AL Genius: Test codeunit generated!');
            } catch (error: any) {
                vscode.window.showErrorMessage(`AL Genius Tests: ${error.message}`);
            }
        }
    );
}

function extractTestCode(response: string): string {
    const codeBlockMatch = response.match(/```(?:al)?\s*\n([\s\S]*?)```/);
    if (codeBlockMatch) {
        return codeBlockMatch[1].trim();
    }
    return response.trim();
}
