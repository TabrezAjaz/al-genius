/**
 * Multi-step wizard for creating an AL table.
 *
 * Walks the user through ID -> Name -> Fields -> Extras -> Confirm
 * using VS Code's native InputBox/QuickPick controls. The final output
 * is a precise AL prompt that gets sent to the chat for AI generation.
 *
 * The wizard does NOT generate code itself - all object code still
 * comes from the LLM. This keeps quality high while structuring the
 * input so the model doesn't have to guess.
 */

import * as vscode from 'vscode';
import { findAppManifest, suggestNextId, validateId, AppManifest } from './objectIdAllocator';
import { buildTablePrompt, parseFieldList, FieldSpec } from './promptBuilder';

export interface WizardResult {
    /** The fully assembled prompt ready to send to the LLM. */
    prompt: string;
}

export async function runTableWizard(): Promise<WizardResult | undefined> {
    const manifest = await findAppManifest();
    const idSuggestion = await suggestNextId('table', manifest);

    const id = await promptForId(manifest, idSuggestion?.id ?? 50100);
    if (id === undefined) { return undefined; }

    const name = await promptForName();
    if (name === undefined) { return undefined; }

    const fields = await promptForFields(name);
    if (fields === undefined) { return undefined; }

    const extras = await promptForExtras();
    if (extras === undefined) { return undefined; }

    const prompt = buildTablePrompt({ id, name, fields, extras });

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
        title: 'Create Table - Step 1 of 4',
        prompt: `Object id (suggested next free from ${rangeText})`,
        value: String(suggested),
        valueSelection: [0, String(suggested).length],
        validateInput: async (value) => {
            const n = parseInt(value.trim(), 10);
            if (isNaN(n)) { return 'Enter a positive integer.'; }
            const v = await validateId('table', n, manifest);
            return v.ok ? null : v.reason;
        },
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    return parseInt(input.trim(), 10);
}

async function promptForName(): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Table - Step 2 of 4',
        prompt: 'Table name',
        placeHolder: 'e.g. Student, Customer Rewards, Sales Discount Tier',
        validateInput: (value) => {
            const v = value.trim();
            if (!v) { return 'Name is required.'; }
            if (v.length > 30) { return 'AL table names are limited to 30 characters.'; }
            return null;
        },
        ignoreFocusOut: true
    });
    return input?.trim();
}

async function promptForFields(tableName: string): Promise<FieldSpec[] | undefined> {
    const placeholder = pickFieldExample(tableName);
    const input = await vscode.window.showInputBox({
        title: 'Create Table - Step 3 of 4',
        prompt: 'Fields (comma-separated, format: Name:Type)',
        placeHolder: placeholder,
        value: '',
        validateInput: (value) => {
            if (!value.trim()) { return 'At least one field is required.'; }
            const parsed = parseFieldList(value);
            if (parsed.length === 0) {
                return 'Use format "FieldName:Type". Example: Code:Code[20], Name:Text[50]';
            }
            return null;
        },
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    return parseFieldList(input);
}

function pickFieldExample(tableName: string): string {
    const lower = tableName.toLowerCase();
    if (lower.includes('student')) {
        return 'Student ID:Code[20], Name:Text[50], Phone No.:Text[30], Birth Date:Date';
    }
    if (lower.includes('customer')) {
        return 'No.:Code[20], Name:Text[100], City:Text[30], Phone No.:Text[30]';
    }
    if (lower.includes('vendor')) {
        return 'No.:Code[20], Name:Text[100], City:Text[30]';
    }
    return 'No.:Code[20], Description:Text[100], Amount:Decimal, Active:Boolean';
}

async function promptForExtras(): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Table - Step 4 of 4',
        prompt: 'Extra requirements (optional - press Enter to skip)',
        placeHolder: 'e.g. Add OnInsert validation for the primary field, add a FlowField for total amount',
        value: '',
        ignoreFocusOut: true
    });
    return input ?? undefined;
}

/**
 * Final step: show the generated prompt so the user can review and
 * optionally tweak it before it goes to the LLM. Returning the chosen
 * string (which may have been edited) lets advanced users override.
 */
async function confirmFinalPrompt(prompt: string, name: string): Promise<string | undefined> {
    const choice = await vscode.window.showInformationMessage(
        `Ready to generate table "${name}".`,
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
