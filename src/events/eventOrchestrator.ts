/**
 * Event Subscriber Generator orchestrator.
 *
 * End-to-end UX flow (reuses existing Apply pipeline - no new webview):
 *   1. Build / refresh the event index from workspace .al files.
 *   2. QuickPick the event the user wants to subscribe to (with a
 *      "Type a custom event manually..." fallback for base-app events).
 *   3. InputBox the user's intent ("log to audit table", "validate", ...).
 *   4. Stream a body from the LLM (Ollama generate call).
 *   5. Assemble the full subscriber procedure (attribute + signature + body).
 *   6. Pass to applyCodeAsAlFile() - the existing pipeline routes it as a
 *      `procedure` fragment, picks a target codeunit via the cross-file
 *      selector, runs conflict detection (Replace / Skip / Insert as Foo2),
 *      optionally diff-previews, and registers Keep / Undo per edit.
 */

import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { EditSession } from '../editTracker';
import { applyCodeAsAlFile } from '../alFileCreator';
import { EventIndex } from './eventIndexer';
import { PublishedEvent, EventKind, EventParameter } from './eventTypes';
import { generateSubscriberBody } from './subscriberGenerator';
import { buildSubscriberSnippet } from './subscriberBuilder';
import { runSubscribeEventForm } from './subscribeEventFormWebview';

const sharedIndex = new EventIndex();

/** Exposed so other features (Dead Subscriber Detection, etc.) can reuse
 *  the same in-memory event index without redundant scans. */
export function getEventIndex(): EventIndex { return sharedIndex; }

/** Public command entry point. */
export async function runSubscribeToEvent(
    context: vscode.ExtensionContext,
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    // 1. Hydrate from cache + freshen workspace events on first use.
    if (sharedIndex.size() === 0) {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Loading event index...',
            cancellable: false
        }, async () => sharedIndex.ensureLoaded(context));
    }

    // If no symbol packages have been indexed yet, offer to do that now.
    if (sharedIndex.packageSize() === 0) {
        const ask = await vscode.window.showInformationMessage(
            'AL Genius has not indexed your .alpackages yet. Index base-app + dependency events now? This may take 10-30 seconds the first time.',
            'Index now',
            'Skip (workspace events only)'
        );
        if (ask === 'Index now') {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'AL Genius: Indexing .alpackages symbols...',
                cancellable: false
            }, p => sharedIndex.rebuildPackages(context, p));
        }
    }

    // 2. Pick an event (or manual fallback).
    const event = await pickEvent(context, sharedIndex);
    if (!event) { return; }

    // 3. Pick which parameters to include on the subscriber.
    const selectedParams = await pickParameters(event);
    if (!selectedParams) { return; }
    const eventForCodegen: PublishedEvent = { ...event, parameters: selectedParams };

    // 4. Ask the user what the subscriber should DO.
    const intent = await vscode.window.showInputBox({
        title: `AL Genius: Subscribe to ${event.kind} "${event.name}"`,
        prompt: 'Describe what this subscriber should do.',
        placeHolder: 'e.g. Log the SalesHeader No. and current user to a custom Audit table',
        ignoreFocusOut: true,
        validateInput: v => v.trim().length > 0 ? null : 'Describe the behaviour.'
    });
    if (!intent) { return; }

    // 5. Optional handler name override.
    const handlerName = await vscode.window.showInputBox({
        title: `Handler procedure name (optional)`,
        prompt: 'Press Enter to use the default handler name.',
        value: event.name,
        ignoreFocusOut: true
    });
    if (handlerName === undefined) { return; }

    // 6. Generate the body with the LLM (only with the selected params).
    let body = '';
    try {
        body = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `AL Genius: Generating subscriber body for "${event.name}"...`,
            cancellable: false
        }, () => generateSubscriberBody({ client, event: eventForCodegen, intent }));
    } catch (err: any) {
        vscode.window.showErrorMessage(`AL Genius: Could not generate subscriber body - ${err?.message ?? err}`);
        return;
    }

    // 7. Assemble + Apply via existing pipeline.
    const snippet = buildSubscriberSnippet({
        event: eventForCodegen,
        handlerName: handlerName.trim() || event.name,
        body,
        purposeComment: shortPurpose(intent)
    });

    await applyCodeAsAlFile(snippet, editSession);
}

/**
 * New form-based public entry. Opens the rich webview wizard for
 * Subscribe-to-Event. Falls back through the same backend pipeline
 * (subscriberGenerator -> buildSubscriberSnippet -> applyCodeAsAlFile)
 * as the QuickPick version.
 */
export async function runSubscribeToEventForm(
    context: vscode.ExtensionContext,
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    // 1. Hydrate from cache + freshen workspace events on first use.
    if (sharedIndex.size() === 0) {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Loading event index...',
            cancellable: false
        }, async () => sharedIndex.ensureLoaded(context));
    }

    // Auto-index packages on first form open so the user sees Base App
    // events without having to hunt for the toolbar button.
    if (sharedIndex.packageSize() === 0) {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Indexing .alpackages events (first run, ~10-30s)...',
            cancellable: false
        }, p => sharedIndex.rebuildPackages(context, p));
    }

    // 2. Open the form.
    const result = await runSubscribeEventForm(context.extensionUri, sharedIndex, {
        onRefreshWorkspace: async () => {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'AL Genius: Re-scanning workspace events...',
                cancellable: false
            }, p => sharedIndex.rebuildWorkspace(p));
        },
        onIndexPackages: async () => {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'AL Genius: Indexing .alpackages events...',
                cancellable: false
            }, p => sharedIndex.rebuildPackages(context, p));
        }
    });
    if (!result) { return; }

    // 3. Generate body with the LLM.
    const eventForCodegen: PublishedEvent = {
        ...result.event,
        parameters: result.selectedParams
    };
    let body = '';
    try {
        body = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `AL Genius: Generating subscriber body for "${result.event.name}"...`,
            cancellable: false
        }, () => generateSubscriberBody({ client, event: eventForCodegen, intent: result.intent }));
    } catch (err: any) {
        vscode.window.showErrorMessage(`AL Genius: Could not generate subscriber body - ${err?.message ?? err}`);
        return;
    }

    // 4. Assemble + Apply via existing pipeline.
    const snippet = buildSubscriberSnippet({
        event: eventForCodegen,
        handlerName: result.handlerName,
        body,
        purposeComment: shortPurpose(result.intent)
    });
    await applyCodeAsAlFile(snippet, editSession);
}

/** Re-index everything. Used by the "Refresh Event Index" command. */
export async function runRefreshEventIndex(context: vscode.ExtensionContext): Promise<void> {
    const result = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'AL Genius: Re-indexing events...',
        cancellable: false
    }, p => sharedIndex.rebuildAll(context, p));
    vscode.window.showInformationMessage(
        `AL Genius: Indexed ${result.workspace} workspace event${result.workspace === 1 ? '' : 's'} + ${result.packages} package event${result.packages === 1 ? '' : 's'}.`
    );
}

interface EventQuickPickItem extends vscode.QuickPickItem {
    event?: PublishedEvent;
    manual?: boolean;
    refresh?: boolean;
    indexPackages?: boolean;
}

/**
 * Filterable QuickPick of every indexed event (workspace + packages),
 * plus an escape hatch for typing a base-app event manually.
 */
async function pickEvent(context: vscode.ExtensionContext, index: EventIndex): Promise<PublishedEvent | undefined> {
    const events = index.all();

    const items: EventQuickPickItem[] = events.map(e => ({
        label: `$(${iconFor(e.kind)}) ${e.name}`,
        description: `${e.kind} | ${e.hostObjectType} ${e.hostObjectId} "${e.hostObjectName}"`,
        detail: e.parametersText ? `(${e.parametersText})` : '(no parameters)',
        event: e
    }));

    items.push(
        { label: '', kind: vscode.QuickPickItemKind.Separator } as any,
        { label: '$(edit) Type a custom event manually...', description: 'For events you cannot find in the list', manual: true },
        { label: '$(database) Index .alpackages now', description: 'Load base-app + dependency events', indexPackages: true },
        { label: '$(refresh) Re-index workspace events', description: 'Re-scan workspace .al files', refresh: true }
    );

    const pick = await vscode.window.showQuickPick(items, {
        title: `AL Genius: Pick an event to subscribe to (${index.workspaceSize()} workspace + ${index.packageSize()} package)`,
        placeHolder: events.length > 0
            ? 'Filter by event name, object name, or parameters'
            : 'No events indexed - use "Index .alpackages now" or "Type a custom event manually..."',
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true
    });
    if (!pick) { return undefined; }
    if (pick.refresh) {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Re-scanning workspace events...',
            cancellable: false
        }, p => index.rebuildWorkspace(p));
        return await pickEvent(context, index);
    }
    if (pick.indexPackages) {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Indexing .alpackages symbols...',
            cancellable: false
        }, p => index.rebuildPackages(context, p));
        return await pickEvent(context, index);
    }
    if (pick.manual) {
        return await collectManualEvent();
    }
    return pick.event;
}

/**
 * Multi-select QuickPick over the event's parameters. The user can
 * uncheck any parameter they don't need on their subscriber side.
 * Returns the kept parameters (preserving order), or undefined on cancel.
 *
 * Note: in AL the subscriber must declare the same NUMBER of parameters
 * up to the point it cares about - it can omit trailing parameters but
 * not pick from the middle. We allow any selection here and warn the
 * user if they unchecked a non-trailing one.
 */
async function pickParameters(event: PublishedEvent): Promise<EventParameter[] | undefined> {
    if (event.parameters.length === 0) { return []; }

    interface ParamItem extends vscode.QuickPickItem { param: EventParameter; index: number; }
    const items: ParamItem[] = event.parameters.map((p, i) => ({
        label: `${p.isVar ? '$(arrow-both) var ' : ''}${p.declaration}`,
        description: i === 0 ? 'parameter 1' : `parameter ${i + 1}`,
        param: p,
        index: i,
        picked: true
    }));

    const picked = await vscode.window.showQuickPick(items, {
        title: `Parameters for "${event.name}" - uncheck any you do not need`,
        placeHolder: 'All parameters are pre-selected. Press Enter to keep all.',
        canPickMany: true,
        ignoreFocusOut: true
    });
    if (!picked) { return undefined; }

    // Sort back into publisher order (QuickPick preserves selection order).
    const ordered = [...picked].sort((a, b) => a.index - b.index);

    // Warn if the user dropped a non-trailing parameter (the AL compiler
    // requires trailing-only omission). We still let them proceed.
    const lastKeptIndex = ordered.length > 0 ? ordered[ordered.length - 1].index : -1;
    const expectedKept = ordered.length;
    if (lastKeptIndex !== expectedKept - 1) {
        vscode.window.showWarningMessage(
            'AL Genius: AL only allows omitting trailing parameters on subscribers. The generated procedure may not compile - consider keeping the intermediate parameters too.'
        );
    }

    return ordered.map(o => o.param);
}

/** Multi-step manual entry for events not in the index. */
async function collectManualEvent(): Promise<PublishedEvent | undefined> {
    const kindPick = await vscode.window.showQuickPick(
        [
            { label: 'IntegrationEvent', value: 'IntegrationEvent' as EventKind },
            { label: 'BusinessEvent',    value: 'BusinessEvent'    as EventKind },
            { label: 'InternalEvent',    value: 'InternalEvent'    as EventKind }
        ],
        { title: 'Custom event - publisher kind', ignoreFocusOut: true }
    );
    if (!kindPick) { return undefined; }

    const hostType = await vscode.window.showQuickPick(
        ['codeunit', 'table', 'page', 'report', 'query', 'xmlport'],
        { title: 'Custom event - host object type', ignoreFocusOut: true }
    ) as PublishedEvent['hostObjectType'] | undefined;
    if (!hostType) { return undefined; }

    const hostName = await vscode.window.showInputBox({
        title: `Custom event - ${hostType} name`,
        placeHolder: hostType === 'codeunit' ? 'e.g. Sales-Post' : 'e.g. Sales Header',
        ignoreFocusOut: true,
        validateInput: v => v.trim() ? null : 'Object name is required.'
    });
    if (!hostName) { return undefined; }

    const hostId = await vscode.window.showInputBox({
        title: 'Custom event - host object id (optional, press Enter to skip)',
        placeHolder: 'e.g. 80',
        ignoreFocusOut: true
    });
    if (hostId === undefined) { return undefined; }

    const eventName = await vscode.window.showInputBox({
        title: 'Custom event - event procedure name',
        placeHolder: 'e.g. OnBeforePostSalesDoc',
        ignoreFocusOut: true,
        validateInput: v => v.trim() ? null : 'Event name is required.'
    });
    if (!eventName) { return undefined; }

    const params = await vscode.window.showInputBox({
        title: 'Custom event - parameter list (between the parentheses)',
        placeHolder: 'e.g. var SalesHeader: Record "Sales Header"; CommitIsSuppressed: Boolean',
        value: '',
        ignoreFocusOut: true
    });
    if (params === undefined) { return undefined; }

    return {
        hostObjectType: hostType,
        hostObjectId: parseInt(hostId.trim(), 10) || 0,
        hostObjectName: hostName.trim(),
        kind: kindPick.value,
        name: eventName.trim(),
        parametersText: params.trim(),
        parameters: params.trim()
            ? params.split(';').map(part => {
                const t = part.trim();
                const isVar = /^var\s+/i.test(t);
                return { declaration: t.replace(/^(var|temporary)\s+/i, '').trim(), isVar };
            }).filter(p => p.declaration.length > 0)
            : [],
        uri: vscode.Uri.parse('untitled:manual'),
        line: 0
    };
}

function iconFor(kind: EventKind): string {
    switch (kind) {
        case 'IntegrationEvent': return 'plug';
        case 'BusinessEvent':    return 'briefcase';
        case 'InternalEvent':    return 'lock';
        default: return 'symbol-event';
    }
}

/** Trim long intents into a one-line comment for the subscriber. */
function shortPurpose(intent: string): string {
    const collapsed = intent.replace(/\s+/g, ' ').trim();
    return collapsed.length > 90 ? collapsed.slice(0, 87) + '...' : collapsed;
}
