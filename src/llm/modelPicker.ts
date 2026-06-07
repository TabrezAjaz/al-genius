/**
 * Model picker + API-key configuration commands.
 *
 * Wires:
 *   - alGenius.selectModel        : QuickPick of every model (local + cloud + custom)
 *   - alGenius.configureCloudModels: pick a vendor -> set/clear its API key
 *   - alGenius.addCustomEndpoint  : add a custom OpenAI-compatible endpoint
 *   - alGenius.removeCustomEndpoint
 *
 * The chat panel listens for the picker's result via the LlmManager
 * (it always reads `getProvider()` per turn) so a model switch takes
 * effect on the very next message.
 */

import * as vscode from 'vscode';
import { LlmManager, ModelEntry, CustomEndpointConfig } from './llmRegistry';
import { getApiKey, setApiKey, clearApiKey, hasApiKey } from './secretsStore';

/** Show a QuickPick listing every available model grouped by vendor. */
export async function pickModel(manager: LlmManager): Promise<ModelEntry | undefined> {
    const entries = await manager.list();
    const active = manager.getActiveEntry();

    type Item = vscode.QuickPickItem & { entry?: ModelEntry; action?: 'configure' | 'addCustom' };
    const items: Item[] = [];

    // Group: local Ollama
    const ollama = entries.filter(e => e.providerId === 'ollama');
    if (ollama.length > 0) {
        items.push({ label: 'Local (Ollama)', kind: vscode.QuickPickItemKind.Separator });
        for (const e of ollama) {
            items.push(modelItem(e, active.id === e.id));
        }
    } else {
        items.push({ label: 'Local (Ollama)', kind: vscode.QuickPickItemKind.Separator });
        items.push({ label: '$(warning) No local Ollama models found', description: 'Run "ollama pull deepseek-coder-v2" in a terminal', alwaysShow: true });
    }

    // Group: cloud, by vendor
    const vendors = new Map<string, ModelEntry[]>();
    for (const e of entries) {
        if (e.providerId === 'ollama' || e.providerId === 'custom') { continue; }
        const list = vendors.get(e.vendor) ?? [];
        list.push(e);
        vendors.set(e.vendor, list);
    }
    for (const [vendor, list] of vendors) {
        items.push({ label: `Cloud - ${vendor}`, kind: vscode.QuickPickItemKind.Separator });
        for (const e of list) {
            const configured = await hasApiKey(e.providerId);
            items.push({
                ...modelItem(e, active.id === e.id),
                description: [e.description, configured ? '' : '$(key) No API key'].filter(Boolean).join(' \u00B7 ')
            });
        }
    }

    // Group: custom endpoints
    const customs = entries.filter(e => e.providerId === 'custom');
    if (customs.length > 0) {
        items.push({ label: 'Custom Endpoints', kind: vscode.QuickPickItemKind.Separator });
        for (const e of customs) { items.push(modelItem(e, active.id === e.id)); }
    }

    // Footer actions
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: '$(key) Configure Cloud API Keys...', action: 'configure', alwaysShow: true });
    items.push({ label: '$(add) Add Custom OpenAI-compatible Endpoint...', action: 'addCustom', alwaysShow: true });

    const picked = await vscode.window.showQuickPick(items, {
        title: 'AL Genius: Select AI Model',
        placeHolder: `Active: ${active.label} (${active.vendor})`,
        matchOnDescription: true
    });
    if (!picked) { return undefined; }
    if (picked.action === 'configure') {
        await configureCloudKeys();
        return pickModel(manager); // re-open so user sees updated state
    }
    if (picked.action === 'addCustom') {
        const added = await addCustomEndpointFlow(manager);
        if (added) { return added; }
        return pickModel(manager);
    }
    if (picked.entry) {
        await manager.activate(picked.entry);
        return picked.entry;
    }
    return undefined;
}

function modelItem(e: ModelEntry, active: boolean): vscode.QuickPickItem & { entry: ModelEntry } {
    return {
        label: `${active ? '$(check) ' : '   '}${e.label}`,
        description: e.description,
        detail: `${e.vendor} \u00B7 ${e.model}${e.local ? ' \u00B7 local' : ''}`,
        entry: e
    };
}

/** Standalone command: pick a provider, then set / clear / view its key. */
export async function configureCloudKeys(): Promise<void> {
    const providers = [
        { id: 'openai',     name: 'OpenAI',      hint: 'sk-...' },
        { id: 'anthropic',  name: 'Anthropic',   hint: 'sk-ant-...' },
        { id: 'openrouter', name: 'OpenRouter',  hint: 'sk-or-...' },
        { id: 'groq',       name: 'Groq',        hint: 'gsk_...' },
        { id: 'deepseek',   name: 'DeepSeek',    hint: 'sk-...' },
        { id: 'mistral',    name: 'Mistral',     hint: 'api key' },
        { id: 'together',   name: 'Together AI', hint: 'api key' }
    ];

    type Item = vscode.QuickPickItem & { providerId?: string };
    const items: Item[] = [];
    for (const p of providers) {
        const has = await hasApiKey(p.id);
        items.push({
            label: `${has ? '$(check)' : '$(key)'} ${p.name}`,
            description: has ? 'Key stored - select to update or clear' : 'Not configured',
            detail: p.hint,
            providerId: p.id
        });
    }

    const picked = await vscode.window.showQuickPick(items, {
        title: 'AL Genius: Configure Cloud API Keys',
        placeHolder: 'Pick a provider to set, update or clear its key'
    });
    if (!picked?.providerId) { return; }

    const existing = await getApiKey(picked.providerId);
    const action = await vscode.window.showQuickPick(
        existing
            ? [
                { label: '$(edit) Update API key', value: 'set' },
                { label: '$(trash) Clear API key', value: 'clear' },
                { label: '$(eye) Show stored value (last 4 chars only)', value: 'show' }
              ]
            : [{ label: '$(plus) Set API key', value: 'set' }],
        { title: `AL Genius: ${picked.label.replace(/^\$\([^)]+\)\s*/, '')}` }
    );
    if (!action) { return; }

    if (action.value === 'clear') {
        await clearApiKey(picked.providerId);
        vscode.window.showInformationMessage(`AL Genius: ${picked.label} key cleared.`);
        return;
    }
    if (action.value === 'show') {
        const masked = existing.length > 8 ? existing.slice(0, 4) + '...' + existing.slice(-4) : '****';
        vscode.window.showInformationMessage(`Stored key: ${masked}`);
        return;
    }
    const value = await vscode.window.showInputBox({
        title: `AL Genius: API key for ${picked.label.replace(/^\$\([^)]+\)\s*/, '')}`,
        placeHolder: 'Paste the API key (stored in OS keychain via SecretStorage)',
        password: true,
        ignoreFocusOut: true,
        validateInput: v => v && v.trim().length > 0 ? null : 'Key cannot be empty'
    });
    if (!value) { return; }
    await setApiKey(picked.providerId, value.trim());
    vscode.window.showInformationMessage(`AL Genius: ${picked.label} key saved securely.`);
}

/** Interactive flow to add a custom OpenAI-compatible endpoint. */
export async function addCustomEndpointFlow(manager: LlmManager): Promise<ModelEntry | undefined> {
    const name = await vscode.window.showInputBox({
        title: 'Add Custom Endpoint (1/4)',
        prompt: 'Display name (shown in the model picker)',
        placeHolder: 'e.g. Company Proxy, LM Studio, My vLLM Server',
        ignoreFocusOut: true,
        validateInput: v => v && v.trim().length > 0 ? null : 'Name required'
    });
    if (!name) { return undefined; }

    const baseUrl = await vscode.window.showInputBox({
        title: 'Add Custom Endpoint (2/4)',
        prompt: 'Base URL (up to but not including /v1/chat/completions)',
        placeHolder: 'e.g. http://localhost:1234 or https://my-proxy.example.com',
        ignoreFocusOut: true,
        validateInput: v => v && /^https?:\/\//.test(v) ? null : 'Must start with http:// or https://'
    });
    if (!baseUrl) { return undefined; }

    const model = await vscode.window.showInputBox({
        title: 'Add Custom Endpoint (3/4)',
        prompt: 'Wire model name (sent in the "model" field)',
        placeHolder: 'e.g. llama-3.3-70b, my-deployment-name',
        ignoreFocusOut: true,
        validateInput: v => v && v.trim().length > 0 ? null : 'Model required'
    });
    if (!model) { return undefined; }

    const localPick = await vscode.window.showQuickPick([
        { label: '$(server) Remote (requires API key)', value: 'remote' },
        { label: '$(home) Local (no API key needed)', value: 'local' }
    ], { title: 'Add Custom Endpoint (4/4)', placeHolder: 'Is this endpoint on localhost / LAN?' });
    if (!localPick) { return undefined; }

    const cfg: CustomEndpointConfig = {
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        local: localPick.value === 'local'
    };

    if (!cfg.local) {
        const key = await vscode.window.showInputBox({
            title: `API key for ${cfg.name}`,
            prompt: 'Paste the bearer token. Stored securely.',
            password: true,
            ignoreFocusOut: true
        });
        if (key && key.trim().length > 0) {
            // Custom endpoints share a per-name key slot.
            await setApiKey(`custom:${cfg.name}`, key.trim());
        }
    }

    await manager.addCustomEndpoint(cfg);
    const entry: ModelEntry = {
        id: `custom:${cfg.name}`,
        providerId: 'custom',
        label: `${cfg.model} (${cfg.name})`,
        vendor: cfg.name,
        model: cfg.model,
        local: !!cfg.local,
        description: cfg.local ? 'Local custom endpoint' : 'Custom endpoint',
        custom: cfg
    };
    await manager.activate(entry);
    vscode.window.showInformationMessage(`AL Genius: Custom endpoint "${cfg.name}" added and selected.`);
    return entry;
}

/** Remove a custom endpoint - shown only when at least one exists. */
export async function removeCustomEndpoint(manager: LlmManager): Promise<void> {
    const list = manager.getCustomEndpoints();
    if (list.length === 0) {
        vscode.window.showInformationMessage('AL Genius: No custom endpoints to remove.');
        return;
    }
    const picked = await vscode.window.showQuickPick(
        list.map(c => ({ label: c.name, description: `${c.baseUrl} \u00B7 ${c.model}`, name: c.name })),
        { title: 'AL Genius: Remove Custom Endpoint' }
    );
    if (!picked) { return; }
    await manager.removeCustomEndpoint(picked.name);
    await clearApiKey(`custom:${picked.name}`);
    vscode.window.showInformationMessage(`AL Genius: Custom endpoint "${picked.name}" removed.`);
}
