import * as vscode from 'vscode';
import { OllamaClient, OllamaChatMessage } from '../ollama/ollamaClient';
import { AL_SYSTEM_PROMPT, buildChatPrompt, ChatContext, ChatContextFile } from '../prompts/alPrompts';
import { enhanceUserPrompt, EnhancerHints } from '../prompts/promptEnhancer';
import { EditSession, computeInsertedRange } from '../editTracker';
import { applyCodeAsAlFile } from '../alFileCreator';
import { ChatStorage, ChatSession, StoredMessage, createSession, relativeTime } from '../chatStorage';
import { LlmManager } from '../llm/llmRegistry';
import { LlmMessage, LlmOptions, MissingApiKeyError } from '../llm/llmProvider';
import { BUILTIN_MODES, ChatMode, ChatModeId, getMode } from '../modes/chatModes';

const GENERAL_SYSTEM_PROMPT = 'You are a concise and helpful coding assistant. Keep routine replies short (1-3 sentences) unless the user asks for details.';

/** User-facing response length presets. Controls max tokens budget per turn. */
export type ResponseLengthId = 'fast' | 'balanced' | 'full';

interface ResponseLengthDef {
    id: ResponseLengthId;
    label: string;
    icon: string;
    description: string;
    /** Max tokens for AL requests. */
    alMaxTokens: number;
    /** Cap multiplier for non-AL requests on top of dynamic detection. */
    nonAlCap: number;
}

const RESPONSE_LENGTHS: ResponseLengthDef[] = [
    { id: 'fast',     label: 'Fast',     icon: '\u26A1',           description: 'Short, snappy replies (lowest latency)',           alMaxTokens: 512,  nonAlCap: 256 },
    { id: 'balanced', label: 'Balanced', icon: '\u2696\uFE0F',    description: 'Reasonable detail with good speed (default)',     alMaxTokens: 1024, nonAlCap: 1200 },
    { id: 'full',     label: 'Full',     icon: '\uD83D\uDCDA',    description: 'Maximum detail; longer waits',                     alMaxTokens: 4096, nonAlCap: 4096 }
];

export class ALGeniusChatProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'alGenius.chatView';
    private webviewView?: vscode.WebviewView;
    /** Standalone editor-area chat panel (opened on the right via the
     *  `alGenius.openChatInEditor` command). When present, posts and
     *  reveals route to this panel instead of the sidebar view, giving
     *  the user a GitHub-Copilot-style right-side chat tab. */
    private editorPanel?: vscode.WebviewPanel;
    private ollamaClient: OllamaClient;
    private session: ChatSession = createSession();
    private pendingEnhanced?: string;
    private attachedFiles: vscode.Uri[] = [];
    private includeActiveFile: boolean = false;
    private enhancePromptsOverride: boolean | undefined;
    private activeEditorListener?: vscode.Disposable;
    private panelActiveEditorListener?: vscode.Disposable;
    /** Currently-selected chat mode (Agent / Ask / Plan). Persisted in workspaceState. */
    private modeId: ChatModeId;
    /** Active response length preset; persisted in workspaceState. */
    private responseLengthId: ResponseLengthId;
    /** AbortController for the currently in-flight LLM stream request.
     *  Calling abort() destroys the underlying HTTP connection immediately. */
    private activeAbortController?: AbortController;

    /** The webview currently driving the UI. The editor panel wins over the
     *  sidebar view so that when both are open, broadcasts hit the surface
     *  the user actually opened most recently. */
    private get currentWebview(): vscode.Webview | undefined {
        return this.editorPanel?.webview ?? this.webviewView?.webview;
    }

    /** Reveal the chat surface the user is using. Prefers the editor panel
     *  (right-side tab) when it exists; otherwise focuses the sidebar view. */
    private async revealCurrentSurface(): Promise<void> {
        if (this.editorPanel) {
            this.editorPanel.reveal(this.editorPanel.viewColumn ?? vscode.ViewColumn.Beside, false);
            return;
        }
        await vscode.commands.executeCommand('alGenius.chatView.focus');
    }

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly editSession: EditSession,
        private readonly storage: ChatStorage,
        private readonly llm: LlmManager,
        private readonly workspaceState: vscode.Memento
    ) {
        this.ollamaClient = new OllamaClient();
        this.modeId = (this.workspaceState.get<ChatModeId>('alGenius.chat.modeId') ?? 'agent');
        this.responseLengthId = (this.workspaceState.get<ResponseLengthId>('alGenius.chat.responseLengthId') ?? 'balanced');
    }

    /** Currently-active chat mode (Agent / Ask / Plan). */
    private get mode(): ChatMode {
        return getMode(this.modeId);
    }

    /** Persist the mode and re-broadcast it to the UI. */
    private async setMode(id: ChatModeId): Promise<void> {
        this.modeId = id;
        await this.workspaceState.update('alGenius.chat.modeId', id);
        this.sendModeState();
    }

    /** Starts a fresh chat session, replacing any in-memory state. The
     *  previous session is already on disk (auto-saved after each turn). */
    public newChat(): void {
        this.session = createSession();
        this.pendingEnhanced = undefined;
        this.currentWebview?.postMessage({ type: 'sessionReplaced', session: this.toUiSession() });
    }

    /** Re-broadcast the current mode + model to the toolbar. Called from
     *  extension.ts after the model picker / custom-endpoint commands. */
    public refreshToolbar(): void {
        this.sendModeState();
        this.sendModelState();
        this.sendResponseLengthState();
    }

    /** Loads a saved session by ID and replays its messages into the panel. */
    public async loadSession(id: string): Promise<void> {
        const found = this.storage.get(id);
        if (!found) {
            vscode.window.showWarningMessage('AL Genius: Saved chat not found.');
            return;
        }
        this.session = found;
        this.pendingEnhanced = undefined;
        this.currentWebview?.postMessage({ type: 'sessionReplaced', session: this.toUiSession() });
        await this.revealCurrentSurface();
    }

    /** Programmatic submit - used by wizards to send a generated prompt as
     *  if the user had typed it. We bypass the enhancer (the wizard already
     *  produces a precise prompt) by temporarily forcing the override off,
     *  run the message, then restore the previous flag. */
    public async submitFromWizard(prompt: string): Promise<void> {
        if (!prompt || !prompt.trim()) { return; }
        // Make sure the chat surface (editor panel or sidebar) is visible.
        await this.revealCurrentSurface();

        // Echo the prompt to the UI so the user sees what was sent.
        this.currentWebview?.postMessage({ type: 'wizardSubmit', prompt });

        const prevOverride = this.enhancePromptsOverride;
        this.enhancePromptsOverride = false;
        try {
            await this.handleUserMessage(prompt);
        } finally {
            this.enhancePromptsOverride = prevOverride;
            this.sendEnhanceState();
        }
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ) {
        this.webviewView = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.extensionUri]
        };

        webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

        // Track active editor so chips can show / update the active file
        this.activeEditorListener?.dispose();
        this.activeEditorListener = vscode.window.onDidChangeActiveTextEditor(() => this.sendActiveFileInfo());
        webviewView.onDidDispose(() => this.activeEditorListener?.dispose());

        webviewView.webview.onDidReceiveMessage((data) => this.handleWebviewMessage(data));
    }

    /**
     * Open the chat as a standalone editor-area tab (right side by default).
     * Mirrors the GitHub Copilot Chat experience: the tab can be dragged to
     * any editor group, kept open beside code, or split off. Reuses the same
     * HTML and message handler as the sidebar view, so the session state and
     * UI stay identical regardless of which surface the user picks.
     *
     * Calling this while a panel already exists just reveals the existing tab.
     */
    public openInEditor(viewColumn: vscode.ViewColumn = vscode.ViewColumn.Beside): vscode.WebviewPanel {
        if (this.editorPanel) {
            this.editorPanel.reveal(viewColumn, false);
            return this.editorPanel;
        }        const panel = vscode.window.createWebviewPanel(
            'alGenius.chatEditor',
            'AL Genius Chat',
            { viewColumn, preserveFocus: false },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [this.extensionUri]
            }
        );

        panel.webview.html = this.getHtmlForWebview(panel.webview);
        this.editorPanel = panel;

        // Active-editor tracking is per-panel so we never leak listeners
        // when the user closes the tab.
        this.panelActiveEditorListener?.dispose();
        this.panelActiveEditorListener = vscode.window.onDidChangeActiveTextEditor(() => this.sendActiveFileInfo());

        panel.onDidDispose(() => {
            this.panelActiveEditorListener?.dispose();
            this.panelActiveEditorListener = undefined;
            if (this.editorPanel === panel) {
                this.editorPanel = undefined;
            }
        });

        panel.webview.onDidReceiveMessage((data) => this.handleWebviewMessage(data));
        return panel;
    }

    /**
     * Shared message handler for both the sidebar `WebviewView` and the
     * editor-area `WebviewPanel`. Keeps the chat behaviour identical no
     * matter which surface the user is currently looking at.
     */
    private async handleWebviewMessage(data: any): Promise<void> {
        switch (data.type) {
            case 'ready':
                this.sendActiveFileInfo();
                this.sendAttachmentsList();
                this.sendIncludeActiveFile();
                this.sendEnhanceState();
                this.sendModeState();
                this.sendModelState();
                this.sendResponseLengthState();
                this.currentWebview?.postMessage({
                    type: 'sessionReplaced',
                    session: this.toUiSession()
                });
                break;
            case 'sendMessage':
                await this.handleUserMessage(data.message);
                break;
            case 'stopResponse':
                // Abort the in-flight HTTP request immediately and tell
                // the UI to re-enable the Send button right away - do NOT
                // wait for the async streaming loop to notice a flag.
                if (this.activeAbortController) {
                    this.activeAbortController.abort();
                    this.activeAbortController = undefined;
                }
                this.currentWebview?.postMessage({ type: 'endResponse', stopped: true });
                break;
            case 'newChat':
                this.newChat();
                break;
            case 'openHistory':
                vscode.commands.executeCommand('alGenius.openChatHistory');
                break;
            case 'insertCode':
                this.insertCodeToEditor(data.code);
                break;
            case 'applyCode':
                // Agent mode: parse the AL object header from the code
                // block and auto-create the corresponding .al file.
                await applyCodeAsAlFile(data.code, this.editSession);
                break;
            case 'applyAll':
                if (Array.isArray(data.codes) && data.codes.length > 0) {
                    await this.handleApplyAll(data.codes);
                }
                break;
            case 'launchWizard':
                // Wizards live in the extension host (proper InputBoxes
                // and QuickPicks). We route by name to the right command.
                if (data.wizard === 'table') {
                    await vscode.commands.executeCommand('alGenius.wizardTable');
                } else if (data.wizard === 'codeunit') {
                    await vscode.commands.executeCommand('alGenius.wizardCodeunit');
                } else if (data.wizard === 'page') {
                    await vscode.commands.executeCommand('alGenius.wizardPage');
                } else if (data.wizard === 'solution') {
                    await vscode.commands.executeCommand('alGenius.buildSolution');
                } else if (data.wizard === 'subscribe') {
                    await vscode.commands.executeCommand('alGenius.subscribeToEvent');
                } else if (data.wizard === 'dead') {
                    await vscode.commands.executeCommand('alGenius.detectDeadSubscribers');
                } else if (data.wizard === 'cleanup') {
                    await vscode.commands.executeCommand('alGenius.cleanupActiveFile');
                } else if (data.wizard === 'autofix') {
                    await vscode.commands.executeCommand('alGenius.autoFixWorkspace');
                } else if (data.wizard === 'reviewproject') {
                    await vscode.commands.executeCommand('alGenius.reviewProject');
                } else if (data.wizard === 'reviewchanges') {
                    await vscode.commands.executeCommand('alGenius.reviewChanges');
                }
                break;
            case 'copyCode':
                await vscode.env.clipboard.writeText(data.code);
                vscode.window.showInformationMessage('Code copied to clipboard!');
                break;
            case 'pickAttachment':
                await this.pickAttachment();
                break;
            case 'removeAttachment':
                this.attachedFiles = this.attachedFiles.filter(u => u.toString() !== data.uri);
                this.sendAttachmentsList();
                break;
            case 'setIncludeActiveFile':
                this.includeActiveFile = !!data.value;
                this.sendIncludeActiveFile();
                break;
            case 'setEnhancePrompts':
                this.enhancePromptsOverride = !!data.value;
                this.sendEnhanceState();
                break;
            case 'openInEditor':
                // User clicked the "Open in Editor" button inside the
                // sidebar view: pop the chat out into a right-side tab.
                // Call directly for reliability (avoids command registration
                // timing/activation edge cases).
                try {
                    this.openInEditor(vscode.ViewColumn.Beside);
                } catch {
                    // Fallback to command execution as a secondary path.
                    await vscode.commands.executeCommand('alGenius.openChatInEditor');
                }
                break;
            case 'pickMode':
                // Open a QuickPick of Agent / Ask / Plan modes.
                await this.showModePicker();
                break;
            case 'setMode':
                if (typeof data.modeId === 'string') {
                    await this.setMode(data.modeId as ChatModeId);
                }
                break;
            case 'pickResponseLength':
                // Open a QuickPick of Fast / Balanced / Full presets.
                await this.showResponseLengthPicker();
                break;
            case 'setResponseLength':
                if (typeof data.responseLengthId === 'string') {
                    await this.setResponseLength(data.responseLengthId as ResponseLengthId);
                }
                break;
            case 'pickTool':
                // Open a categorised QuickPick of every AL Genius action.
                await this.showToolsPicker();
                break;
            case 'pickModel':
                // Delegate to the central model picker command so the same
                // UI is used from the status bar and from this toolbar.
                await vscode.commands.executeCommand('alGenius.selectModel');
                this.sendModelState();
                break;
        }
    }

    /** QuickPick wrapper used by the chat toolbar's mode button. */
    private async showModePicker(): Promise<void> {
        const items = BUILTIN_MODES.map(m => ({
            label: `${m.icon} ${m.label}${m.id === this.modeId ? '  $(check)' : ''}`,
            description: m.description,
            modeId: m.id
        }));
        const picked = await vscode.window.showQuickPick(items, {
            title: 'AL Genius: Chat Mode',
            placeHolder: `Active: ${this.mode.label}`
        });
        if (picked) {
            await this.setMode(picked.modeId);
        }
    }

    /** Broadcast the active mode to the webview toolbar. */
    private sendModeState(): void {
        this.currentWebview?.postMessage({
            type: 'modeChanged',
            mode: {
                id: this.mode.id,
                label: this.mode.label,
                icon: this.mode.icon,
                description: this.mode.description,
                allowApply: this.mode.allowApply
            },
            modes: BUILTIN_MODES.map(m => ({ id: m.id, label: m.label, icon: m.icon, description: m.description }))
        });
    }

    /** Broadcast the active model to the webview toolbar. */
    private sendModelState(): void {
        const info = this.llm.getActiveInfo();
        this.currentWebview?.postMessage({
            type: 'modelChanged',
            model: {
                providerId: info.providerId,
                model: info.model,
                displayName: info.displayName,
                local: info.local
            }
        });
    }

    /** Currently-active response length preset. */
    private get responseLength(): ResponseLengthDef {
        return RESPONSE_LENGTHS.find(r => r.id === this.responseLengthId) ?? RESPONSE_LENGTHS[1];
    }

    /** Persist the response-length preset and re-broadcast to the UI. */
    private async setResponseLength(id: ResponseLengthId): Promise<void> {
        if (!RESPONSE_LENGTHS.some(r => r.id === id)) { return; }
        this.responseLengthId = id;
        await this.workspaceState.update('alGenius.chat.responseLengthId', id);
        this.sendResponseLengthState();
    }

    /** Broadcast the active response-length preset to the toolbar. */
    private sendResponseLengthState(): void {
        const active = this.responseLength;
        this.currentWebview?.postMessage({
            type: 'responseLengthChanged',
            responseLength: {
                id: active.id,
                label: active.label,
                icon: active.icon,
                description: active.description
            },
            options: RESPONSE_LENGTHS.map(r => ({ id: r.id, label: r.label, icon: r.icon, description: r.description }))
        });
    }

    /** QuickPick wrapper used by the chat toolbar's response-length button. */
    private async showResponseLengthPicker(): Promise<void> {
        const items = RESPONSE_LENGTHS.map(r => ({
            label: `${r.icon} ${r.label}${r.id === this.responseLengthId ? '  $(check)' : ''}`,
            description: r.description,
            responseLengthId: r.id
        }));
        const picked = await vscode.window.showQuickPick(items, {
            title: 'AL Genius \u2014 Response Length',
            placeHolder: 'Choose how long the AI should reply'
        });
        if (picked) {
            await this.setResponseLength(picked.responseLengthId);
        }
    }

    /**
     * QuickPick over every AL Genius action, grouped by category.
     * Opened from the toolbar's Tools button.
     */
    private async showToolsPicker(): Promise<void> {
        type ToolItem = vscode.QuickPickItem & { command?: string; quick?: string };
        const items: ToolItem[] = [
            { label: 'Object Wizards', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(table) New Table (Wizard)',     description: 'Rich form: fields, PK, DataClassification', command: 'alGenius.wizardTable' },
            { label: '$(browser) New Page (Wizard)',    description: 'PageType, source table picker, field chips', command: 'alGenius.wizardPage' },
            { label: '$(symbol-method) New Codeunit (Wizard)', description: 'Procedures, SingleInstance, event hints', command: 'alGenius.wizardCodeunit' },
            { label: '$(rocket) Build Solution from Description', description: 'Multi-object solution from a prompt', command: 'alGenius.buildSolution' },

            { label: 'Events', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(plug) Subscribe to Event (AI)', description: 'Kind \u2192 Object type \u2192 Object \u2192 Event \u2192 generate', command: 'alGenius.subscribeToEvent' },
            { label: '$(warning) Detect Dead Subscribers', description: 'Find subscribers whose target events no longer exist', command: 'alGenius.detectDeadSubscribers' },

            { label: 'AI Code Quality', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(sparkle) Clean Up This File (AI)', description: '12-category cleanup of the active file', command: 'alGenius.cleanupActiveFile' },
            { label: '$(bug) Auto-Fix AL Errors',          description: 'Loop AI fixes until diagnostics clear', command: 'alGenius.autoFixWorkspace' },

            { label: 'Code Review', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(checklist) Review Entire Project',  description: 'Project-wide structured AI review', command: 'alGenius.reviewProject' },
            { label: '$(git-pull-request) Review Recent Changes', description: 'Dirty + last 24h files', command: 'alGenius.reviewChanges' },
            { label: '$(search-view-icon) Review Active File (AI)', description: 'Review the file currently open in the editor', command: 'alGenius.reviewCode' },
            { label: '$(comment) Explain Code',             description: 'Explain selection or active file', command: 'alGenius.explainCode' },

            { label: 'Generators', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(beaker) Generate Test Codeunit',   description: 'GIVEN-WHEN-THEN test stub', command: 'alGenius.generateTest' },
            { label: '$(comment-discussion) Generate Doc Comments', description: 'XML doc-comments for procedures', command: 'alGenius.generateDocComments' },
            { label: '$(symbol-misc) Generate AL Object',  description: 'Any object from a free-text description', command: 'alGenius.generateObject' },
            { label: '$(wand) Convert Requirement to AL Code', description: 'Plain English \u2192 full AL implementation', command: 'alGenius.translateToAL' },

            { label: 'Edits & Diagnostics', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(history) Review Pending Edits',    description: 'Keep / Undo per edit', command: 'alGenius.viewPendingEdits' },
            { label: '$(database) Diagnose Symbol Packages', description: 'Inspect .alpackages indexing', command: 'alGenius.diagnoseSymbols' },
            { label: '$(plug) Check Ollama Connection',    description: 'Verify the local LLM endpoint', command: 'alGenius.checkOllamaStatus' },

            { label: 'Quick AI Asks', kind: vscode.QuickPickItemKind.Separator } as ToolItem,
            { label: '$(question) Ask: AL Best Practices', description: 'Send a curated best-practices prompt', quick: 'What are AL best practices for event subscribers?' },
            { label: '$(question) Ask: Explain Sales-Post', description: 'Send a curated explainer prompt',     quick: 'Explain the Sales-Post codeunit flow' }
        ];

        const picked = await vscode.window.showQuickPick(items, {
            title: 'AL Genius \u2014 Tools',
            placeHolder: 'Pick an action to run',
            matchOnDescription: true,
            matchOnDetail: true
        });
        if (!picked) { return; }

        if (picked.command) {
            await vscode.commands.executeCommand(picked.command);
        } else if (picked.quick) {
            // Submit as a chat message (same path the welcome quick-asks use).
            await this.handleUserMessage(picked.quick);
        }
    }

    private async pickAttachment() {
        // Find AL + project-relevant files; cap at a reasonable number for UX.
        const files = await vscode.workspace.findFiles(
            '**/*.{al,json,xlf}',
            '**/{node_modules,.alpackages,.snapshots,out,bin}/**',
            2000
        );
        if (files.length === 0) {
            vscode.window.showInformationMessage('AL Genius: No AL files found in this workspace.');
            return;
        }
        const items = files.map(uri => ({
            label: vscode.workspace.asRelativePath(uri),
            description: uri.fsPath,
            uri
        }));
        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: 'Pick file(s) to attach as context (multi-select supported)',
            canPickMany: true,
            matchOnDescription: true
        });
        if (picked && picked.length > 0) {
            for (const p of picked) {
                if (!this.attachedFiles.some(f => f.toString() === p.uri.toString())) {
                    this.attachedFiles.push(p.uri);
                }
            }
            this.sendAttachmentsList();
        }
    }

    private sendAttachmentsList() {
        this.currentWebview?.postMessage({
            type: 'attachmentsUpdated',
            attachments: this.attachedFiles.map(uri => ({
                uri: uri.toString(),
                label: vscode.workspace.asRelativePath(uri)
            }))
        });
    }

    private sendActiveFileInfo() {
        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document.uri.scheme === 'file') {
            const hasSelection = !editor.selection.isEmpty;
            this.currentWebview?.postMessage({
                type: 'activeFileChanged',
                activeFile: {
                    label: vscode.workspace.asRelativePath(editor.document.uri),
                    language: editor.document.languageId,
                    hasSelection
                }
            });
        } else {
            this.currentWebview?.postMessage({
                type: 'activeFileChanged',
                activeFile: null
            });
        }
    }

    private sendIncludeActiveFile() {
        this.currentWebview?.postMessage({
            type: 'includeActiveFileChanged',
            value: this.includeActiveFile
        });
    }

    /**
     * Returns the effective enhance-prompts flag: the in-session override
     * (set via the chat toggle) takes precedence over the workspace setting.
     */
    private isEnhanceEnabled(): boolean {
        if (this.enhancePromptsOverride !== undefined) {
            return this.enhancePromptsOverride;
        }
        return vscode.workspace.getConfiguration('alGenius').get<boolean>('enhancePrompts', false);
    }

    private sendEnhanceState() {
        this.currentWebview?.postMessage({
            type: 'enhanceStateChanged',
            enabled: this.isEnhanceEnabled()
        });
    }

    private async buildContext(): Promise<ChatContext> {
        const context: ChatContext = {};
        const maxContextChars = vscode.workspace.getConfiguration('alGenius').get<number>('contextFileMaxChars', 6000);

        const trimForPrompt = (content: string): string => {
            if (content.length <= maxContextChars) {
                return content;
            }
            return `${content.slice(0, maxContextChars)}\n\n/* ...truncated by AL Genius for performance... */`;
        };

        // Active file (only if user has not disabled it)
        if (this.includeActiveFile) {
            const editor = vscode.window.activeTextEditor;
            if (editor && editor.document.uri.scheme === 'file') {
                const useSelection = !editor.selection.isEmpty;
                const content = useSelection
                    ? editor.document.getText(editor.selection)
                    : editor.document.getText();
                context.activeFile = {
                    path: vscode.workspace.asRelativePath(editor.document.uri),
                    language: editor.document.languageId || 'al',
                    content: trimForPrompt(content),
                    isSelection: useSelection
                };
            }
        }

        // Attached files
        if (this.attachedFiles.length > 0) {
            const attached: ChatContextFile[] = [];
            for (const uri of this.attachedFiles) {
                try {
                    const doc = await vscode.workspace.openTextDocument(uri);
                    attached.push({
                        path: vscode.workspace.asRelativePath(uri),
                        language: doc.languageId || 'al',
                        content: trimForPrompt(doc.getText())
                    });
                } catch {
                    // skip unreadable files silently
                }
            }
            if (attached.length > 0) {
                context.attachedFiles = attached;
            }
        }

        return context;
    }

    private isLikelyAlRequest(message: string): boolean {
        const t = message.toLowerCase();
        // Keep this intentionally strict: broad terms like "dynamics"/"nav"
        // should NOT force the heavy AL system prompt for general Q&A.
        const codingIntentTerms = [
            'codeunit', 'pageextension', 'tableextension', 'xmlport', 'permission set',
            'eventsubscriber', 'app.json', 'trigger', 'procedure', 'rec.', 'field(',
            'dataitem', 'al extension', 'write al', 'generate al', 'compile error',
            'al0118', 'aa0137', 'code cop', 'business central al'
        ];
        return codingIntentTerms.some(term => t.includes(term));
    }

    /**
     * Dynamic token budget for non-AL chat.
     * Fast default stays small, but list/range style requests (e.g. "1 to 100")
     * get a larger cap so the model does not stop mid-output.
     * The active response-length preset acts as an upper ceiling.
     */
    private getNonAlMaxTokens(message: string, ceiling: number): number {
        const t = message.toLowerCase().trim();

        // Detect numeric range requests like:
        // "1 to 100", "from 1 to 100", "1-100", "print numbers 1..100"
        const hasRange = /\bfrom\s+\d+\s+to\s+\d+\b|\b\d+\s*(to|-|\.\.)\s*\d+\b/.test(t);
        const asksListOutput = /\b(list|print|show|give|generate|numbers?)\b/.test(t);

        let base = 256;
        if (hasRange && asksListOutput) {
            base = 1200;
        } else if (/\b(list|enumerate)\b/.test(t) && /\b\d{2,}\b/.test(t)) {
            base = 900;
        }

        // Never exceed the user-chosen ceiling.
        return Math.min(base, ceiling);
    }

    private async handleUserMessage(message: string) {
        if (!this.currentWebview) { return; }

        // Resolve the active LLM provider (Ollama / OpenAI / Anthropic /
        // custom) and the active chat mode (Agent / Ask / Plan) for THIS
        // turn. Both are re-read every turn so mid-conversation switches
        // take effect on the very next message.
        const provider = await this.llm.getProvider();
        const mode = this.mode;

        // Step 1: Optionally enhance the user's prompt before sending it to the
        // main model. The enhancer rewrites short / vague requests into precise
        // specifications, which dramatically reduces hallucinated boilerplate
        // (e.g. unused HttpClient/JSON variables).
        // Ask/Plan modes skip enhancement - the user is having a conversation,
        // not requesting code generation.
        let effectiveMessage = message;
        this.pendingEnhanced = undefined;
        const enhanceForMode = this.isEnhanceEnabled() && mode.enhancePrompts;
        if (enhanceForMode) {
            this.currentWebview.postMessage({ type: 'enhancingPrompt' });
            const editor = vscode.window.activeTextEditor;
            const hints: EnhancerHints | undefined = editor && editor.document.uri.scheme === 'file'
                ? {
                    activeFilePath: vscode.workspace.asRelativePath(editor.document.uri),
                    activeFileLanguage: editor.document.languageId,
                    hasSelection: !editor.selection.isEmpty
                }
                : undefined;
            try {
                // Prompt enhancement always uses the local Ollama client - it's
                // cheap, fast, and we don't want to bill the user's cloud quota
                // for it. Falls back gracefully when Ollama isn't running.
                const enhanced = await enhanceUserPrompt(this.ollamaClient, message, hints);
                if (enhanced && enhanced.trim() !== message.trim()) {
                    effectiveMessage = enhanced;
                    this.pendingEnhanced = enhanced;
                    this.currentWebview.postMessage({
                        type: 'promptEnhanced',
                        enhanced
                    });
                } else {
                    this.currentWebview.postMessage({ type: 'promptEnhanceSkipped' });
                }
            } catch {
                // Enhancement is best-effort; never block the user on it.
                this.currentWebview.postMessage({ type: 'promptEnhanceSkipped' });
            }
        }

        // Step 2: Push the RAW user message into the persisted session. The
        // context-wrapped prompt is sent to the model only for THIS turn, not
        // stored, so re-opened chats stay readable and future turns don't drag
        // stale file-context with them.
        const userStored: StoredMessage = { role: 'user', content: message };
        if (this.pendingEnhanced) { userStored.enhanced = this.pendingEnhanced; }
        this.session.messages.push(userStored);

        const hasExplicitContext = this.includeActiveFile || this.attachedFiles.length > 0;
        const alIntent = hasExplicitContext || this.isLikelyAlRequest(effectiveMessage);

        // Build the on-the-wire messages: prior history (raw) + current turn
        // with reference-files context wrapper applied.
        const context = alIntent ? await this.buildContext() : undefined;
        const wrappedCurrent = buildChatPrompt(effectiveMessage, context);

        // Cap history to the last 6 messages (3 turns) to prevent the context
        // window from growing unbounded across a long session.
        const MAX_HISTORY = 6;
        const historyMessages: LlmMessage[] = this.session.messages
            .slice(0, -1) // exclude the raw current turn we just pushed
            .slice(-MAX_HISTORY)
            .map(m => ({ role: m.role, content: m.content }));
        const wireMessages: LlmMessage[] = [...historyMessages, { role: 'user', content: wrappedCurrent }];

        // Combine the AL system prompt with the mode prefix (Ask/Plan add
        // strict behaviour rules on top of the base AL knowledge).
        const baseSystemPrompt = alIntent ? AL_SYSTEM_PROMPT : GENERAL_SYSTEM_PROMPT;
        const systemPrompt = mode.systemPromptPrefix
            ? `${mode.systemPromptPrefix}\n\n${baseSystemPrompt}`
            : baseSystemPrompt;

        // Per-request options driven by the user's Response Length preset:
        // - Fast: small cap (quickest)
        // - Balanced: default
        // - Full: large cap (longest detail)
        // AL requests use the alMaxTokens ceiling directly.
        // Non-AL requests use the dynamic detector capped by nonAlCap.
        const lengthPreset = this.responseLength;
        const turnOpts: LlmOptions = alIntent
            ? { contextWindow: 8192, maxTokens: lengthPreset.alMaxTokens }
            : {
                maxTokens: this.getNonAlMaxTokens(effectiveMessage, lengthPreset.nonAlCap),
                temperature: 0.2,
                contextWindow: 1024
            };

        // Create a fresh AbortController for this turn. The Stop button
        // will call .abort() which destroys the HTTP connection instantly.
        const abortController = new AbortController();
        this.activeAbortController = abortController;

        // Show typing indicator with current model+mode info so the user
        // always knows which backend is answering.
        this.currentWebview.postMessage({
            type: 'startResponse',
            meta: { model: provider.displayName, mode: mode.label }
        });

        try {
            const config = vscode.workspace.getConfiguration('alGenius');
            const useStream = config.get<boolean>('streamResponse', true);

            if (useStream) {
                let fullResponse = '';
                let stoppedByUser = false;
                try {
                    for await (const chunk of provider.chatStream(wireMessages, systemPrompt, turnOpts, abortController.signal)) {
                        // Guard: if abort fired while we were between awaits, stop now.
                        if (abortController.signal.aborted) { stoppedByUser = true; break; }
                        fullResponse += chunk;
                        this.currentWebview.postMessage({
                            type: 'streamChunk',
                            content: chunk
                        });
                    }
                } catch (streamErr: any) {
                    // req.destroy() throws an error with message 'AbortError' - treat it as user stop.
                    if (streamErr?.message === 'AbortError' || abortController.signal.aborted) {
                        stoppedByUser = true;
                    } else {
                        throw streamErr; // re-throw real errors
                    }
                }
                // Clear our controller reference (Stop button already did this if clicked).
                if (this.activeAbortController === abortController) {
                    this.activeAbortController = undefined;
                }
                if (stoppedByUser) {
                    fullResponse += '\n\n_(stopped by user)_';
                    this.currentWebview.postMessage({ type: 'streamChunk', content: '\n\n_(stopped by user)_' });
                }
                this.session.messages.push({ role: 'assistant', content: fullResponse });
                // endResponse is sent by the Stop button handler on user-abort,
                // so we only need to post it here for natural completion.
                if (!stoppedByUser) {
                    this.currentWebview.postMessage({ type: 'endResponse', stopped: false });
                }
            } else {
                const response = await provider.chat(wireMessages, systemPrompt, turnOpts);
                if (abortController.signal.aborted) {
                    // Non-stream path: suppress result if user stopped while awaiting.
                    if (this.activeAbortController === abortController) {
                        this.activeAbortController = undefined;
                    }
                    return; // endResponse already sent by stopResponse handler
                }
                this.session.messages.push({ role: 'assistant', content: response });
                this.currentWebview.postMessage({
                    type: 'fullResponse',
                    content: response
                });
            }

            // Persist the session after every completed assistant turn.
            await this.storage.save(this.session);
        } catch (error: any) {
            let errorMsg: string;
            if (error instanceof MissingApiKeyError) {
                errorMsg = `\u26A0\uFE0F ${error.message}`;
            } else if (error?.message?.includes('ECONNREFUSED') && provider.local) {
                errorMsg = '\u26A0\uFE0F Ollama is not running. Please start Ollama first:\n\n1. Install Ollama from https://ollama.com\n2. Run: `ollama serve`\n3. Pull a model: `ollama pull deepseek-coder-v2`';
            } else {
                errorMsg = `Error from ${provider.displayName}: ${error?.message ?? error}`;
            }

            this.currentWebview.postMessage({
                type: 'error',
                content: errorMsg
            });
        }
    }

    /** UI-safe projection of the current session (used to repopulate the chat
     *  container after newChat() or loadSession()). */
    private toUiSession(): { id: string; title: string; messages: StoredMessage[] } {
        return {
            id: this.session.id,
            title: this.session.title,
            messages: this.session.messages
        };
    }

    /**
     * Sequentially apply every code block in an assistant message.
     * Shown to the user as a progress notification so they know how far
     * along the batch is. Each block goes through the normal Apply
     * pipeline (classify -> create file OR insert fragment) and any
     * conflict / preview prompts still surface inline.
     */
    private async handleApplyAll(codes: string[]): Promise<void> {
        const total = codes.length;
        let success = 0;
        let cancelled = 0;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `AL Genius: Applying ${total} code blocks...`,
            cancellable: true
        }, async (progress, token) => {
            for (let i = 0; i < total; i++) {
                if (token.isCancellationRequested) {
                    cancelled = total - i;
                    break;
                }
                progress.report({
                    message: `Block ${i + 1} of ${total}`,
                    increment: 100 / total
                });
                try {
                    const result = await applyCodeAsAlFile(codes[i], this.editSession);
                    if (result) { success++; }
                } catch (err: any) {
                    vscode.window.showWarningMessage(
                        `AL Genius: Block ${i + 1} failed - ${err?.message ?? err}`
                    );
                }
            }
        });

        const summary = cancelled > 0
            ? `Applied ${success} of ${total} blocks (${cancelled} skipped due to cancellation).`
            : `Applied ${success} of ${total} blocks.`;
        const filesChanged = this.editSession.fileCount();
        const fullMsg = filesChanged > 0
            ? `${summary} ${filesChanged} file${filesChanged > 1 ? 's' : ''} pending review.`
            : summary;
        vscode.window.showInformationMessage(fullMsg, 'Review All', 'Keep All', 'Undo All').then(async action => {
            if (action === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
            else if (action === 'Keep All') { vscode.commands.executeCommand('alGenius.keepAllEdits'); }
            else if (action === 'Undo All') { vscode.commands.executeCommand('alGenius.undoAllEdits'); }
        });
    }

    private insertCodeToEditor(code: string) {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            // No active editor: open the code in a new untitled AL file.
            // This path is not tracked (nothing to undo to).
            vscode.workspace.openTextDocument({ content: code, language: 'al' }).then(doc => {
                vscode.window.showTextDocument(doc);
            });
            return;
        }

        const document = editor.document;
        const selection = editor.selection;
        const replaceRange = selection.isEmpty
            ? new vscode.Range(selection.active, selection.active)
            : new vscode.Range(selection.start, selection.end);
        const originalText = document.getText(replaceRange);
        const startPos = replaceRange.start;
        const targetUri = document.uri;

        editor.edit(editBuilder => {
            if (selection.isEmpty) {
                editBuilder.insert(selection.active, code);
            } else {
                editBuilder.replace(selection, code);
            }
        }).then(success => {
            if (!success) {
                vscode.window.showWarningMessage('AL Genius: Insert failed.');
                return;
            }
            const insertedRange = computeInsertedRange(startPos, code);
            this.editSession.addEdit({
                uri: targetUri,
                originalText,
                insertedText: code,
                insertedRange,
                timestamp: Date.now()
            });

            const fileLabel = vscode.workspace.asRelativePath(targetUri);
            const fileCount = this.editSession.fileCount();
            const summary = fileCount > 1
                ? `AL Genius: Inserted into ${fileLabel} (${fileCount} files changed).`
                : `AL Genius: Inserted into ${fileLabel}.`;

            vscode.window.showInformationMessage(summary, 'Keep', 'Undo', 'Review All').then(async action => {
                if (action === 'Keep') {
                    this.editSession.keepForFile(targetUri);
                } else if (action === 'Undo') {
                    await this.editSession.undoForFile(targetUri);
                } else if (action === 'Review All') {
                    vscode.commands.executeCommand('alGenius.viewPendingEdits');
                }
            });
        });
    }

    public postMessageToWebview(message: any) {
        this.currentWebview?.postMessage(message);
    }

    private getHtmlForWebview(_webview: vscode.Webview): string {
        return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>AL Genius Chat</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        body {
            font-family: var(--vscode-font-family);
            font-size: var(--vscode-font-size);
            color: var(--vscode-foreground);
            background-color: var(--vscode-sideBar-background);
            display: flex;
            flex-direction: column;
            height: 100vh;
            overflow: hidden;
        }

        .header {
            padding: 10px 14px;
            border-bottom: 1px solid var(--vscode-panel-border);
            display: flex;
            justify-content: space-between;
            align-items: center;
            flex-shrink: 0;
        }

        .header h3 {
            font-size: 13px;
            font-weight: 600;
            color: var(--vscode-foreground);
        }

        .header-actions {
            display: flex;
            gap: 6px;
        }

        .header-btn {
            background: none;
            border: none;
            color: var(--vscode-foreground);
            cursor: pointer;
            padding: 3px 6px;
            border-radius: 3px;
            font-size: 12px;
            opacity: 0.7;
        }

        .header-btn:hover {
            background: var(--vscode-toolbar-hoverBackground);
            opacity: 1;
        }

        .chat-container {
            flex: 1;
            overflow-y: auto;
            padding: 10px 14px;
            display: flex;
            flex-direction: column;
            gap: 12px;
        }

        .welcome-msg {
            text-align: center;
            padding: 20px 10px;
            color: var(--vscode-descriptionForeground);
            font-size: 12px;
            line-height: 1.6;
        }

        .welcome-msg h2 {
            font-size: 16px;
            color: var(--vscode-foreground);
            margin-bottom: 8px;
        }

        .quick-actions {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            margin-top: 12px;
            justify-content: center;
        }

        .quick-action {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 12px;
            padding: 4px 10px;
            font-size: 11px;
            cursor: pointer;
            transition: all 0.15s;
        }

        .quick-action:hover {
            background: var(--vscode-button-secondaryHoverBackground);
            border-color: var(--vscode-focusBorder);
        }

        .message {
            display: flex;
            flex-direction: column;
            gap: 4px;
            animation: fadeIn 0.2s ease-in;
        }

        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(4px); }
            to { opacity: 1; transform: translateY(0); }
        }

        .message-label {
            font-size: 11px;
            font-weight: 600;
            color: var(--vscode-descriptionForeground);
            text-transform: uppercase;
            letter-spacing: 0.5px;
        }

        .message-content {
            background: var(--vscode-editor-background);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 6px;
            padding: 10px 12px;
            font-size: 13px;
            line-height: 1.5;
            white-space: pre-wrap;
            word-break: break-word;
        }

        .message.user .message-content {
            background: var(--vscode-input-background);
            border-color: var(--vscode-focusBorder);
        }

        .message.assistant .message-content {
            background: var(--vscode-editor-background);
        }

        .code-block {
            position: relative;
            background: var(--vscode-textCodeBlock-background);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 4px;
            margin: 8px 0;
            overflow: hidden;
        }

        .code-block-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 4px 8px;
            background: rgba(0, 0, 0, 0.15);
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
        }

        .code-block-actions {
            display: flex;
            gap: 4px;
        }

        .code-btn {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border: none;
            padding: 2px 8px;
            border-radius: 3px;
            font-size: 11px;
            cursor: pointer;
        }

        .code-btn:hover {
            background: var(--vscode-button-secondaryHoverBackground);
        }

        .code-btn-primary {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            font-weight: 600;
        }

        .code-btn-primary:hover {
            background: var(--vscode-button-hoverBackground);
        }

        .apply-all-bar {
            display: flex;
            justify-content: flex-end;
            align-items: center;
            gap: 8px;
            margin-top: 8px;
            padding-top: 8px;
            border-top: 1px dashed var(--vscode-panel-border);
        }

        .apply-all-bar .summary {
            color: var(--vscode-descriptionForeground);
            font-size: 11px;
        }

        .apply-all-btn {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            padding: 4px 12px;
            border-radius: 3px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
        }

        .apply-all-btn:hover {
            background: var(--vscode-button-hoverBackground);
        }

        .code-block pre {
            padding: 10px;
            overflow-x: auto;
            font-family: var(--vscode-editor-font-family);
            font-size: var(--vscode-editor-font-size, 13px);
            line-height: 1.4;
            margin: 0;
        }

        .code-block pre code {
            font-family: inherit;
            white-space: pre;
        }

        .inline-code {
            background: var(--vscode-textCodeBlock-background);
            padding: 1px 5px;
            border-radius: 3px;
            font-family: var(--vscode-editor-font-family);
            font-size: 0.92em;
        }

        .typing-indicator {
            display: flex;
            gap: 4px;
            padding: 8px 12px;
        }

        .typing-indicator span {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--vscode-descriptionForeground);
            animation: bounce 1.4s infinite both;
        }

        .typing-indicator span:nth-child(2) { animation-delay: 0.16s; }
        .typing-indicator span:nth-child(3) { animation-delay: 0.32s; }

        @keyframes bounce {
            0%, 80%, 100% { transform: scale(0); }
            40% { transform: scale(1); }
        }

        .input-area {
            padding: 10px 14px;
            border-top: 1px solid var(--vscode-panel-border);
            flex-shrink: 0;
        }

        /* GitHub-Copilot-style toolbar above the input area. Holds the
           Mode picker (Agent/Ask/Plan) and Model picker (Ollama/cloud). */
        .chat-toolbar {
            display: flex;
            gap: 6px;
            align-items: center;
            padding: 6px 14px 0 14px;
            flex-shrink: 0;
            flex-wrap: wrap;
        }
        .toolbar-btn {
            background: transparent;
            color: var(--vscode-foreground);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 4px;
            padding: 3px 8px;
            font-size: 11px;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-family: var(--vscode-font-family);
            line-height: 1.5;
        }
        .toolbar-btn:hover {
            background: var(--vscode-toolbar-hoverBackground);
            border-color: var(--vscode-focusBorder);
        }
        .toolbar-btn .arrow {
            opacity: 0.6;
            font-size: 9px;
        }
        .toolbar-btn .badge {
            opacity: 0.7;
            font-size: 10px;
            margin-left: 2px;
        }
        .toolbar-btn.mode-agent { color: var(--vscode-charts-blue); }
        .toolbar-btn.mode-ask { color: var(--vscode-charts-green); }
        .toolbar-btn.mode-plan { color: var(--vscode-charts-orange); }

        .attachments-bar {
            display: flex;
            flex-wrap: wrap;
            gap: 4px;
            margin-bottom: 6px;
        }

        .chip {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 6px 2px 8px;
            border-radius: 10px;
            font-size: 11px;
            background: var(--vscode-badge-background);
            color: var(--vscode-badge-foreground);
            border: 1px solid var(--vscode-panel-border);
            max-width: 100%;
            cursor: default;
            user-select: none;
        }

        .chip-active {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border-color: var(--vscode-focusBorder);
            cursor: pointer;
        }

        .chip-inactive {
            opacity: 0.55;
            cursor: pointer;
            text-decoration: line-through;
        }

        .chip-label {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            max-width: 180px;
        }

        .chip-x {
            background: transparent;
            border: none;
            color: inherit;
            cursor: pointer;
            font-size: 14px;
            line-height: 1;
            padding: 0 2px;
            margin-left: 2px;
            opacity: 0.7;
        }

        .chip-x:hover {
            opacity: 1;
        }

        .input-wrapper {
            display: flex;
            gap: 6px;
            align-items: flex-end;
        }

        .attach-btn {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border: 1px solid var(--vscode-input-border);
            border-radius: 6px;
            padding: 0 10px;
            cursor: pointer;
            font-size: 14px;
            flex-shrink: 0;
            height: 36px;
        }

        .attach-btn:hover {
            background: var(--vscode-button-secondaryHoverBackground);
        }

        .enhance-btn {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border: 1px solid var(--vscode-input-border);
            border-radius: 6px;
            padding: 0 10px;
            cursor: pointer;
            font-size: 14px;
            flex-shrink: 0;
            height: 36px;
            transition: all 0.15s;
        }

        .enhance-btn.enhance-on {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border-color: var(--vscode-focusBorder);
        }

        .enhance-btn:hover {
            background: var(--vscode-button-secondaryHoverBackground);
        }

        .enhance-btn.enhance-on:hover {
            background: var(--vscode-button-hoverBackground);
        }

        .enhanced-note {
            margin-top: 4px;
            padding: 6px 10px;
            font-size: 11px;
            line-height: 1.5;
            color: var(--vscode-descriptionForeground);
            background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.08));
            border-left: 2px solid var(--vscode-focusBorder);
            border-radius: 0 4px 4px 0;
        }

        .enhanced-note-label {
            font-weight: 600;
            color: var(--vscode-foreground);
            opacity: 0.85;
            margin-right: 4px;
        }

        .input-wrapper textarea {
            flex: 1;
            background: var(--vscode-input-background);
            color: var(--vscode-input-foreground);
            border: 1px solid var(--vscode-input-border);
            border-radius: 6px;
            padding: 8px 10px;
            font-family: var(--vscode-font-family);
            font-size: 13px;
            resize: none;
            outline: none;
            min-height: 36px;
            max-height: 120px;
            line-height: 1.4;
        }

        .input-wrapper textarea:focus {
            border-color: var(--vscode-focusBorder);
        }

        .send-btn {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            border-radius: 6px;
            padding: 8px 12px;
            cursor: pointer;
            font-size: 13px;
            font-weight: 600;
            flex-shrink: 0;
            height: 36px;
        }

        .send-btn:hover {
            background: var(--vscode-button-hoverBackground);
        }

        .send-btn:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }

        /* Stop button replaces Send while a response is streaming. Red
           accent so it's instantly recognisable as an abort action. */
        .stop-btn {
            background: var(--vscode-errorForeground);
            color: var(--vscode-button-foreground);
            border: none;
            border-radius: 6px;
            padding: 8px 12px;
            cursor: pointer;
            font-size: 13px;
            font-weight: 600;
            flex-shrink: 0;
            height: 36px;
        }
        .stop-btn:hover { filter: brightness(1.1); }
        .stop-btn:disabled { opacity: 0.5; cursor: not-allowed; }

        .status-bar {
            padding: 4px 14px;
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            border-top: 1px solid var(--vscode-panel-border);
            text-align: center;
            flex-shrink: 0;
        }
    </style>
</head>
<body>
    <div class="header">
        <h3 id="chatTitle">AL Genius AI</h3>
        <div class="header-actions">
            <button class="header-btn" id="popoutBtn" title="Open chat in editor (right side)">&#8599; Pop Out</button>
            <button class="header-btn" id="newChatBtn" title="New chat">&#43; New</button>
            <button class="header-btn" id="historyBtn" title="Open chat history">&#128338; History</button>
        </div>
    </div>

    <div class="chat-container" id="chatContainer">
        <div class="welcome-msg" id="welcomeMsg">
            <h2>AL Genius</h2>
            <p>Your AI assistant for Business Central AL development.<br>
            Powered by local LLM via Ollama.</p>
            <div class="quick-actions">
                <button class="quick-action" data-wizard="table">✨ New Table (Wizard)</button>
                <button class="quick-action" data-wizard="page">✨ New Page (Wizard)</button>
                <button class="quick-action" data-wizard="codeunit">✨ New Codeunit (Wizard)</button>
                <button class="quick-action" data-wizard="solution">🧠 Build Solution</button>
                <button class="quick-action" data-wizard="subscribe">🔌 Subscribe to Event</button>
                <button class="quick-action" data-wizard="dead">⚠️ Detect Dead Subscribers</button>
                <button class="quick-action" data-wizard="cleanup">✨ Clean Up This File</button>
                <button class="quick-action" data-wizard="autofix">🐛 Auto-Fix AL Errors</button>
                <button class="quick-action" data-wizard="reviewproject">📋 Review Entire Project</button>
                <button class="quick-action" data-wizard="reviewchanges">🔄 Review Recent Changes</button>
                <button class="quick-action" data-quick="Explain the Sales-Post codeunit flow">Explain Code</button>
                <button class="quick-action" data-quick="What are AL best practices for event subscribers?">Best Practices</button>
                <button class="quick-action" data-quick="Generate a test codeunit for item validation">Generate Tests</button>
            </div>
        </div>
    </div>

    <div class="chat-toolbar">
        <button class="toolbar-btn mode-agent" id="modeBtn" title="Switch chat mode">
            <span id="modeIcon">&#129302;</span>
            <span id="modeLabel">Agent</span>
            <span class="arrow">&#9662;</span>
        </button>
        <button class="toolbar-btn" id="modelBtn" title="Switch AI model">
            <span id="modelLabel">Loading...</span>
            <span class="badge" id="modelBadge"></span>
            <span class="arrow">&#9662;</span>
        </button>
        <button class="toolbar-btn" id="lengthBtn" title="Response length">
            <span id="lengthIcon">&#9878;&#65039;</span>
            <span id="lengthLabel">Balanced</span>
            <span class="arrow">&#9662;</span>
        </button>
        <button class="toolbar-btn" id="toolsBtn" title="AL Genius tools (wizards, review, cleanup, ...)">
            <span>&#128736;&#65039;</span>
            <span>Tools</span>
            <span class="arrow">&#9662;</span>
        </button>
    </div>

    <div class="input-area">
        <div class="attachments-bar" id="attachmentsBar"></div>
        <div class="input-wrapper">
            <button class="attach-btn" id="attachBtn" title="Attach file as context">&#128206;</button>
            <button class="enhance-btn enhance-on" id="enhanceBtn" title="Prompt enhancement is ON (click to toggle)">&#10024;</button>
            <textarea
                id="messageInput"
                placeholder="Ask about AL code... (Shift+Enter for new line)"
                rows="1"
                autofocus
            ></textarea>
            <button class="send-btn" id="sendBtn">Send</button>
            <button class="stop-btn" id="stopBtn" style="display:none" title="Stop generating">&#9632; Stop</button>
        </div>
    </div>
    <div class="status-bar" id="statusBar">Ready</div>

    <script>
        const vscode = acquireVsCodeApi();
        const chatContainer = document.getElementById('chatContainer');
        const messageInput = document.getElementById('messageInput');
        const sendBtn = document.getElementById('sendBtn');
        const stopBtn = document.getElementById('stopBtn');
        const attachBtn = document.getElementById('attachBtn');
        const enhanceBtn = document.getElementById('enhanceBtn');
        const attachmentsBar = document.getElementById('attachmentsBar');
        const statusBar = document.getElementById('statusBar');
        const modeBtn = document.getElementById('modeBtn');
        const modeIcon = document.getElementById('modeIcon');
        const modeLabel = document.getElementById('modeLabel');
        const modelBtn = document.getElementById('modelBtn');
        const modelLabel = document.getElementById('modelLabel');
        const modelBadge = document.getElementById('modelBadge');
        const lengthBtn = document.getElementById('lengthBtn');
        const lengthIcon = document.getElementById('lengthIcon');
        const lengthLabel = document.getElementById('lengthLabel');

        // Toolbar state mirrors what the extension last sent us. Used for
        // the status-bar "Ready - using ... in ... mode" label.
        let currentModeLabel = 'Agent';
        let currentModelLabel = 'Loading...';
        let currentLengthLabel = 'Balanced';

        function readyStatusText() {
            return 'Ready \\u2014 ' + currentModelLabel + ' \\u00B7 ' + currentModeLabel + ' \\u00B7 ' + currentLengthLabel;
        }
        function refreshIdleStatus() {
            if (!isStreaming) { statusBar.textContent = readyStatusText(); }
        }

        // Mode button: open the QuickPick in the extension host.
        if (modeBtn) {
            modeBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'pickMode' });
            });
        }
        // Model button: open the model picker in the extension host.
        if (modelBtn) {
            modelBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'pickModel' });
            });
        }
        // Response length button: open the Fast/Balanced/Full picker.
        if (lengthBtn) {
            lengthBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'pickResponseLength' });
            });
        }
        // Tools button: open the categorised picker of all AL Genius actions.
        const toolsBtn = document.getElementById('toolsBtn');
        if (toolsBtn) {
            toolsBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'pickTool' });
            });
        }
        // Stop button: signal the extension to break out of the stream.
        // We also disable the button immediately so it can't be clicked
        // twice while the host wraps up the current chunk.
        if (stopBtn) {
            stopBtn.addEventListener('click', () => {
                stopBtn.disabled = true;
                statusBar.textContent = 'Stopping...';
                vscode.postMessage({ type: 'stopResponse' });
            });
        }

        function removeWelcomeIfPresent() {
            const w = document.getElementById('welcomeMsg');
            if (w && w.parentNode) { w.parentNode.removeChild(w); }
        }

        let isStreaming = false;
        let currentStreamDiv = null;
        let streamBuffer = '';
        let streamRenderScheduled = false;
        let streamLastRenderAt = 0;
        const STREAM_RENDER_INTERVAL_MS = 80;
        const AUTO_SCROLL_THRESHOLD_PX = 64;
        let stickToBottom = true;

        function isNearBottom() {
            const distance = chatContainer.scrollHeight - (chatContainer.scrollTop + chatContainer.clientHeight);
            return distance <= AUTO_SCROLL_THRESHOLD_PX;
        }

        function flushStreamRender(force) {
            if (!currentStreamDiv) { return; }
            const now = Date.now();
            if (!force && now - streamLastRenderAt < STREAM_RENDER_INTERVAL_MS) { return; }

            // Fast path while text is plain: avoid full markdown/code re-parse on every chunk.
            // As soon as code fences appear, switch to full formatter.
            if (streamBuffer.includes('\`\`\`') || streamBuffer.includes('##') || streamBuffer.includes('**')) {
                currentStreamDiv.innerHTML = formatResponse(streamBuffer);
            } else {
                currentStreamDiv.textContent = streamBuffer;
            }
            streamLastRenderAt = now;
            scrollToBottom(force);
        }

        function scheduleStreamRender() {
            if (streamRenderScheduled) { return; }
            streamRenderScheduled = true;
            setTimeout(() => {
                streamRenderScheduled = false;
                flushStreamRender(false);
            }, STREAM_RENDER_INTERVAL_MS);
        }

        // If user scrolls up while streaming, stop force-following output.
        // Auto-follow resumes once user comes near the bottom again.
        chatContainer.addEventListener('scroll', () => {
            stickToBottom = isNearBottom();
        });

        // The last "You" bubble in the chat. We keep a handle so we can attach
        // the "Enhanced:" annotation underneath it once the enhancer returns.
        let lastUserMsgDiv = null;

        // Local mirror of the extension's enhance-prompts flag. Drives the
        // button visual state. Source of truth lives on the extension side.
        let enhanceEnabled = true;

        // Stores raw code (with original newlines) for every rendered code block.
        // Keyed by the block id used in HTML. Used by Copy / Insert so we never
        // depend on the DOM textContent (which loses formatting).
        const codeBlockStore = new Map();

        // Attachment state mirrored from the extension host.
        let activeFile = null;          // { label, language, hasSelection } | null
        let includeActiveFile = false;
        let attachments = [];           // [{ uri, label }]

        messageInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
            }
        });

        messageInput.addEventListener('input', () => {
            messageInput.style.height = 'auto';
            messageInput.style.height = Math.min(messageInput.scrollHeight, 120) + 'px';
        });

        sendBtn.addEventListener('click', sendMessage);
        attachBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'pickAttachment' });
        });
        enhanceBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'setEnhancePrompts', value: !enhanceEnabled });
        });

        const newChatBtn = document.getElementById('newChatBtn');
        const historyBtn = document.getElementById('historyBtn');
        const popoutBtn = document.getElementById('popoutBtn');
        const chatTitle = document.getElementById('chatTitle');
        newChatBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'newChat' });
        });
        historyBtn.addEventListener('click', () => {
            vscode.postMessage({ type: 'openHistory' });
        });
        if (popoutBtn) {
            popoutBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'openInEditor' });
            });
        }

        function sendMessage() {
            const message = messageInput.value.trim();
            if (!message || isStreaming) { return; }

            removeWelcomeIfPresent();

            addMessage('user', message);
            messageInput.value = '';
            messageInput.style.height = 'auto';

            vscode.postMessage({ type: 'sendMessage', message: message });
        }

        function sendQuickAction(text) {
            messageInput.value = text;
            sendMessage();
        }

        function addMessage(role, content) {
            const msgDiv = document.createElement('div');
            msgDiv.className = 'message ' + role;

            const label = document.createElement('div');
            label.className = 'message-label';
            label.textContent = role === 'user' ? 'You' : 'AL Genius';

            const contentDiv = document.createElement('div');
            contentDiv.className = 'message-content';

            if (role === 'assistant') {
                contentDiv.innerHTML = formatResponse(content);
            } else {
                contentDiv.textContent = content;
            }

            msgDiv.appendChild(label);
            msgDiv.appendChild(contentDiv);
            chatContainer.appendChild(msgDiv);

            if (role === 'user') {
                lastUserMsgDiv = msgDiv;
            } else {
                attachApplyAllIfMultiple(msgDiv);
            }

            scrollToBottom();
        }

        /**
         * If an assistant message contains 2+ code blocks, append an
         * "Apply All N" footer that batches insertions in one click.
         */
        function attachApplyAllIfMultiple(msgDiv) {
            if (!msgDiv) { return; }
            // Avoid duplicates if called twice on the same message.
            const existing = msgDiv.querySelector('.apply-all-bar');
            if (existing) { existing.remove(); }

            const applyButtons = msgDiv.querySelectorAll('button[data-action="apply"][data-code-id]');
            if (applyButtons.length < 2) { return; }

            const codeIds = [];
            applyButtons.forEach(b => {
                const id = b.getAttribute('data-code-id');
                if (id) { codeIds.push(id); }
            });

            const bar = document.createElement('div');
            bar.className = 'apply-all-bar';

            const summary = document.createElement('span');
            summary.className = 'summary';
            summary.textContent = codeIds.length + ' code blocks detected';
            bar.appendChild(summary);

            const btn = document.createElement('button');
            btn.className = 'apply-all-btn';
            btn.textContent = '\u2728 Apply All ' + codeIds.length;
            btn.title = 'Apply every code block in this message in order';
            btn.addEventListener('click', () => {
                const codes = [];
                codeIds.forEach(id => {
                    const c = codeBlockStore.get(id);
                    if (typeof c === 'string') { codes.push(c); }
                });
                if (codes.length === 0) { return; }
                vscode.postMessage({ type: 'applyAll', codes: codes });
            });
            bar.appendChild(btn);

            msgDiv.appendChild(bar);
        }

        function attachEnhancedNote(text) {
            if (!lastUserMsgDiv) { return; }
            // Replace any existing note (in case enhancer ran for the same bubble more than once).
            const existing = lastUserMsgDiv.querySelector('.enhanced-note');
            if (existing) { existing.remove(); }
            const note = document.createElement('div');
            note.className = 'enhanced-note';
            const label = document.createElement('span');
            label.className = 'enhanced-note-label';
            label.textContent = '\\u2728 Enhanced:';
            const body = document.createElement('span');
            body.textContent = ' ' + text;
            note.appendChild(label);
            note.appendChild(body);
            lastUserMsgDiv.appendChild(note);
            scrollToBottom();
        }

        // Sentinel placeholders use control chars that will never appear in normal
        // model output, so they survive HTML escaping intact and can be restored
        // after markdown transformations run.
        const PLACEHOLDER_OPEN = '\\u0001';
        const PLACEHOLDER_CLOSE = '\\u0002';

        function makePlaceholder(index) {
            return PLACEHOLDER_OPEN + 'CODE' + index + PLACEHOLDER_CLOSE;
        }

        function formatResponse(text) {
            // 1. Extract code blocks FIRST, replace each with a sentinel
            //    placeholder so the rest of markdown processing cannot mangle
            //    the code (especially its newlines).
            const blocks = [];
            const codeBlockRe = /\`\`\`([A-Za-z0-9_+\\-]*)\\r?\\n?([\\s\\S]*?)\`\`\`/g;
            let withPlaceholders = text.replace(codeBlockRe, (_match, lang, code) => {
                // Preserve original code exactly; only trim a single trailing
                // newline so the closing fence does not produce a blank line.
                const cleanCode = code.replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
                const id = 'code-' + Math.random().toString(36).slice(2, 11);
                codeBlockStore.set(id, cleanCode);
                blocks.push({ id: id, lang: (lang || 'al').toLowerCase(), code: cleanCode });
                return makePlaceholder(blocks.length - 1);
            });

            // 2. Escape everything else for safe HTML insertion.
            let html = escapeHtml(withPlaceholders);

            // 3. Apply lightweight markdown transformations on the escaped text.
            //    These regexes intentionally do NOT match inside placeholders
            //    because placeholders contain only control chars + ASCII.
            html = html.replace(/\`([^\`\\n]+)\`/g, '<code class="inline-code">$1</code>');
            html = html.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<strong>$1</strong>');
            html = html.replace(/^### (.+)$/gm, '<h4 style="margin:8px 0 4px;font-size:13px;">$1</h4>');
            html = html.replace(/^## (.+)$/gm, '<h3 style="margin:10px 0 6px;font-size:14px;">$1</h3>');
            html = html.replace(/\\n/g, '<br>');

            // 4. Restore code blocks with proper HTML. Use escaped code from
            //    the original (not from the already-escaped html string) so we
            //    have full control over the inner content.
            for (let i = 0; i < blocks.length; i++) {
                const b = blocks[i];
                const placeholder = makePlaceholder(i);
                const escapedCode = escapeHtml(b.code);
                const blockHtml =
                    '<div class="code-block">' +
                        '<div class="code-block-header">' +
                            '<span>' + escapeHtml(b.lang.toUpperCase()) + '</span>' +
                            '<div class="code-block-actions">' +
                                '<button class="code-btn" data-action="copy" data-code-id="' + b.id + '">Copy</button>' +
                                '<button class="code-btn" data-action="insert" data-code-id="' + b.id + '">Insert</button>' +
                                '<button class="code-btn code-btn-primary" data-action="apply" data-code-id="' + b.id + '" title="Auto-create a new .al file from this code">✨ Apply</button>' +
                            '</div>' +
                        '</div>' +
                        '<pre><code>' + escapedCode + '</code></pre>' +
                    '</div>';
                // Replace possibly multiple <br> wrappers around the placeholder
                // so the block sits on its own line.
                html = html.split(placeholder).join(blockHtml);
            }

            return html;
        }

        function escapeHtml(text) {
            const div = document.createElement('div');
            div.textContent = text;
            return div.innerHTML;
        }

        // Delegate clicks for code block buttons so dynamically inserted blocks
        // (including those built during streaming) work without re-binding.
        chatContainer.addEventListener('click', (e) => {
            const target = e.target;
            if (!target || target.tagName !== 'BUTTON') { return; }
            const action = target.getAttribute('data-action');
            const codeId = target.getAttribute('data-code-id');
            if (!action || !codeId) { return; }
            const code = codeBlockStore.get(codeId);
            if (code === undefined) { return; }
            if (action === 'copy') {
                vscode.postMessage({ type: 'copyCode', code: code });
            } else if (action === 'insert') {
                vscode.postMessage({ type: 'insertCode', code: code });
            } else if (action === 'apply') {
                vscode.postMessage({ type: 'applyCode', code: code });
            }
        });

        function clearChat() {
            chatContainer.innerHTML = '';
            codeBlockStore.clear();
            lastUserMsgDiv = null;
            statusBar.textContent = 'Chat cleared';
        }

        /**
         * Rebuilds the chat container from a stored session: empties the view,
         * then re-renders every saved exchange. Called when the user starts a
         * New Chat or opens one from History.
         */
        function renderSession(session) {
            chatContainer.innerHTML = '';
            codeBlockStore.clear();
            lastUserMsgDiv = null;
            chatTitle.textContent = session.title && session.title !== 'New chat'
                ? 'AL Genius \\u2014 ' + session.title
                : 'AL Genius AI';

            if (!session.messages || session.messages.length === 0) {
                // Re-show the welcome screen for empty sessions.
                showWelcome();
                return;
            }
            for (const m of session.messages) {
                addMessage(m.role, m.content);
                if (m.role === 'user' && m.enhanced) {
                    attachEnhancedNote(m.enhanced);
                }
            }
        }

        function showWelcome() {
            const w = document.createElement('div');
            w.className = 'welcome-msg';
            w.id = 'welcomeMsg';
            w.innerHTML =
                '<h2>AL Genius</h2>' +
                '<p>Your AI assistant for Business Central AL development.<br>Powered by local LLM via Ollama.</p>' +
                '<div class="quick-actions">' +
                    '<button class="quick-action" data-wizard="table">✨ New Table (Wizard)</button>' +
                    '<button class="quick-action" data-wizard="page">✨ New Page (Wizard)</button>' +
                    '<button class="quick-action" data-wizard="codeunit">✨ New Codeunit (Wizard)</button>' +
                    '<button class="quick-action" data-wizard="solution">🧠 Build Solution</button>' +
                    '<button class="quick-action" data-wizard="subscribe">🔌 Subscribe to Event</button>' +
                    '<button class="quick-action" data-wizard="dead">⚠️ Detect Dead Subscribers</button>' +
                    '<button class="quick-action" data-wizard="cleanup">✨ Clean Up This File</button>' +
                    '<button class="quick-action" data-wizard="autofix">🐛 Auto-Fix AL Errors</button>' +
                    '<button class="quick-action" data-wizard="reviewproject">📋 Review Entire Project</button>' +
                    '<button class="quick-action" data-wizard="reviewchanges">🔄 Review Recent Changes</button>' +
                    '<button class="quick-action" data-quick="Explain the Sales-Post codeunit flow">Explain Code</button>' +
                    '<button class="quick-action" data-quick="What are AL best practices for event subscribers?">Best Practices</button>' +
                    '<button class="quick-action" data-quick="Generate a test codeunit for item validation">Generate Tests</button>' +
                '</div>';
            chatContainer.appendChild(w);
        }

        // Re-bind quick-action clicks via delegation (works for the initial
        // welcome block and any re-rendered welcome screen after newChat).
        chatContainer.addEventListener('click', (e) => {
            const t = e.target;
            if (t && t.classList && t.classList.contains('quick-action')) {
                const wizard = t.getAttribute('data-wizard');
                if (wizard) {
                    vscode.postMessage({ type: 'launchWizard', wizard: wizard });
                    return;
                }
                const text = t.getAttribute('data-quick');
                if (text) { sendQuickAction(text); }
            }
        });

        function scrollToBottom(force) {
            if (force || stickToBottom) {
                chatContainer.scrollTop = chatContainer.scrollHeight;
            }
        }

        // -------- Attachment / context chip UI --------

        function renderAttachments() {
            attachmentsBar.innerHTML = '';

            if (activeFile) {
                const chip = document.createElement('div');
                chip.className = 'chip ' + (includeActiveFile ? 'chip-active' : 'chip-inactive');
                chip.title = includeActiveFile
                    ? 'Active editor file is included as context (click to exclude)'
                    : 'Active editor file is excluded (click to include)';
                const icon = document.createElement('span');
                icon.textContent = activeFile.hasSelection ? '\\u270F\\uFE0F' : '\\u{1F4C4}';
                const label = document.createElement('span');
                label.className = 'chip-label';
                label.textContent = activeFile.label + (activeFile.hasSelection ? ' (selection)' : '');
                const state = document.createElement('span');
                state.textContent = includeActiveFile ? '\\u2713' : '\\u2715';
                chip.appendChild(icon);
                chip.appendChild(label);
                chip.appendChild(state);
                chip.addEventListener('click', () => {
                    vscode.postMessage({ type: 'setIncludeActiveFile', value: !includeActiveFile });
                });
                attachmentsBar.appendChild(chip);
            }

            for (const a of attachments) {
                const chip = document.createElement('div');
                chip.className = 'chip';
                chip.title = a.label;
                const icon = document.createElement('span');
                icon.textContent = '\\u{1F4CE}';
                const label = document.createElement('span');
                label.className = 'chip-label';
                label.textContent = a.label;
                const x = document.createElement('button');
                x.className = 'chip-x';
                x.textContent = '\\u00D7';
                x.title = 'Remove attachment';
                x.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    vscode.postMessage({ type: 'removeAttachment', uri: a.uri });
                });
                chip.appendChild(icon);
                chip.appendChild(label);
                chip.appendChild(x);
                attachmentsBar.appendChild(chip);
            }
        }

        // Handle messages from extension
        window.addEventListener('message', (event) => {
            const data = event.data;

            switch (data.type) {
                case 'activeFileChanged':
                    activeFile = data.activeFile;
                    renderAttachments();
                    break;

                case 'attachmentsUpdated':
                    attachments = data.attachments || [];
                    renderAttachments();
                    break;

                case 'includeActiveFileChanged':
                    includeActiveFile = !!data.value;
                    renderAttachments();
                    break;

                case 'enhanceStateChanged':
                    enhanceEnabled = !!data.enabled;
                    if (enhanceEnabled) {
                        enhanceBtn.classList.add('enhance-on');
                        enhanceBtn.title = 'Prompt enhancement is ON (click to turn off)';
                    } else {
                        enhanceBtn.classList.remove('enhance-on');
                        enhanceBtn.title = 'Prompt enhancement is OFF (click to turn on)';
                    }
                    break;

                case 'sessionReplaced':
                    renderSession(data.session);
                    refreshIdleStatus();
                    break;

                case 'enhancingPrompt':
                    statusBar.textContent = '\\u2728 Enhancing your prompt...';
                    break;

                case 'promptEnhanced':
                    attachEnhancedNote(data.enhanced);
                    statusBar.textContent = 'Generating...';
                    break;

                case 'promptEnhanceSkipped':
                    // Prompt was already precise (or enhancer failed silently).
                    statusBar.textContent = 'Generating...';
                    break;

                case 'startResponse': {
                    isStreaming = true;
                    sendBtn.disabled = true;
                    if (stopBtn) { stopBtn.style.display = ''; stopBtn.disabled = false; }
                    sendBtn.style.display = 'none';
                    streamBuffer = '';
                    streamRenderScheduled = false;
                    streamLastRenderAt = 0;
                    statusBar.textContent = 'Generating...';

                    removeWelcomeIfPresent();

                    const msgDiv = document.createElement('div');
                    msgDiv.className = 'message assistant';

                    const label = document.createElement('div');
                    label.className = 'message-label';
                    label.textContent = 'AL Genius';

                    currentStreamDiv = document.createElement('div');
                    currentStreamDiv.className = 'message-content';
                    currentStreamDiv.innerHTML = '<div class="typing-indicator"><span></span><span></span><span></span></div>';

                    msgDiv.appendChild(label);
                    msgDiv.appendChild(currentStreamDiv);
                    chatContainer.appendChild(msgDiv);
                    scrollToBottom();
                    break;
                }

                case 'streamChunk':
                    if (currentStreamDiv) {
                        streamBuffer += data.content;
                        scheduleStreamRender();
                    }
                    break;

                case 'endResponse':
                    flushStreamRender(true);
                    isStreaming = false;
                    sendBtn.disabled = false;
                    sendBtn.style.display = '';
                    if (stopBtn) { stopBtn.style.display = 'none'; }
                    if (currentStreamDiv && currentStreamDiv.parentElement) {
                        attachApplyAllIfMultiple(currentStreamDiv.parentElement);
                    }
                    currentStreamDiv = null;
                    streamBuffer = '';
                    refreshIdleStatus();
                    messageInput.focus();
                    break;

                case 'fullResponse':
                    if (currentStreamDiv) {
                        currentStreamDiv.innerHTML = formatResponse(data.content);
                        if (currentStreamDiv.parentElement) {
                            attachApplyAllIfMultiple(currentStreamDiv.parentElement);
                        }
                    } else {
                        addMessage('assistant', data.content);
                    }
                    isStreaming = false;
                    sendBtn.disabled = false;
                    sendBtn.style.display = '';
                    if (stopBtn) { stopBtn.style.display = 'none'; }
                    currentStreamDiv = null;
                    refreshIdleStatus();
                    scrollToBottom();
                    messageInput.focus();
                    break;

                case 'error':
                    if (currentStreamDiv) {
                        currentStreamDiv.innerHTML = '<span style="color:var(--vscode-errorForeground);">' + escapeHtml(data.content) + '</span>';
                    } else {
                        addMessage('assistant', data.content);
                    }
                    isStreaming = false;
                    sendBtn.disabled = false;
                    sendBtn.style.display = '';
                    if (stopBtn) { stopBtn.style.display = 'none'; }
                    currentStreamDiv = null;
                    statusBar.textContent = 'Error \\u2014 see message above';
                    messageInput.focus();
                    break;

                case 'modeChanged': {
                    const m = data.mode || { id: 'agent', label: 'Agent', icon: '\uD83E\uDD16' };
                    currentModeLabel = m.label || 'Agent';
                    if (modeIcon) { modeIcon.textContent = m.icon || ''; }
                    if (modeLabel) { modeLabel.textContent = m.label || ''; }
                    if (modeBtn) {
                        modeBtn.classList.remove('mode-agent', 'mode-ask', 'mode-plan');
                        modeBtn.classList.add('mode-' + (m.id || 'agent'));
                        modeBtn.title = m.description ? (m.label + ' \u2014 ' + m.description) : 'Switch chat mode';
                    }
                    refreshIdleStatus();
                    break;
                }

                case 'modelChanged': {
                    const mdl = data.model || { displayName: 'Unknown', local: true };
                    currentModelLabel = mdl.displayName || mdl.model || 'Unknown';
                    if (modelLabel) { modelLabel.textContent = currentModelLabel; }
                    if (modelBadge) { modelBadge.textContent = mdl.local ? '(local)' : '(cloud)'; }
                    if (modelBtn) {
                        modelBtn.title = mdl.local
                            ? ('Local model: ' + currentModelLabel + ' \u2014 click to switch')
                            : ('Cloud model: ' + currentModelLabel + ' \u2014 click to switch');
                    }
                    refreshIdleStatus();
                    break;
                }

                case 'responseLengthChanged': {
                    const r = data.responseLength || { id: 'balanced', label: 'Balanced', icon: '\u2696\uFE0F' };
                    currentLengthLabel = r.label || 'Balanced';
                    if (lengthIcon) { lengthIcon.textContent = r.icon || ''; }
                    if (lengthLabel) { lengthLabel.textContent = r.label || ''; }
                    if (lengthBtn) {
                        lengthBtn.title = r.description
                            ? (r.label + ' \u2014 ' + r.description)
                            : 'Response length';
                    }
                    refreshIdleStatus();
                    break;
                }
            }
        });

        // Tell the extension we are mounted so it can push initial state
        // (active file info, attachments list, include-active-file toggle).
        vscode.postMessage({ type: 'ready' });
    </script>
</body>
</html>`;
    }
}
