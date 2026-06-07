/**
 * Multi-step wizard for creating an AL page.
 *
 * Walks the user through:
 *   1. Page Type            (QuickPick of all 12 BC page types with descriptions)
 *   2. Object ID            (validated against app.json allowed ranges)
 *   3. Page Name            (BC-style validation)
 *   4. Source Table         (smart QuickPick of workspace tables + custom entry)
 *                           Skipped for RoleCenter / NavigatePage / HeadlinePart / ConfirmationDialog / StandardDialog.
 *   5. Field Layout         (multi-pick of source-table fields when known; otherwise CSV)
 *   6. Application Area     (QuickPick of all common BC values)
 *   7. Usage Category       (QuickPick, smart default based on PageType)
 *   8. Card Page Link       (List pages only - linked card page for View/Edit action)
 *   9. Actions              (multi-pick of common actions + free-text custom)
 *  10. Extras               (free text)
 *  11. Confirm              (review prompt, optionally edit before sending)
 *
 * Output is a precise prompt sent to the chat for LLM generation. Same
 * pattern as Table / Codeunit wizards - we never produce AL code here;
 * the LLM is the source of truth so quality benefits from model upgrades.
 */

import * as vscode from 'vscode';
import { findAppManifest, suggestNextId, validateId, AppManifest } from './objectIdAllocator';
import { buildPagePrompt, PageSpec } from './promptBuilder';
import { scanWorkspaceTables, ScannedTable } from './tableScanner';

export interface PageWizardResult {
    prompt: string;
    /** UI hint shown after the wizard ("Generating Card page Customer Rewards..."). */
    summary: string;
}

/** Every BC page type with friendly description + behaviour flags. */
interface PageTypeOption {
    label: string;
    description: string;
    /** Whether the user should be asked for a SourceTable. */
    needsSourceTable: boolean;
    /** Whether the user should be asked for a fields layout. */
    needsFields: boolean;
    /** Smart default UsageCategory for this page type. */
    defaultUsageCategory?: string;
}

const PAGE_TYPES: PageTypeOption[] = [
    { label: 'Card',               description: 'Single-record edit view (Customer Card, Item Card)',          needsSourceTable: true,  needsFields: true,  defaultUsageCategory: 'None' },
    { label: 'List',               description: 'Tabular list of records (Customer List, Item List)',          needsSourceTable: true,  needsFields: true,  defaultUsageCategory: 'Lists' },
    { label: 'Document',           description: 'Header + lines (Sales Order, Purchase Invoice)',              needsSourceTable: true,  needsFields: true,  defaultUsageCategory: 'Documents' },
    { label: 'ListPart',           description: 'Embeddable list shown inside another page',                   needsSourceTable: true,  needsFields: true },
    { label: 'CardPart',           description: 'Embeddable card shown inside another page (FactBox)',         needsSourceTable: true,  needsFields: true },
    { label: 'Worksheet',          description: 'Editable worksheet-style page (Item Journal Lines)',          needsSourceTable: true,  needsFields: true,  defaultUsageCategory: 'Tasks' },
    { label: 'ConfirmationDialog', description: 'Modal confirmation dialog',                                   needsSourceTable: false, needsFields: false },
    { label: 'StandardDialog',     description: 'Modal multi-field input dialog (parameters / wizards)',       needsSourceTable: true,  needsFields: true },
    { label: 'NavigatePage',       description: 'Wizard with Next / Back navigation steps',                    needsSourceTable: false, needsFields: false },
    { label: 'RoleCenter',         description: 'Role-based home page (cue groups, headlines, parts)',         needsSourceTable: false, needsFields: false },
    { label: 'API',                description: 'OData v4 API page (EntityName, EntitySetName, ODataKeyFields)', needsSourceTable: true, needsFields: true, defaultUsageCategory: 'None' },
    { label: 'HeadlinePart',       description: 'Headline tile on a RoleCenter',                               needsSourceTable: false, needsFields: false }
];

/** Application Area values commonly used in BC. */
const APPLICATION_AREAS = ['All', 'Basic', 'Suite', 'Manufacturing', 'Service', 'FixedAssets', 'Jobs', 'Warehouse', 'Inventory', 'Assembly', 'Location'];

/** UsageCategory enumeration. */
const USAGE_CATEGORIES = ['None', 'Lists', 'Tasks', 'ReportsAndAnalysis', 'Documents', 'History', 'Administration'];

/** Common BC actions surfaced as a multi-pick (along with free-text custom). */
const COMMON_ACTIONS = [
    { label: 'New',                   description: 'Create a new record' },
    { label: 'Edit',                  description: 'Open the linked card to edit' },
    { label: 'View',                  description: 'Open the linked card read-only' },
    { label: 'Delete',                description: 'Delete the selected record(s)' },
    { label: 'Post',                  description: 'Post the document (codeunit call)' },
    { label: 'Preview Posting',       description: 'Preview the posting without committing' },
    { label: 'Reopen',                description: 'Reopen a released document' },
    { label: 'Release',               description: 'Release the document for processing' },
    { label: 'Approve',               description: 'Approve a workflow request' },
    { label: 'Reject',                description: 'Reject a workflow request' },
    { label: 'Send Approval Request', description: 'Submit the record for approval' },
    { label: 'Print',                 description: 'Run the standard report layout' },
    { label: 'Navigate',              description: 'Standard Navigate action (find related entries)' },
    { label: 'Refresh',               description: 'Reload data from the database' }
];

export async function runPageWizard(): Promise<PageWizardResult | undefined> {
    // Step 1 - Page Type
    const typeChoice = await pickPageType();
    if (!typeChoice) { return undefined; }

    // Step 2 - Object ID
    const manifest = await findAppManifest();
    const idSuggestion = await suggestNextId('page', manifest);
    const id = await promptForId(manifest, idSuggestion?.id ?? 50100, typeChoice.label);
    if (id === undefined) { return undefined; }

    // Step 3 - Page Name
    const name = await promptForName(typeChoice.label);
    if (!name) { return undefined; }

    // Step 4 - Source Table (skipped for types that don't need it)
    let sourceTable: string | undefined;
    let selectedTable: ScannedTable | undefined;
    if (typeChoice.needsSourceTable) {
        const picked = await pickSourceTable(typeChoice.label);
        if (picked === undefined) { return undefined; }
        sourceTable = picked.name;
        selectedTable = picked.table;
    }

    // Step 5 - Fields layout
    let fields: string[] | undefined;
    if (typeChoice.needsFields) {
        fields = await pickFields(selectedTable, typeChoice.label);
        if (fields === undefined) { return undefined; }
    }

    // Step 6 - Application Area
    const applicationArea = await pickApplicationArea();
    if (!applicationArea) { return undefined; }

    // Step 7 - Usage Category (smart default)
    const usageCategory = await pickUsageCategory(typeChoice.defaultUsageCategory);
    if (!usageCategory) { return undefined; }

    // Step 8 - Card page link (List pages only)
    let cardPageId: number | undefined;
    if (typeChoice.label === 'List') {
        cardPageId = await promptForCardPageId(manifest);
        // cardPageId === undefined means user skipped, which is fine.
    }

    // Step 9 - Editable flag (List / Worksheet only - ask whether read-only)
    let editable: boolean | undefined;
    if (typeChoice.label === 'List' || typeChoice.label === 'Worksheet') {
        editable = await pickEditable();
        if (editable === undefined) { return undefined; }
    }

    // Step 10 - Actions multi-pick
    const actions = await pickActions(typeChoice.label);
    if (actions === undefined) { return undefined; }

    // Step 11 - Extras (free text, optional)
    const extras = await promptForExtras();
    if (extras === undefined) { return undefined; }

    const spec: PageSpec = {
        id,
        name,
        pageType: typeChoice.label,
        sourceTable,
        fields,
        usageCategory,
        applicationArea,
        cardPageId,
        editable,
        actions,
        extras
    };

    const prompt = buildPagePrompt(spec);

    const finalChoice = await confirmFinalPrompt(prompt, typeChoice.label, name);
    if (!finalChoice) { return undefined; }

    return {
        prompt: finalChoice,
        summary: `${typeChoice.label} page "${name}" (id ${id})`
    };
}

async function pickPageType(): Promise<PageTypeOption | undefined> {
    const items: (vscode.QuickPickItem & { option: PageTypeOption })[] = PAGE_TYPES.map(t => ({
        label: t.label,
        description: t.description,
        option: t
    }));
    const picked = await vscode.window.showQuickPick(items, {
        title: 'Create Page - Step 1: Page Type',
        placeHolder: 'Pick the type of page to create',
        matchOnDescription: true,
        ignoreFocusOut: true
    });
    return picked?.option;
}

async function promptForId(
    manifest: AppManifest | undefined,
    suggested: number,
    pageType: string
): Promise<number | undefined> {
    const rangeText = manifest
        ? manifest.ranges.map(r => `${r.from}..${r.to}`).join(', ')
        : '50000..99999 (default)';

    const input = await vscode.window.showInputBox({
        title: `Create ${pageType} Page - Step 2: Object Id`,
        prompt: `Object id (next free in ${rangeText})`,
        value: String(suggested),
        valueSelection: [0, String(suggested).length],
        validateInput: async (value) => {
            const n = parseInt(value.trim(), 10);
            if (isNaN(n)) { return 'Enter a positive integer.'; }
            const v = await validateId('page', n, manifest);
            return v.ok ? null : v.reason;
        },
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    return parseInt(input.trim(), 10);
}

async function promptForName(pageType: string): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: `Create ${pageType} Page - Step 3: Name`,
        prompt: 'Page name',
        placeHolder: pickNameExample(pageType),
        validateInput: (value) => {
            const v = value.trim();
            if (!v) { return 'Name is required.'; }
            if (v.length > 30) { return 'AL page names are limited to 30 characters.'; }
            return null;
        },
        ignoreFocusOut: true
    });
    return input?.trim();
}

function pickNameExample(pageType: string): string {
    switch (pageType) {
        case 'List':        return 'e.g. Customer Rewards List';
        case 'Card':        return 'e.g. Customer Rewards Card';
        case 'Document':    return 'e.g. Service Quote';
        case 'ListPart':    return 'e.g. Sales Lines Subform';
        case 'CardPart':    return 'e.g. Customer Statistics FactBox';
        case 'Worksheet':   return 'e.g. Item Journal Worksheet';
        case 'RoleCenter':  return 'e.g. Reward Manager Role Center';
        case 'API':         return 'e.g. Customer Rewards API';
        case 'NavigatePage':return 'e.g. New Customer Wizard';
        default:            return 'Page name';
    }
}

async function pickSourceTable(pageType: string): Promise<{ name: string; table?: ScannedTable } | undefined> {
    // Scan workspace tables with a cancellable progress notification so
    // the user knows the wizard is busy on a big repo.
    const tables = await vscode.window.withProgress<ScannedTable[]>(
        { location: vscode.ProgressLocation.Window, title: 'AL Genius: scanning workspace tables...' },
        async (_progress, token) => scanWorkspaceTables(token)
    );

    type Item = vscode.QuickPickItem & { table?: ScannedTable; action?: 'custom' };
    const items: Item[] = [];

    if (tables.length > 0) {
        items.push({ label: 'Workspace tables', kind: vscode.QuickPickItemKind.Separator });
        for (const t of tables) {
            const fieldCountHint = t.fields.length > 0 ? ` - ${t.fields.length} fields` : '';
            const kindHint = t.kind === 'tableextension' ? ` (extends ${t.extends ?? '?'})` : '';
            items.push({
                label: t.name,
                description: `id ${t.id}${kindHint}${fieldCountHint}`,
                detail: t.relativePath,
                table: t
            });
        }
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push({
        label: '$(edit) Enter table name manually...',
        description: 'For base-app tables (Customer, Item, Sales Header...) or any name not in this workspace',
        action: 'custom',
        alwaysShow: true
    });

    const picked = await vscode.window.showQuickPick(items, {
        title: `Create ${pageType} Page - Step 4: Source Table`,
        placeHolder: tables.length > 0
            ? 'Pick a table from this workspace or enter a custom name'
            : 'No tables found in workspace - enter a custom name',
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true
    });
    if (!picked) { return undefined; }

    if (picked.action === 'custom') {
        const custom = await vscode.window.showInputBox({
            title: `Create ${pageType} Page - Source Table`,
            prompt: 'Table name (without quotes - e.g. Customer, Sales Header)',
            validateInput: (v) => v.trim() ? null : 'Table name is required.',
            ignoreFocusOut: true
        });
        if (!custom) { return undefined; }
        return { name: custom.trim() };
    }
    if (picked.table) {
        return { name: picked.table.name, table: picked.table };
    }
    return undefined;
}

async function pickFields(table: ScannedTable | undefined, pageType: string): Promise<string[] | undefined> {
    // Workspace table known -> show a multi-pick of its actual fields.
    if (table && table.fields.length > 0) {
        type Item = vscode.QuickPickItem & { fieldName: string };
        const items: Item[] = table.fields.map(f => ({
            label: f.name,
            description: f.type,
            detail: `Field ${f.id}`,
            fieldName: f.name,
            picked: f.id <= 50 // sensible default: first ~50 IDs (header/standard fields)
        }));
        const picked = await vscode.window.showQuickPick(items, {
            title: `Create ${pageType} Page - Step 5: Fields (from ${table.name})`,
            placeHolder: 'Pick the fields to display (space to toggle)',
            canPickMany: true,
            matchOnDescription: true,
            ignoreFocusOut: true
        });
        if (!picked) { return undefined; }
        // Allow "no fields" for unusual cases - return [] not undefined
        return picked.map(p => p.fieldName);
    }

    // Unknown table -> free-text CSV fallback.
    const input = await vscode.window.showInputBox({
        title: `Create ${pageType} Page - Step 5: Fields`,
        prompt: 'Fields to display (comma-separated)',
        placeHolder: 'e.g. "No.", Name, "Phone No.", City, "Country/Region Code"',
        value: '',
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    return splitCsvFields(input);
}

function splitCsvFields(raw: string): string[] {
    // Honour quoted entries so commas inside "Country/Region Code" don't
    // split the wrong way. Tolerates messy input from copy-paste.
    const out: string[] = [];
    let buf = '';
    let inQuotes = false;
    for (const c of raw) {
        if (c === '"') { inQuotes = !inQuotes; buf += c; continue; }
        if (c === ',' && !inQuotes) {
            const t = buf.trim();
            if (t) { out.push(stripQuotes(t)); }
            buf = '';
            continue;
        }
        buf += c;
    }
    const tail = buf.trim();
    if (tail) { out.push(stripQuotes(tail)); }
    return out;
}

function stripQuotes(s: string): string {
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        return s.slice(1, -1);
    }
    return s;
}

async function pickApplicationArea(): Promise<string | undefined> {
    const items = APPLICATION_AREAS.map(a => ({
        label: a,
        description: a === 'All' ? 'Default - visible in every license profile (recommended)' : undefined
    }));
    const picked = await vscode.window.showQuickPick(items, {
        title: 'Create Page - Step 6: Application Area',
        placeHolder: 'ApplicationArea applied to page + every field',
        ignoreFocusOut: true
    });
    return picked?.label;
}

async function pickUsageCategory(suggested?: string): Promise<string | undefined> {
    const items = USAGE_CATEGORIES.map(c => ({
        label: c,
        description: c === (suggested ?? 'None') ? 'Suggested for this page type' : undefined
    }));
    // Put the suggested category first so Enter picks it.
    if (suggested) {
        items.sort((a, b) => (a.label === suggested ? -1 : b.label === suggested ? 1 : 0));
    }
    const picked = await vscode.window.showQuickPick(items, {
        title: 'Create Page - Step 7: Usage Category',
        placeHolder: suggested ? `Suggested: ${suggested}` : 'Pick a usage category',
        ignoreFocusOut: true
    });
    return picked?.label;
}

async function promptForCardPageId(manifest: AppManifest | undefined): Promise<number | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create List Page - Card Page Link (optional)',
        prompt: 'CardPageId - the linked card page used by View/Edit actions. Leave empty to skip.',
        placeHolder: 'e.g. 50101',
        validateInput: (value) => {
            const v = value.trim();
            if (!v) { return null; }
            const n = parseInt(v, 10);
            if (isNaN(n) || n <= 0) { return 'Enter a positive integer or leave empty.'; }
            return null;
        },
        ignoreFocusOut: true
    });
    if (input === undefined) { return undefined; }
    const trimmed = input.trim();
    if (!trimmed) { return undefined; }
    return parseInt(trimmed, 10);
}

async function pickEditable(): Promise<boolean | undefined> {
    const picked = await vscode.window.showQuickPick(
        [
            { label: 'Editable', description: 'Users can edit records directly on the page', value: true },
            { label: 'Read-only', description: 'Page-level Editable = false (view-only list)', value: false }
        ],
        {
            title: 'Create Page - Editability',
            placeHolder: 'Should users be able to edit records on this page?',
            ignoreFocusOut: true
        }
    );
    return picked?.value;
}

async function pickActions(pageType: string): Promise<string[] | undefined> {
    type Item = vscode.QuickPickItem & { actionName?: string; isCustom?: boolean };
    const items: Item[] = COMMON_ACTIONS.map(a => ({
        label: a.label,
        description: a.description,
        actionName: a.label
    }));
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push({
        label: '$(add) Add custom action names...',
        description: 'Free-text input for custom actions',
        isCustom: true,
        alwaysShow: true
    });

    const picked = await vscode.window.showQuickPick(items, {
        title: `Create ${pageType} Page - Step 8: Actions (optional)`,
        placeHolder: 'Pick standard actions to include (space to toggle), or skip',
        canPickMany: true,
        ignoreFocusOut: true
    });
    if (!picked) { return undefined; }

    const actions: string[] = [];
    let needsCustom = false;
    for (const p of picked) {
        if (p.isCustom) { needsCustom = true; continue; }
        if (p.actionName) { actions.push(p.actionName); }
    }

    if (needsCustom) {
        const customInput = await vscode.window.showInputBox({
            title: 'Custom Actions',
            prompt: 'Custom action names (comma-separated)',
            placeHolder: 'e.g. Recalculate Discounts, Export to CSV',
            ignoreFocusOut: true
        });
        if (customInput === undefined) { return undefined; }
        const customs = customInput.split(',').map(s => s.trim()).filter(Boolean);
        actions.push(...customs);
    }

    return actions;
}

async function promptForExtras(): Promise<string | undefined> {
    const input = await vscode.window.showInputBox({
        title: 'Create Page - Step 9: Extras (optional)',
        prompt: 'Extra requirements (press Enter to skip)',
        placeHolder: 'e.g. Add a FactBox with customer statistics, OnOpenPage filter Status=Open',
        value: '',
        ignoreFocusOut: true
    });
    return input ?? undefined;
}

/**
 * Final review step: surface the assembled prompt so the user can sanity-
 * check what's about to go to the LLM, and optionally tweak it. Returning
 * the chosen string (which may have been edited) lets advanced users
 * override anything the wizard generated.
 */
async function confirmFinalPrompt(prompt: string, pageType: string, name: string): Promise<string | undefined> {
    const choice = await vscode.window.showInformationMessage(
        `Ready to generate ${pageType} page "${name}".`,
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
