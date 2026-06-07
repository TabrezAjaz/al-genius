/**
 * Dead Subscriber Detection orchestrator.
 *
 * UX flow:
 *   1. Make sure the event index is loaded (workspace + packages cache).
 *   2. Scan workspace for [EventSubscriber] procedures.
 *   3. Cross-reference; list the dead ones in a QuickPick.
 *   4. On selection: open the file at the offending line, then offer
 *      "Show AI fix suggestion" with confidence + reason.
 *   5. If the user accepts, build a replacement subscriber snippet and
 *      route through the Replace path of applyCodeAsAlFile (conflict
 *      detection auto-rewrites the existing member).
 *
 * AI is layered ON TOP of indexing - if the LLM is unavailable / times
 * out, the user still gets the fuzzy-ranked candidate list to pick from
 * by hand.
 */

import * as vscode from 'vscode';
import { OllamaClient } from '../ollama/ollamaClient';
import { EditSession } from '../editTracker';
import { applyCodeAsAlFile } from '../alFileCreator';
import { scanWorkspaceSubscribers, SubscriberRef } from './subscriberScanner';
import { detectDeadSubscribers, DeadSubscriber } from './deadDetector';
import { suggestReplacement } from './deadSuggester';
import { getEventIndex } from './eventOrchestrator';
import { buildSubscriberSnippet } from './subscriberBuilder';
import { PublishedEvent } from './eventTypes';

export async function runDetectDeadSubscribers(
    context: vscode.ExtensionContext,
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    const index = getEventIndex();

    // 1. Hydrate event index if empty.
    if (index.size() === 0) {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'AL Genius: Loading event index...',
            cancellable: false
        }, () => index.ensureLoaded(context));
    }
    if (index.packageSize() === 0) {
        const ask = await vscode.window.showInformationMessage(
            'AL Genius: Detection works best with .alpackages indexed (base-app + dependency events). Index now?',
            'Index now',
            'Skip (workspace-only)'
        );
        if (ask === 'Index now') {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'AL Genius: Indexing .alpackages symbols...',
                cancellable: false
            }, p => index.rebuildPackages(context, p));
        }
    }

    // 2. Scan workspace subscribers.
    const subscribers = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'AL Genius: Scanning workspace subscribers...',
        cancellable: false
    }, () => scanWorkspaceSubscribers());

    if (subscribers.length === 0) {
        vscode.window.showInformationMessage('AL Genius: No [EventSubscriber] procedures found in the workspace.');
        return;
    }

    // 3. Detect dead ones.
    const dead = detectDeadSubscribers(subscribers, index.all(), { maxCandidates: 5 });
    if (dead.length === 0) {
        vscode.window.showInformationMessage(
            `AL Genius: All ${subscribers.length} subscriber${subscribers.length === 1 ? '' : 's'} look healthy. No dead targets found.`
        );
        return;
    }

    // 4. Show in a QuickPick.
    interface DeadItem extends vscode.QuickPickItem { dead: DeadSubscriber; }
    const items: DeadItem[] = dead.map(d => ({
        label: `$(error) ${d.subscriber.targetEventName}`,
        description: `${d.subscriber.targetObjectType} "${d.subscriber.targetObjectName}" | ${vscode.workspace.asRelativePath(d.subscriber.uri)}:${d.subscriber.line + 1}`,
        detail: d.candidates.length > 0
            ? `${d.candidates.length} possible replacement${d.candidates.length === 1 ? '' : 's'} - top: "${d.candidates[0].name}"`
            : 'No close match found - may need manual investigation',
        dead: d
    }));

    const pick = await vscode.window.showQuickPick(items, {
        title: `AL Genius: ${dead.length} dead subscriber${dead.length === 1 ? '' : 's'} found`,
        placeHolder: 'Pick a dead subscriber to investigate or fix',
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true
    });
    if (!pick) { return; }

    // 5. Jump to the source and offer a fix.
    await openAtSubscriber(pick.dead.subscriber);

    // Offer the next action.
    const action = await vscode.window.showInformationMessage(
        `Dead: ${pick.dead.subscriber.targetEventName} on ${pick.dead.subscriber.targetObjectType} "${pick.dead.subscriber.targetObjectName}".`,
        { modal: false },
        'Show AI fix suggestion',
        'Pick a candidate manually',
        'Skip'
    );
    if (action === 'Pick a candidate manually') {
        await manuallyPickAndFix(pick.dead, editSession);
    } else if (action === 'Show AI fix suggestion') {
        await suggestAndOfferFix(pick.dead, client, editSession);
    }
}

/** Open the file containing the subscriber and select the attribute line. */
async function openAtSubscriber(s: SubscriberRef): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(s.uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const start = doc.positionAt(s.attributeOffset);
    const end = doc.positionAt(s.headerEndOffset);
    editor.selection = new vscode.Selection(start, end);
    editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

/**
 * Ask the AI to pick the best replacement candidate, show it to the user
 * with confidence + reason, then offer to apply the fix.
 */
async function suggestAndOfferFix(
    d: DeadSubscriber,
    client: OllamaClient,
    editSession: EditSession
): Promise<void> {
    if (d.candidates.length === 0) {
        vscode.window.showWarningMessage('AL Genius: No candidate events were close enough for an AI suggestion. Try indexing .alpackages or fixing manually.');
        return;
    }
    const suggestion = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'AL Genius: Asking AI for the best replacement...',
        cancellable: false
    }, () => suggestReplacement(client, d.subscriber, d.candidates));

    if (!suggestion || suggestion.candidateIndex < 0) {
        vscode.window.showInformationMessage(
            `AL Genius: AI was not confident. ${suggestion?.reason ?? 'Try picking a candidate manually.'}`,
            'Pick a candidate manually'
        ).then(act => {
            if (act === 'Pick a candidate manually') { manuallyPickAndFix(d, editSession); }
        });
        return;
    }
    const chosen = d.candidates[suggestion.candidateIndex];
    const confidenceIcon = suggestion.confidence === 'high' ? '✓' : suggestion.confidence === 'medium' ? '~' : '?';
    const decision = await vscode.window.showInformationMessage(
        `AL Genius suggests "${chosen.name}" on ${chosen.hostObjectType} "${chosen.hostObjectName}".`,
        { modal: true, detail: `Confidence (${confidenceIcon} ${suggestion.confidence}): ${suggestion.reason}\n\nReplace the dead subscriber attribute + signature with this event?` },
        'Apply fix',
        'Pick another'
    );
    if (decision === 'Apply fix') {
        await applyFix(d.subscriber, chosen, editSession);
    } else if (decision === 'Pick another') {
        await manuallyPickAndFix(d, editSession);
    }
}

/** Let the user choose a candidate themselves when AI is unsure or wrong. */
async function manuallyPickAndFix(d: DeadSubscriber, editSession: EditSession): Promise<void> {
    interface CandItem extends vscode.QuickPickItem { event: PublishedEvent; }
    const items: CandItem[] = d.candidates.map(c => ({
        label: `$(symbol-event) ${c.name}`,
        description: `${c.kind} | ${c.hostObjectType} "${c.hostObjectName}"`,
        detail: c.parametersText ? `(${c.parametersText})` : '(no parameters)',
        event: c
    }));
    if (items.length === 0) {
        vscode.window.showInformationMessage('AL Genius: No candidates were close enough. Try indexing .alpackages or fix manually.');
        return;
    }
    const pick = await vscode.window.showQuickPick(items, {
        title: `Pick the replacement event for "${d.subscriber.targetEventName}"`,
        placeHolder: 'Choose the candidate you want to switch to',
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true
    });
    if (!pick) { return; }
    await applyFix(d.subscriber, pick.event, editSession);
}

/**
 * Build a fresh subscriber snippet targeting the chosen replacement event
 * and route it through the existing Apply pipeline. The conflict-detection
 * step will offer to Replace the existing dead subscriber by name (same
 * handler name) so the user only has to confirm Replace.
 */
async function applyFix(
    s: SubscriberRef,
    chosen: PublishedEvent,
    editSession: EditSession
): Promise<void> {
    const snippet = buildSubscriberSnippet({
        event: chosen,
        handlerName: s.handlerName,
        body: '// TODO: review body - subscriber was repaired by AL Genius',
        purposeComment: `Repaired dead subscriber (was ${s.targetEventName} on ${s.targetObjectName})`
    });
    // Make sure the file containing the dead subscriber is the active editor
    // so cross-file mode picks it without re-prompting.
    try {
        const doc = await vscode.workspace.openTextDocument(s.uri);
        await vscode.window.showTextDocument(doc, { preview: false });
    } catch { /* fall through to cross-file picker */ }

    await applyCodeAsAlFile(snippet, editSession);
}
