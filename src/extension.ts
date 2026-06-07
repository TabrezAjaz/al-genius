import * as vscode from 'vscode';
import { OllamaClient } from './ollama/ollamaClient';
import { ALGeniusChatProvider } from './webview/chatPanel';
import { generateALObject } from './commands/generateObject';
import { reviewALCode } from './commands/reviewCode';
import { reviewProject, reviewChanges } from './commands/projectReview';
import { diagnoseSymbolPackages } from './commands/diagnoseSymbols';
import { explainALCode } from './commands/explainCode';
import { fixALError } from './commands/fixError';
import { generateALTest } from './commands/generateTest';
import { generateDocComments } from './commands/generateDocs';
import { translateToAL } from './commands/translateToAL';
import { EditSession, showPendingEditsPicker } from './editTracker';
import { AlGeniusCodeLensProvider } from './editCodeLens';
import { PreviewContentProvider, bindPreviewProvider, PREVIEW_SCHEME } from './diffPreview';
import { ChatStorage, relativeTime } from './chatStorage';
import { runTableWizard } from './wizards/tableWizard';
import { runTableFormWizard } from './wizards/tableFormWebview';
import { runCodeunitWizard } from './wizards/codeunitWizard';
import { runCodeunitFormWizard } from './wizards/codeunitFormWebview';
import { runPageWizard } from './wizards/pageWizard';
import { runPageFormWizard } from './wizards/pageFormWebview';
import { runSolutionBuilder } from './solution/solutionOrchestrator';
import { runSubscribeToEvent, runSubscribeToEventForm, runRefreshEventIndex } from './events/eventOrchestrator';
import { runDetectDeadSubscribers } from './events/deadOrchestrator';
import { runCleanupActiveFile } from './cleanup/cleanupOrchestrator';
import { runAutoFixWorkspace } from './autofix/autoFixOrchestrator';
import { AutoFixCodeActionProvider, registerAutoFixCommands } from './autofix/codeActionProvider';
import { initSecrets } from './llm/secretsStore';
import { LlmManager } from './llm/llmRegistry';
import { pickModel, configureCloudKeys, addCustomEndpointFlow, removeCustomEndpoint } from './llm/modelPicker';

let statusBarItem: vscode.StatusBarItem;

const OLLAMA_INSTALL_COMMAND = 'irm https://ollama.com/install.ps1 | iex';

export function activate(context: vscode.ExtensionContext) {
    // Initialise SecretStorage and the LLM manager BEFORE anything else
    // so chat / commands can use whichever cloud-or-local provider the
    // user has selected. Falls back to the workspace-configured Ollama
    // model when no selection is persisted yet.
    initSecrets(context);
    const llmManager = LlmManager.getInstance(context);

    const ollamaClient = new OllamaClient();

    // Preload the active Ollama model into VRAM so the first chat turn
    // doesn't pay the cold-start cost (often 5-20s for big models).
    // User can disable via `alGenius.preloadOnActivate`.
    if (vscode.workspace.getConfiguration('alGenius').get<boolean>('preloadOnActivate', true)) {
        ollamaClient.preload();
    }

    // Edit session tracks every insertion AL Genius makes so the user can
    // Keep / Undo individual files or all of them at once.
    const editSession = new EditSession();
    context.subscriptions.push({ dispose: () => editSession.dispose() });

    // Inline Keep / Undo CodeLens above every pending edit (Copilot-style).
    const codeLensProvider = new AlGeniusCodeLensProvider(editSession);
    context.subscriptions.push(codeLensProvider);
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider(
            [{ language: 'al' }, { pattern: '**/*.al' }],
            codeLensProvider
        )
    );

    // Diff preview provider - serves synthesised "proposed" file content
    // under the algenius-preview: URI scheme so the Apply flow can show a
    // VS Code diff editor before touching the user's files.
    const previewProvider = new PreviewContentProvider();
    bindPreviewProvider(previewProvider);
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, previewProvider)
    );

    // Persistent chat history (cross-workspace, capped at 50 sessions).
    const chatStorage = new ChatStorage(context);

    // Register Chat Webview Provider
    const chatProvider = new ALGeniusChatProvider(context.extensionUri, editSession, chatStorage, llmManager, context.workspaceState);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            ALGeniusChatProvider.viewType,
            chatProvider,
            { webviewOptions: { retainContextWhenHidden: true } }
        )
    );

    // Register Commands
    context.subscriptions.push(
        vscode.commands.registerCommand('alGenius.openChat', () => {
            vscode.commands.executeCommand('alGenius.chatView.focus');
        }),

        // GitHub-Copilot-style: open the chat as a right-side editor tab
        // so it doesn't crowd the activity bar / File Explorer. Tab can be
        // dragged to any editor group; second invocation just reveals the
        // existing tab instead of opening a duplicate.
        vscode.commands.registerCommand('alGenius.openChatInEditor', () => {
            chatProvider.openInEditor();
        }),

        // Model + API-key + custom-endpoint commands (Phase 1: model
        // picker). Implementations live in src/llm/modelPicker.ts.
        vscode.commands.registerCommand('alGenius.selectModel', async () => {
            await pickModel(llmManager);
            chatProvider.refreshToolbar();
        }),
        vscode.commands.registerCommand('alGenius.configureCloudModels', async () => {
            await configureCloudKeys();
        }),
        vscode.commands.registerCommand('alGenius.addCustomEndpoint', async () => {
            await addCustomEndpointFlow(llmManager);
            chatProvider.refreshToolbar();
        }),
        vscode.commands.registerCommand('alGenius.removeCustomEndpoint', async () => {
            await removeCustomEndpoint(llmManager);
            chatProvider.refreshToolbar();
        }),

        vscode.commands.registerCommand('alGenius.generateObject', () => {
            generateALObject(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.reviewCode', () => {
            reviewALCode(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.reviewProject', () => {
            reviewProject(llmManager);
        }),

        vscode.commands.registerCommand('alGenius.reviewChanges', () => {
            reviewChanges(llmManager);
        }),

        vscode.commands.registerCommand('alGenius.diagnoseSymbols', () => {
            diagnoseSymbolPackages();
        }),

        vscode.commands.registerCommand('alGenius.explainCode', () => {
            explainALCode(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.fixError', () => {
            fixALError(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.generateTest', () => {
            generateALTest(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.generateDocComments', () => {
            generateDocComments(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.translateToAL', () => {
            translateToAL(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.checkOllamaStatus', async () => {
            await checkOllamaConnection(ollamaClient);
        }),

        vscode.commands.registerCommand('alGenius.viewPendingEdits', async () => {
            await showPendingEditsPicker(editSession);
        }),

        // Used by the Apply fallback path when the chat snippet is neither a
        // full AL object nor a recognised fragment. Lets the user drop the
        // text wherever their cursor currently is.
        vscode.commands.registerCommand('alGenius.insertAtCursor', async (code: string) => {
            const editor = vscode.window.activeTextEditor;
            if (!editor || typeof code !== 'string') {
                vscode.window.showWarningMessage('AL Genius: Open a file and place the cursor where the code should go.');
                return;
            }
            await editor.edit(b => b.insert(editor.selection.active, code));
        }),

        vscode.commands.registerCommand('alGenius.keepAllEdits', () => {
            const count = editSession.fileCount();
            if (count === 0) {
                vscode.window.showInformationMessage('AL Genius: No pending edits to keep.');
                return;
            }
            editSession.keepAll();
            vscode.window.showInformationMessage(`AL Genius: Kept changes in ${count} file${count > 1 ? 's' : ''}.`);
        }),

        vscode.commands.registerCommand('alGenius.undoAllEdits', async () => {
            const count = editSession.fileCount();
            if (count === 0) {
                vscode.window.showInformationMessage('AL Genius: No pending edits to undo.');
                return;
            }
            await editSession.undoAll();
            vscode.window.showInformationMessage(`AL Genius: Reverted changes in ${count} file${count > 1 ? 's' : ''}.`);
        }),

        // Per-edit commands invoked by the inline Keep / Undo CodeLens.
        vscode.commands.registerCommand('alGenius.keepThisEdit', (id: string) => {
            if (typeof id !== 'string') { return; }
            editSession.keepEdit(id);
        }),

        vscode.commands.registerCommand('alGenius.undoThisEdit', async (id: string) => {
            if (typeof id !== 'string') { return; }
            await editSession.undoEdit(id);
        }),

        vscode.commands.registerCommand('alGenius.newChat', () => {
            chatProvider.newChat();
            vscode.commands.executeCommand('alGenius.chatView.focus');
        }),

        vscode.commands.registerCommand('alGenius.openChatHistory', async () => {
            await openChatHistoryPicker(chatStorage, chatProvider);
        }),

        vscode.commands.registerCommand('alGenius.clearChatHistory', async () => {
            const sessions = chatStorage.list();
            if (sessions.length === 0) {
                vscode.window.showInformationMessage('AL Genius: No saved chats to clear.');
                return;
            }
            const choice = await vscode.window.showWarningMessage(
                `Delete all ${sessions.length} saved chat${sessions.length > 1 ? 's' : ''}? This cannot be undone.`,
                { modal: true },
                'Delete All'
            );
            if (choice === 'Delete All') {
                await chatStorage.clearAll();
                vscode.window.showInformationMessage('AL Genius: Cleared all saved chats.');
            }
        }),

        // Object creation wizards. Each one walks the user through a few
        // QuickPick steps to collect a precise spec, builds an LLM-ready
        // prompt, and sends it to the chat for AI generation + Apply.
        vscode.commands.registerCommand('alGenius.wizardTable', async () => {
            // Rich webview form: all fields visible at once, dynamic field rows,
            // PK toggle, per-field DataClassification + NotBlank.
            const result = await runTableFormWizard(context.extensionUri);
            if (result) { await chatProvider.submitFromWizard(result.prompt); }
        }),

        // Legacy step-by-step QuickPick flow kept as a separate command for
        // power users / scripts that prefer keyboard-only flow.
        vscode.commands.registerCommand('alGenius.wizardTableQuickPick', async () => {
            const result = await runTableWizard();
            if (result) { await chatProvider.submitFromWizard(result.prompt); }
        }),

        vscode.commands.registerCommand('alGenius.wizardCodeunit', async () => {
            // Rich webview form: ID, Name, Purpose, dynamic procedure rows,
            // SingleInstance toggle, event subscriber hints, extras.
            const result = await runCodeunitFormWizard(context.extensionUri);
            if (result) { await chatProvider.submitFromWizard(result.prompt); }
        }),

        vscode.commands.registerCommand('alGenius.wizardCodeunitQuickPick', async () => {
            const result = await runCodeunitWizard();
            if (result) { await chatProvider.submitFromWizard(result.prompt); }
        }),

        vscode.commands.registerCommand('alGenius.wizardPage', async () => {
            // Rich webview form: PageType dropdown drives section visibility,
            // workspace tables auto-complete the source-table picker, picked
            // fields render as toggle chips, common actions as multi-select chips.
            const result = await runPageFormWizard(context.extensionUri);
            if (result) { await chatProvider.submitFromWizard(result.prompt); }
        }),

        // Legacy step-by-step Page Wizard preserved for keyboard-only workflow.
        vscode.commands.registerCommand('alGenius.wizardPageQuickPick', async () => {
            const result = await runPageWizard();
            if (result) { await chatProvider.submitFromWizard(result.prompt); }
        }),

        // Solution Mode: multi-object extension builder. Asks the LLM to
        // plan a list of AL objects, lets the user review the plan, then
        // generates + applies each object using the existing pipeline.
        vscode.commands.registerCommand('alGenius.buildSolution', async () => {
            await runSolutionBuilder(ollamaClient, editSession);
        }),

        // Event Subscriber Generator: pick a published event from the
        // workspace index, describe what the subscriber should do, and
        // let the AI write the body. Beats template-only generators.
        vscode.commands.registerCommand('alGenius.subscribeToEvent', async () => {
            // Rich webview form: Kind -> ObjectType -> Object -> Event
            // -> param toggles + handler name + intent, all on one screen.
            await runSubscribeToEventForm(context, ollamaClient, editSession);
        }),

        vscode.commands.registerCommand('alGenius.subscribeToEventQuickPick', async () => {
            await runSubscribeToEvent(context, ollamaClient, editSession);
        }),

        vscode.commands.registerCommand('alGenius.refreshEventIndex', async () => {
            await runRefreshEventIndex(context);
        }),

        // Dead Subscriber Detection: cross-reference [EventSubscriber]
        // procedures with the event index, surface broken ones, and offer
        // AI-powered "Did you mean" fixes.
        vscode.commands.registerCommand('alGenius.detectDeadSubscribers', async () => {
            await runDetectDeadSubscribers(context, ollamaClient, editSession);
        }),

        // AI Code Cleanup: apply many BC best-practice fixes to the active
        // AL file in one pass (captions, ApplicationArea, DataClassification,
        // unused vars, keyword case, etc.) with diff preview before write.
        vscode.commands.registerCommand('alGenius.cleanupActiveFile', async () => {
            await runCleanupActiveFile(ollamaClient, editSession);
        }),

        // Auto-fix loop: read live AL diagnostics from the AL Language
        // Server, ask AI to repair each error, apply, wait for re-analysis,
        // repeat until clean or no progress. Closes the agent loop.
        vscode.commands.registerCommand('alGenius.autoFixWorkspace', async () => {
            await runAutoFixWorkspace(ollamaClient, editSession);
        })
    );

    // Inline lightbulb (CodeAction) Quick Fixes for every AL error -
    // shows "AL Genius: AI Fix ..." when the user presses Ctrl+. on
    // an error squiggle, calling the same single-diagnostic fix path
    // as the auto-fix loop.
    const autoFixCmds = registerAutoFixCommands(ollamaClient, editSession);
    context.subscriptions.push(...autoFixCmds);
    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider(
            [
                { language: 'al', scheme: 'file' },
                { pattern: '**/*.al', scheme: 'file' }
            ],
            new AutoFixCodeActionProvider(ollamaClient, editSession),
            { providedCodeActionKinds: AutoFixCodeActionProvider.providedCodeActionKinds }
        )
    );

    // Status Bar
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.text = '$(hubot) AL Genius';
    statusBarItem.tooltip = 'AL Genius - AI Assistant (Click to open chat in editor)';
    statusBarItem.command = 'alGenius.openChatInEditor';
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    // Check Ollama on startup (non-blocking)
    checkOllamaOnStartup(ollamaClient);

    console.log('AL Genius extension activated!');
}

async function checkOllamaOnStartup(client: OllamaClient) {
    const isAvailable = await client.isAvailable();
    if (isAvailable) {
        statusBarItem.text = '$(hubot) AL Genius';
        statusBarItem.tooltip = 'AL Genius - Connected to Ollama';

        const models = await client.listModels();
        if (models.length === 0) {
            vscode.window.showInformationMessage(
                'AL Genius: Ollama is running but no models found. Pull a model first.',
                'Pull DeepSeek Coder'
            ).then(selection => {
                if (selection === 'Pull DeepSeek Coder') {
                    const terminal = vscode.window.createTerminal('AL Genius Setup');
                    terminal.sendText('ollama pull deepseek-coder-v2');
                    terminal.show();
                }
            });
        }
    } else {
        statusBarItem.text = '$(hubot) AL Genius $(warning)';
        statusBarItem.tooltip = 'AL Genius - Ollama not connected. Click to open chat.';
    }
}

async function checkOllamaConnection(client: OllamaClient) {
    const isAvailable = await client.isAvailable();
    if (isAvailable) {
        const models = await client.listModels();
        const modelNames = models.map(m => m.name).join(', ');
        vscode.window.showInformationMessage(
            `AL Genius: Ollama connected! Available models: ${modelNames || 'None'}`
        );
        statusBarItem.text = '$(hubot) AL Genius';
        statusBarItem.tooltip = 'AL Genius - Connected to Ollama';
    } else {
        await showOllamaNotFoundMessage();
    }
}

/**
 * Shows a helpful error message when Ollama is not detected, with quick actions
 * to install it (run command in terminal, copy command, open website, open settings).
 */
async function showOllamaNotFoundMessage(): Promise<void> {
    const config = vscode.workspace.getConfiguration('alGenius');
    const endpoint = config.get<string>('ollamaEndpoint', 'http://localhost:11434');

    const runInTerminal = 'Run Install in Terminal';
    const copyCommand = 'Copy Install Command';
    const openWebsite = 'Open Website';
    const openSettings = 'Open Settings';

    const selection = await vscode.window.showErrorMessage(
        `AL Genius: Cannot connect to Ollama at ${endpoint}. ` +
        `Install with PowerShell: ${OLLAMA_INSTALL_COMMAND}`,
        { modal: false },
        runInTerminal,
        copyCommand,
        openWebsite,
        openSettings
    );

    switch (selection) {
        case runInTerminal: {
            // Always use PowerShell so the irm | iex command works (cmd.exe won't)
            const terminal = vscode.window.createTerminal({
                name: 'AL Genius - Install Ollama',
                shellPath: 'powershell.exe'
            });
            terminal.show();
            terminal.sendText(OLLAMA_INSTALL_COMMAND);
            vscode.window.showInformationMessage(
                'AL Genius: Installing Ollama. After install completes, run: ollama pull deepseek-coder-v2'
            );
            break;
        }
        case copyCommand: {
            await vscode.env.clipboard.writeText(OLLAMA_INSTALL_COMMAND);
            vscode.window.showInformationMessage(
                `AL Genius: Install command copied to clipboard. Paste it in PowerShell to install Ollama.`
            );
            break;
        }
        case openWebsite: {
            vscode.env.openExternal(vscode.Uri.parse('https://ollama.com'));
            break;
        }
        case openSettings: {
            vscode.commands.executeCommand('workbench.action.openSettings', 'alGenius');
            break;
        }
    }
}

export function deactivate() {
    if (statusBarItem) {
        statusBarItem.dispose();
    }
}

/**
 * Opens a QuickPick listing every saved chat session, newest first.
 * Per-item buttons let the user delete a session; pressing Enter loads it
 * back into the chat panel.
 */
async function openChatHistoryPicker(storage: ChatStorage, provider: ALGeniusChatProvider): Promise<void> {
    const sessions = storage.list();
    if (sessions.length === 0) {
        vscode.window.showInformationMessage('AL Genius: No saved chats yet.');
        return;
    }

    interface SessionItem extends vscode.QuickPickItem {
        sessionId: string;
    }

    const deleteBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('trash'),
        tooltip: 'Delete this chat'
    };
    const clearAllBtn: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon('clear-all'),
        tooltip: 'Delete all saved chats'
    };

    const qp = vscode.window.createQuickPick<SessionItem>();
    qp.title = `AL Genius: ${sessions.length} saved chat${sessions.length > 1 ? 's' : ''}`;
    qp.placeholder = 'Pick a chat to reopen, or click the trash icon to delete it.';
    qp.buttons = [clearAllBtn];
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;

    const refresh = () => {
        const current = storage.list();
        if (current.length === 0) {
            qp.hide();
            return;
        }
        qp.items = current.map(s => {
            const exchanges = Math.ceil(s.messages.length / 2);
            return {
                label: '$(comment-discussion) ' + (s.title || 'Untitled'),
                description: relativeTime(s.updatedAt),
                detail: `${exchanges} exchange${exchanges !== 1 ? 's' : ''} \u00B7 ${s.messages.length} message${s.messages.length !== 1 ? 's' : ''}`,
                sessionId: s.id,
                buttons: [deleteBtn]
            };
        });
        qp.title = `AL Genius: ${current.length} saved chat${current.length > 1 ? 's' : ''}`;
    };
    refresh();

    qp.onDidTriggerItemButton(async (e) => {
        if (e.button === deleteBtn) {
            await storage.delete(e.item.sessionId);
            refresh();
        }
    });

    qp.onDidTriggerButton(async (btn) => {
        if (btn === clearAllBtn) {
            const choice = await vscode.window.showWarningMessage(
                'Delete ALL saved chats? This cannot be undone.',
                { modal: true },
                'Delete All'
            );
            if (choice === 'Delete All') {
                await storage.clearAll();
                qp.hide();
            }
        }
    });

    qp.onDidAccept(async () => {
        const selected = qp.selectedItems[0];
        if (selected) {
            await provider.loadSession(selected.sessionId);
            qp.hide();
        }
    });

    qp.onDidHide(() => qp.dispose());
    qp.show();
}
