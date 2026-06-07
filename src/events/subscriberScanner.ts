/**
 * Scan workspace .al files for [EventSubscriber(...)] procedures so we
 * can cross-reference them against the indexed event publishers.
 *
 * The detector that uses this scanner produces the Dead Subscriber list
 * - subscribers whose target event no longer exists in either the
 * workspace or any indexed .alpackages.
 */

import * as vscode from 'vscode';

export interface SubscriberRef {
    uri: vscode.Uri;
    /** 0-based offset where the attribute begins. */
    attributeOffset: number;
    /** 0-based offset where the procedure header line ends (just past `)`). */
    headerEndOffset: number;
    /** Line of the [EventSubscriber] attribute (0-based). */
    line: number;
    /** Target object type as written: Codeunit / Table / Page / ... */
    objectTypeWord: string;
    /** Resolved object kind we use for matching. */
    targetObjectType: 'codeunit' | 'table' | 'page' | 'report' | 'query' | 'xmlport';
    /** Quoted target object name (unwrapped, without surrounding quotes). */
    targetObjectName: string;
    /** Event procedure name on the publisher. */
    targetEventName: string;
    /** Handler procedure name in the local code. */
    handlerName: string;
    /** Raw parameter list between parentheses of the handler. */
    handlerParametersText: string;
}

const SUBSCRIBER_RE =
    /\[\s*EventSubscriber\s*\(\s*ObjectType\s*::\s*(Codeunit|Table|Page|Report|Query|Xmlport|Database)\s*,\s*(?:Codeunit|Table|Page|Report|Query|Xmlport|Database)\s*::\s*("([^"]+)"|([A-Za-z_][\w-]*))\s*,\s*'([^']+)'\s*,\s*'[^']*'\s*,\s*(?:true|false)\s*,\s*(?:true|false)\s*\)\s*\]\s*\r?\n\s*(?:local\s+|internal\s+|protected\s+)?procedure\s+([A-Za-z_]\w*)\s*\(([\s\S]*?)\)/g;

export async function scanWorkspaceSubscribers(): Promise<SubscriberRef[]> {
    const files = await vscode.workspace.findFiles(
        '**/*.al',
        '**/{.alpackages,node_modules,out,bin,.snapshots}/**',
        5000
    );
    const out: SubscriberRef[] = [];
    for (const uri of files) {
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const text = Buffer.from(bytes).toString('utf8');
            out.push(...extractFromText(uri, text));
        } catch { /* skip unreadable */ }
    }
    return out;
}

function extractFromText(uri: vscode.Uri, text: string): SubscriberRef[] {
    const out: SubscriberRef[] = [];
    SUBSCRIBER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SUBSCRIBER_RE.exec(text)) !== null) {
        const word = m[1];
        // ObjectType::Table writes the second reference as `Database::"Customer"`
        // - normalise to `table` for matching.
        const targetType: SubscriberRef['targetObjectType'] =
            word === 'Database'
                ? 'table'
                : word.toLowerCase() === 'xmlport'
                    ? 'xmlport'
                    : (word.toLowerCase() as SubscriberRef['targetObjectType']);
        out.push({
            uri,
            attributeOffset: m.index,
            headerEndOffset: m.index + m[0].length,
            line: offsetToLine(text, m.index),
            objectTypeWord: word,
            targetObjectType: targetType,
            targetObjectName: (m[3] ?? m[4] ?? '').trim(),
            targetEventName: m[5].trim(),
            handlerName: m[6].trim(),
            handlerParametersText: collapse(m[7] ?? '')
        });
    }
    return out;
}

function collapse(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
}

function offsetToLine(text: string, offset: number): number {
    let line = 0;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text[i] === '\n') { line++; }
    }
    return line;
}
