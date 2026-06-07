/**
 * Secure storage wrapper for cloud-provider API keys.
 *
 * Keys are stored in VS Code's SecretStorage which is backed by the OS
 * keychain (Windows Credential Manager, macOS Keychain, libsecret on
 * Linux). They never appear in settings.json and never sync.
 *
 * Each provider gets a single key slot: `alGenius.apikey.<providerId>`.
 */

import * as vscode from 'vscode';

const KEY_PREFIX = 'alGenius.apikey.';

let secrets: vscode.SecretStorage | undefined;

/** Called once from activate() so the rest of the module can use SecretStorage. */
export function initSecrets(context: vscode.ExtensionContext): void {
    secrets = context.secrets;
}

function requireSecrets(): vscode.SecretStorage {
    if (!secrets) {
        throw new Error('AL Genius: SecretStorage not initialised. Call initSecrets() from activate().');
    }
    return secrets;
}

/** Resolve the stored API key for a provider, or empty string if none. */
export async function getApiKey(providerId: string): Promise<string> {
    const value = await requireSecrets().get(KEY_PREFIX + providerId);
    return value ?? '';
}

/** Persist (or update) an API key for a provider. */
export async function setApiKey(providerId: string, key: string): Promise<void> {
    await requireSecrets().store(KEY_PREFIX + providerId, key);
}

/** Remove the API key for a provider (e.g. on "Sign out"). */
export async function clearApiKey(providerId: string): Promise<void> {
    await requireSecrets().delete(KEY_PREFIX + providerId);
}

/** True when a non-empty key is stored for this provider. */
export async function hasApiKey(providerId: string): Promise<boolean> {
    const v = await getApiKey(providerId);
    return v.length > 0;
}
