import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_DOC_GENERATOR_PROMPT, buildDocPrompt } from '../prompts/alPrompts';

export async function generateDocComments(ollamaClient: OllamaClient) {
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
        vscode.window.showWarningMessage('AL Genius: No code to document.');
        return;
    }

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Generating documentation...',
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 30, message: 'Analyzing code...' });

                const prompt = buildDocPrompt(code);
                const response = await ollamaClient.generate(prompt, AL_DOC_GENERATOR_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 50, message: 'Done!' });

                // Extract AL code from response
                const documentedCode = extractCode(response);

                if (editor.selection.isEmpty) {
                    // Replace entire file content
                    const fullRange = new vscode.Range(
                        editor.document.positionAt(0),
                        editor.document.positionAt(editor.document.getText().length)
                    );
                    await editor.edit(editBuilder => {
                        editBuilder.replace(fullRange, documentedCode);
                    });
                } else {
                    // Replace selection
                    await editor.edit(editBuilder => {
                        editBuilder.replace(editor.selection, documentedCode);
                    });
                }

                vscode.window.showInformationMessage('AL Genius: Documentation added!');
            } catch (error: any) {
                vscode.window.showErrorMessage(`AL Genius Docs: ${error.message}`);
            }
        }
    );
}

function extractCode(response: string): string {
    const codeBlockMatch = response.match(/```(?:al)?\s*\n([\s\S]*?)```/);
    if (codeBlockMatch) {
        return codeBlockMatch[1].trim();
    }
    return response.trim();
}
