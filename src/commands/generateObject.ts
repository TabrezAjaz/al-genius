import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { AL_OBJECT_GENERATOR_PROMPT, buildGeneratePrompt } from '../prompts/alPrompts';

const AL_OBJECT_TYPES = [
    { label: 'Table', description: 'Create a new AL Table object' },
    { label: 'Table Extension', description: 'Extend an existing BC table' },
    { label: 'Page (Card)', description: 'Create a Card page' },
    { label: 'Page (List)', description: 'Create a List page' },
    { label: 'Page Extension', description: 'Extend an existing BC page' },
    { label: 'Codeunit', description: 'Create a new Codeunit' },
    { label: 'Report', description: 'Create a new Report object' },
    { label: 'XMLport', description: 'Create a data import/export XMLport' },
    { label: 'Enum', description: 'Create a new Enum type' },
    { label: 'Enum Extension', description: 'Extend an existing Enum' },
    { label: 'Interface', description: 'Create a new Interface' },
    { label: 'Permission Set', description: 'Create a Permission Set' },
    { label: 'Query', description: 'Create a Query object' },
];

export async function generateALObject(ollamaClient: OllamaClient) {
    // Step 1: Pick object type
    const objectType = await vscode.window.showQuickPick(AL_OBJECT_TYPES, {
        placeHolder: 'Select AL object type to generate',
        title: 'AL Genius: Generate AL Object'
    });

    if (!objectType) {return;}

    // Step 2: Get description
    const description = await vscode.window.showInputBox({
        placeHolder: `Describe your ${objectType.label}...`,
        prompt: `What should this ${objectType.label} do? Be specific about fields, actions, and business logic.`,
        title: `AL Genius: Generate ${objectType.label}`,
    });

    if (!description) {return;}

    // Step 3: Generate with progress
    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: `AL Genius: Generating ${objectType.label}...`,
            cancellable: true
        },
        async (progress, token) => {
            try {
                progress.report({ increment: 30, message: 'Sending to LLM...' });

                const prompt = buildGeneratePrompt(objectType.label, description);
                const response = await ollamaClient.generate(prompt, AL_OBJECT_GENERATOR_PROMPT);

                if (token.isCancellationRequested) {return;}

                progress.report({ increment: 50, message: 'Processing response...' });

                // Extract code from response
                const code = extractALCode(response);

                // Open in new editor
                const doc = await vscode.workspace.openTextDocument({
                    content: code,
                    language: 'al'
                });
                await vscode.window.showTextDocument(doc);

                progress.report({ increment: 20, message: 'Done!' });
                vscode.window.showInformationMessage(
                    `AL Genius: ${objectType.label} generated successfully!`
                );
            } catch (error: any) {
                handleGenerationError(error);
            }
        }
    );
}

function extractALCode(response: string): string {
    // Try to extract code from markdown code blocks
    const codeBlockMatch = response.match(/```(?:al)?\s*\n([\s\S]*?)```/);
    if (codeBlockMatch) {
        return codeBlockMatch[1].trim();
    }

    // If no code block, check if response itself looks like AL code
    if (response.includes('procedure ') || response.includes('table ') ||
        response.includes('page ') || response.includes('codeunit ') ||
        response.includes('report ') || response.includes('xmlport ') ||
        response.includes('enum ') || response.includes('query ')) {
        return response.trim();
    }

    return response.trim();
}

function handleGenerationError(error: any) {
    if (error.message?.includes('ECONNREFUSED')) {
        vscode.window.showErrorMessage(
            'AL Genius: Cannot connect to Ollama. Please ensure Ollama is running.',
            'How to Setup'
        ).then(selection => {
            if (selection === 'How to Setup') {
                vscode.env.openExternal(vscode.Uri.parse('https://ollama.com'));
            }
        });
    } else {
        vscode.window.showErrorMessage(`AL Genius: ${error.message}`);
    }
}
