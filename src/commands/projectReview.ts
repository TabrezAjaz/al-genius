/**
 * Project-wide AL code review.
 *
 * Unlike `reviewCode.ts` (single active file), this scans the entire
 * workspace, groups .al files by object type, and produces:
 *
 *   1. A high-level architectural review
 *   2. Per-file critical issues (table)
 *   3. Cross-cutting concerns (security, performance, naming)
 *
 * The challenge is that a real BC project can have 200+ AL files and the
 * model context window will not hold all of them. We handle this by:
 *
 *   - Building a compact "skeleton" of every file (header + member signatures)
 *   - Sending the full text only for a small, user-selectable sample (or the
 *     N largest objects by default)
 *   - Running multiple smaller LLM passes if needed, then aggregating
 */

import * as vscode from 'vscode';
import { LlmManager } from '../llm/llmRegistry';
import {
    AL_PROJECT_REVIEW_PROMPT,
    buildProjectReviewPrompt,
    buildChangesReviewPrompt,
    AL_CHANGES_REVIEW_PROMPT
} from '../prompts/alPrompts';

/** Lightweight summary of one .al file, suitable for the LLM. */
interface AlFileSummary {
    path: string;             // workspace-relative
    objectType: string;       // table | tableextension | page | ...
    objectId: string;         // "" if not parseable
    objectName: string;       // "" if not parseable
    sizeChars: number;
    procedureCount: number;
    fieldCount: number;
    triggerNames: string[];
    eventSubscribers: number; // count of [EventSubscriber(...)]
    snippet: string;          // first ~40 lines or full text if small
}

/** Output of the workspace scan, ready to feed into the LLM prompt. */
interface ProjectScan {
    rootName: string;
    fileCount: number;
    totalChars: number;
    byType: Record<string, number>;
    files: AlFileSummary[];
}

const MAX_SNIPPET_CHARS = 2200;
const MAX_FULL_FILES_IN_PROMPT = 8;
const HEADER_REGEX = /\b(table|tableextension|page|pageextension|codeunit|report|reportextension|query|xmlport|enum|enumextension|interface|permissionset|permissionsetextension)\s+(\d+)?\s*(?:"([^"]+)"|([A-Za-z_]\w*))/i;
const PROCEDURE_REGEX = /\bprocedure\s+\w+/gi;
const FIELD_REGEX = /\bfield\s*\(\s*\d+/gi;
const TRIGGER_REGEX = /\btrigger\s+(On\w+)/gi;
const EVENT_SUBSCRIBER_REGEX = /\[\s*EventSubscriber\s*\(/gi;

/** Public entry: scan workspace and return summaries. */
async function scanWorkspaceAlFiles(token?: vscode.CancellationToken): Promise<ProjectScan> {
    const uris = await vscode.workspace.findFiles(
        '**/*.al',
        '**/{node_modules,.alpackages,.snapshots,out,bin,obj,dist}/**',
        5000
    );

    const files: AlFileSummary[] = [];
    const byType: Record<string, number> = {};
    let totalChars = 0;

    for (let i = 0; i < uris.length; i++) {
        if (token?.isCancellationRequested) { break; }
        try {
            const doc = await vscode.workspace.openTextDocument(uris[i]);
            const text = doc.getText();
            const summary = summarizeAlFile(uris[i], text);
            files.push(summary);
            totalChars += text.length;
            byType[summary.objectType] = (byType[summary.objectType] ?? 0) + 1;
        } catch {
            // skip unreadable
        }
    }

    const folders = vscode.workspace.workspaceFolders;
    const rootName = folders && folders.length > 0 ? folders[0].name : 'Workspace';

    return { rootName, fileCount: files.length, totalChars, byType, files };
}

function summarizeAlFile(uri: vscode.Uri, text: string): AlFileSummary {
    const rel = vscode.workspace.asRelativePath(uri);
    const m = HEADER_REGEX.exec(text);
    const objectType = m ? m[1].toLowerCase() : 'unknown';
    const objectId = m && m[2] ? m[2] : '';
    const objectName = m ? (m[3] ?? m[4] ?? '') : '';

    const procedureCount = (text.match(PROCEDURE_REGEX) ?? []).length;
    const fieldCount = (text.match(FIELD_REGEX) ?? []).length;
    const eventSubscribers = (text.match(EVENT_SUBSCRIBER_REGEX) ?? []).length;
    const triggerNames: string[] = [];
    let tm: RegExpExecArray | null;
    while ((tm = TRIGGER_REGEX.exec(text)) !== null) {
        triggerNames.push(tm[1]);
    }

    const snippet = text.length <= MAX_SNIPPET_CHARS
        ? text
        : text.slice(0, MAX_SNIPPET_CHARS) + '\n\n// ...(truncated by AL Genius for review)';

    return {
        path: rel,
        objectType,
        objectId,
        objectName,
        sizeChars: text.length,
        procedureCount,
        fieldCount,
        triggerNames,
        eventSubscribers,
        snippet
    };
}

/** Pick the most important N files for full inclusion (largest by size). */
function pickFullFiles(scan: ProjectScan, n = MAX_FULL_FILES_IN_PROMPT): AlFileSummary[] {
    return [...scan.files]
        .sort((a, b) => b.sizeChars - a.sizeChars)
        .slice(0, n);
}

// ------------------------------------------------------------------
// PUBLIC COMMAND ENTRIES
// ------------------------------------------------------------------

/** Reviews the entire workspace. Streams the result into a new markdown doc. */
export async function reviewProject(llm: LlmManager): Promise<void> {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        vscode.window.showWarningMessage('AL Genius: Open an AL workspace first.');
        return;
    }

    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'AL Genius: Reviewing project...', cancellable: true },
        async (progress, token) => {
            try {
                progress.report({ increment: 5, message: 'Scanning workspace .al files...' });
                const scan = await scanWorkspaceAlFiles(token);
                if (token.isCancellationRequested) { return; }

                if (scan.fileCount === 0) {
                    vscode.window.showInformationMessage('AL Genius: No .al files found in the workspace.');
                    return;
                }

                progress.report({ increment: 25, message: `Indexed ${scan.fileCount} files \u2014 building review prompt...` });
                const fullFiles = pickFullFiles(scan);
                const prompt = buildProjectReviewPrompt(scan, fullFiles);

                progress.report({ increment: 30, message: 'Asking the AI to review...' });
                const provider = await llm.getProvider();

                let output = '';
                const stream = provider.chatStream(
                    [{ role: 'user', content: prompt }],
                    AL_PROJECT_REVIEW_PROMPT,
                    { contextWindow: 8192, maxTokens: 4096, temperature: 0.2 }
                );
                for await (const chunk of stream) {
                    if (token.isCancellationRequested) { break; }
                    output += chunk;
                }

                progress.report({ increment: 40, message: 'Rendering review...' });

                const header = buildHeader(scan);
                const fullDoc = `${header}\n\n${output}\n`;
                const doc = await vscode.workspace.openTextDocument({ content: fullDoc, language: 'markdown' });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
            } catch (err: any) {
                vscode.window.showErrorMessage(`AL Genius Project Review: ${err?.message ?? err}`);
            }
        }
    );
}

/**
 * Reviews recently changed files. Currently uses VS Code's "dirty"
 * documents (unsaved) + files modified in the last 24 hours.
 * Future: integrate `git diff HEAD` once a git API dependency is added.
 */
export async function reviewChanges(llm: LlmManager): Promise<void> {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
        vscode.window.showWarningMessage('AL Genius: Open an AL workspace first.');
        return;
    }

    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'AL Genius: Reviewing changes...', cancellable: true },
        async (progress, token) => {
            try {
                progress.report({ increment: 10, message: 'Detecting changed files...' });
                const recent = await collectRecentlyChangedFiles(token);
                if (token.isCancellationRequested) { return; }

                if (recent.length === 0) {
                    vscode.window.showInformationMessage('AL Genius: No recently changed .al files found.');
                    return;
                }

                progress.report({ increment: 30, message: `Reviewing ${recent.length} changed file(s)...` });
                const provider = await llm.getProvider();
                const prompt = buildChangesReviewPrompt(recent);

                let output = '';
                const stream = provider.chatStream(
                    [{ role: 'user', content: prompt }],
                    AL_CHANGES_REVIEW_PROMPT,
                    { contextWindow: 8192, maxTokens: 2048, temperature: 0.2 }
                );
                for await (const chunk of stream) {
                    if (token.isCancellationRequested) { break; }
                    output += chunk;
                }

                progress.report({ increment: 60, message: 'Rendering review...' });
                const header = `# AL Genius \u2014 Recent Changes Review\n\n**Files reviewed:** ${recent.length}\n\n`;
                const doc = await vscode.workspace.openTextDocument({
                    content: `${header}${output}\n`,
                    language: 'markdown'
                });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
            } catch (err: any) {
                vscode.window.showErrorMessage(`AL Genius Changes Review: ${err?.message ?? err}`);
            }
        }
    );
}

/** Collect dirty docs + files modified in the last 24h. */
async function collectRecentlyChangedFiles(token: vscode.CancellationToken): Promise<AlFileSummary[]> {
    const result: AlFileSummary[] = [];
    const seen = new Set<string>();

    // 1. Currently unsaved (dirty) AL documents - always considered "changed".
    for (const doc of vscode.workspace.textDocuments) {
        if (token.isCancellationRequested) { break; }
        if (doc.languageId !== 'al' || doc.uri.scheme !== 'file') { continue; }
        if (!doc.isDirty) { continue; }
        const s = summarizeAlFile(doc.uri, doc.getText());
        result.push(s);
        seen.add(doc.uri.toString());
    }

    // 2. Files modified in the last 24h on disk.
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const uris = await vscode.workspace.findFiles(
        '**/*.al',
        '**/{node_modules,.alpackages,.snapshots,out,bin,obj,dist}/**',
        5000
    );
    for (const uri of uris) {
        if (token.isCancellationRequested) { break; }
        if (seen.has(uri.toString())) { continue; }
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.mtime >= cutoff) {
                const doc = await vscode.workspace.openTextDocument(uri);
                result.push(summarizeAlFile(uri, doc.getText()));
            }
        } catch {
            // skip
        }
    }

    return result;
}

function buildHeader(scan: ProjectScan): string {
    const types = Object.entries(scan.byType)
        .sort((a, b) => b[1] - a[1])
        .map(([t, n]) => `- **${t}**: ${n}`)
        .join('\n');
    return `# AL Genius \u2014 Project Review

**Workspace:** ${scan.rootName}
**Files scanned:** ${scan.fileCount}
**Total size:** ${(scan.totalChars / 1024).toFixed(1)} KB

## Objects by type
${types}
`;
}
