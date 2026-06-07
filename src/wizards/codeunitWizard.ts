/**
 * Multi-step wizard for creating an AL codeunit.
 *
 * Steps: ID -> Name -> Purpose -> Procedures (optional) -> Extras -> Confirm.
 * Produces a structured prompt for the LLM.
 */

import * as vscode from 'vscode';
import { findAppManifest, suggestNextId, validateId, AppManifest } from './objectIdAllocator';
import { buildCodeunitPrompt } from './promptBuilder';
import { WizardResult } from './tableWizard';

export async function runCodeunitWizard(): Promise<WizardResult | undefined> {
    const manifest = await findAppManifest();
    const idSuggestion = await suggestNextId('codeunit', manifest);

    const id = await promptForId(manifest, idSuggestion?.id ?? 50100);
    if (id === undefined) { return undefined; }

    const name = await promptForName();
    if (name === undefined) { return undefined; }

    const purpose = await promptForPurpose(name);
    if (purpose === undefined) { return undefined; }

    const procedures = await promptForProcedures();
    if (procedures === undefined) { return undefined; }

    const extras = await promptForExtras();
    if (extras === undefined) { return undefined; }

    const prompt = buildCodeunitPrompt({ id, name, purpose, procedures, extras });

    const finalChoice = await confirmFinalPrompt(prompt, name);
    if (!finalChoice) { return undefined; }

    return { prompt: finalChoice };
}

async function promptForId(
    manifest: AppManifest | undefined,
    suggested: number
): Promise<number | undefined> {
    const rangeText = manifest
        ? manifest.ranges.map(r => `${r.from}..${r.to}`).join(', ')
        : '50000..99999 (default)';
    const input = await vscode.window.showInputBox({
        title: 'Create Codeunit - Step 1 of 5',
        prompt: `Object id (suggested next free from ${rangeText})`,
        value: String(suggested),
        valueSelection: [0, String(suggested).length],
        validateInput: async (value) => {
            const n = parseInt(value.trim(), 10);
            if (isNaN(n)) { return 'Enter a positive integer.'; }
            const v = await validateId('codeunit', n, manifest);
            return v.ok ? null : v.reason;
        },
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    return parseInt(input.trim(), 10);
}

async function promptForName(): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Codeunit - Step 2 of 5',
        prompt: 'Codeunit name',
        placeHolder: 'e.g. Student Mgt, Sales Discount Calc, Email Validator',
        validateInput: (value) => {
            const v = value.trim();
            if (!v) { return 'Name is required.'; }
            if (v.length > 30) { return 'AL codeunit names are limited to 30 characters.'; }
            return null;
        },
        ignoreFocusOut: true
    });
    return input?.trim();
}

async function promptForPurpose(name: string): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Codeunit - Step 3 of 5',
        prompt: `What does "${name}" do?`,
        placeHolder: 'e.g. Validate email format and check uniqueness in the Customer table',
        validateInput: (value) => value.trim() ? null : 'Purpose is required.',
        ignoreFocusOut: true
    });
    return input?.trim();
}

async function promptForProcedures(): Promise<string[] | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Codeunit - Step 4 of 5',
        prompt: 'Procedure signatures (one per line, comma-separated - optional)',
        placeHolder: 'e.g. ValidateEmail(Email: Text): Boolean, IsUnique(Email: Text): Boolean',
        value: '',
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    const trimmed = input.trim();
    if (!trimmed) { return []; }
    return trimmed
        .split(/[,\n]/)
        .map(p => p.trim())
        .filter(p => p.length > 0);
}

async function promptForExtras(): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Codeunit - Step 5 of 5',
        prompt: 'Extra requirements (optional - press Enter to skip)',
        placeHolder: 'e.g. Subscribe to OnAfterInsertEvent of Customer table',
        value: '',
        ignoreFocusOut: true
    });
    return input ?? undefined;
}

async function confirmFinalPrompt(prompt: string, name: string): Promise<string | undefined> {
    const choice = await vscode.window.showInformationMessage(
        `Ready to generate codeunit "${name}".`,
        { modal: true, detail: prompt },
        'Generate',
        'Edit prompt'
    );
    if (choice === 'Generate') { return prompt; }
    if (choice === 'Edit prompt') {
        const edited = await vscode.window.showInputBox({
            title: 'Edit the prompt before sending',
            value: prompt,
            prompt: 'Tweak any wording. The AI receives this exact text.',
            ignoreFocusOut: true
        });
        return edited ?? undefined;
    }
    return undefined;
}
