import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_TRANSLATE_PROMPT, buildTranslatePrompt } from '../prompts/alPrompts';

export async function translateToAL(ollamaClient: OllamaClient) {
    const requirement = await vscode.window.showInputBox({
        placeHolder: 'Describe your business requirement...',
        prompt: 'What do you want to build? Describe in plain language. (e.g., "Track customer loyalty points with automatic tier upgrades")',
        title: 'AL Genius: Requirement to AL Code',
    });

    if (!requirement) {return;}

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Converting requirement to AL code...',
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 20, message: 'Understanding requirement...' });

                const prompt = buildTranslatePrompt(requirement);
                const response = await ollamaClient.generate(prompt, AL_TRANSLATE_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 60, message: 'Generating code...' });

                const doc = await vscode.workspace.openTextDocument({
                    content: response,
                    language: 'al'
                });
                await vscode.window.showTextDocument(doc);

                progress.report({ increment: 20, message: 'Done!' });
                vscode.window.showInformationMessage('AL Genius: Code generated from requirement!');
            } catch (error: any) {
                vscode.window.showErrorMessage(`AL Genius Translate: ${error.message}`);
            }
        }
    );
}
