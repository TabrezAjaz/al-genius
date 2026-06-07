/**
 * Smart insertion of AL fragments into the active .al file.
 *
 * Triggers, procedures, fields, and actions are not standalone AL objects -
 * they live inside a host object. Rather than dump them into a new file,
 * we locate the right section of the active editor (e.g. inside the
 * `fields { ... }` block, or before the closing `}` of the object body)
 * and insert there. The inserted range is then registered with EditSession
 * so the user gets the familiar Keep / Undo affordances.
 */

import * as vscode from 'vscode';
import {
    FragmentInfo,
    findObjectBodyRange,
    findSectionRange,
    BraceRange,
    extractSnippetMember,
    findTriggerByName,
    findProcedureByName,
    findFieldById,
    findFieldByName,
    findActionByName,
    findNextFreeFieldId,
    renameSnippetMember,
    replaceSnippetFieldId,
    MemberRange
} from './alFileParser';
import { EditSession, computeInsertedRange } from './editTracker';
import { confirmWithDiff, isPreviewEnabled } from './diffPreview';

export interface InsertOutcome {
    uri: vscode.Uri;
    insertedRange: vscode.Range;
}

/** Cache the last-picked target across an editor session so repeated Apply
 *  calls don't re-prompt for the same file. Reset on workspace change. */
let lastFragmentTargetUri: vscode.Uri | undefined;

/**
 * Try to insert a fragment into a suitable .al editor at the correct
 * structural location. Falls back to a workspace QuickPick when no
 * .al editor is active (Cross-file mode). Returns undefined when the
 * user cancels or no host structure could be located.
 */
export async function insertFragmentIntoActiveAlFile(
    code: string,
    info: FragmentInfo,
    editSession: EditSession
): Promise<InsertOutcome | undefined> {
    const editor = await resolveTargetEditor(info);
    if (!editor) { return undefined; }
    const doc = editor.document;
    const text = doc.getText();

    // Conflict detection: does the snippet collide with an existing member?
    // The user chooses Replace / Skip / Rename / Use-next-id before we touch
    // the document, so they're never surprised by silent overwrites.
    const resolved = await resolveConflicts(text, code, info);
    if (resolved.action === 'cancel') { return undefined; }
    const effectiveCode = resolved.code;

    const plan = planInsertion(text, info);
    if (!plan && resolved.action !== 'replace') {
        // We couldn't find a structural home for this fragment; ask the user
        // to point at the right spot rather than guess wrong.
        vscode.window.showWarningMessage(
            `AL Genius: Could not auto-place this ${info.kind} fragment in ${vscode.workspace.asRelativePath(doc.uri)}. Place your cursor where it should go, then click Insert.`,
            'Insert at cursor'
        ).then(action => {
            if (action === 'Insert at cursor') {
                vscode.commands.executeCommand('alGenius.insertAtCursor', code);
            }
        });
        return undefined;
    }

    // Two physical paths from here:
    //   - 'replace': overwrite the existing member's range with the new snippet.
    //   - 'insert' : append the new snippet inside the right section.
    if (resolved.action === 'replace' && resolved.replaceRange) {
        return await applyReplacement(editor, resolved.replaceRange, effectiveCode, editSession, info);
    }

    const insertOffset = plan!.offset;
    const insertPos = doc.positionAt(insertOffset);

    // Compose the actual text to insert, matching the host indent so the
    // result is pretty by default. We add a leading + trailing newline as
    // needed to keep the block visually separated from neighbours.
    const indent = detectIndentAt(text, insertOffset);
    const body = indentBlock(effectiveCode.trim(), indent);
    const needsLeadingNL = !endsWithBlankLine(text.slice(0, insertOffset));
    const needsTrailingNL = !startsWithBlankLine(text.slice(insertOffset));
    const insertText =
        (needsLeadingNL ? '\n' : '') +
        body +
        (needsTrailingNL ? '\n' : '') +
        (plan!.extraTrailingNewline ? '\n' : '');

    const originalText = ''; // pure insertion
    const targetUri = doc.uri;

    // Optional diff preview: synthesise the proposed file, show it side
    // by side with the current file, and only proceed if the user accepts.
    if (isPreviewEnabled()) {
        const proposed = text.slice(0, insertOffset) + insertText + text.slice(insertOffset);
        const ok = await confirmWithDiff(targetUri, undefined, proposed, vscode.workspace.asRelativePath(targetUri));
        if (!ok) { return undefined; }
    }

    const success = await editor.edit(editBuilder => {
        editBuilder.insert(insertPos, insertText);
    });
    if (!success) {
        vscode.window.showWarningMessage('AL Genius: Insert failed.');
        return undefined;
    }

    const insertedRange = computeInsertedRange(insertPos, insertText);

    // Track for Keep / Undo using the existing edit-session infrastructure.
    editSession.addEdit({
        uri: targetUri,
        originalText,
        insertedText: insertText,
        insertedRange,
        timestamp: Date.now()
    });

    // Reveal the inserted block so the user immediately sees the change.
    editor.revealRange(insertedRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);

    const fileLabel = vscode.workspace.asRelativePath(targetUri);
    vscode.window.showInformationMessage(
        `AL Genius: Inserted ${info.kind} into ${fileLabel}.`,
        'Keep', 'Undo', 'Review All'
    ).then(async action => {
        if (action === 'Keep') { editSession.keepForFile(targetUri); }
        else if (action === 'Undo') { await editSession.undoForFile(targetUri); }
        else if (action === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
    });

    return { uri: targetUri, insertedRange };
}

interface InsertionPlan {
    /** Byte offset in the document where the fragment should be inserted. */
    offset: number;
    /** Add an extra trailing newline after the insertion (visual breathing room). */
    extraTrailingNewline?: boolean;
}

/**
 * Decide where in the document text the fragment should be inserted, based
 * on the fragment kind. Returns undefined when no host structure is found.
 */
function planInsertion(text: string, info: FragmentInfo): InsertionPlan | undefined {
    switch (info.kind) {
        case 'field': {
            const range = findSectionRange(text, 'fields');
            return range ? { offset: insertionOffsetBeforeClose(text, range) } : undefined;
        }
        case 'action': {
            // Actions can live inside `actions { area(Processing) { ... } }`.
            // Prefer to drop into the nearest area-group, but fall back to
            // the top-level actions block.
            const area = findSectionRange(text, 'area');
            if (area) { return { offset: insertionOffsetBeforeClose(text, area) }; }
            const actions = findSectionRange(text, 'actions');
            return actions ? { offset: insertionOffsetBeforeClose(text, actions) } : undefined;
        }
        case 'trigger':
        case 'procedure':
        case 'var': {
            // These belong inside the top-level object body. Insert just
            // before its closing '}' so they sit after fields/keys/etc.
            const body = findObjectBodyRange(text);
            return body ? { offset: insertionOffsetBeforeClose(text, body) } : undefined;
        }
        default:
            return undefined;
    }
}

/**
 * Compute the offset at which to insert content immediately before the
 * closing brace of a section. We back up over any trailing whitespace on
 * the line that holds the '}' so we don't push the brace to the right.
 */
function insertionOffsetBeforeClose(text: string, range: BraceRange): number {
    let i = range.closeOffset;
    // Move back to the start of the line containing the '}'.
    while (i > 0 && text[i - 1] !== '\n') { i--; }
    return i;
}

/**
 * Best-effort detection of the indentation that applies to a new line at
 * the given offset. We look at the leading whitespace of the line that
 * starts at `offset`, then add one level of indent (4 spaces by default,
 * or a tab if the host file uses tabs).
 */
function detectIndentAt(text: string, offset: number): string {
    // Find the line containing offset.
    let lineStart = offset;
    while (lineStart > 0 && text[lineStart - 1] !== '\n') { lineStart--; }
    let i = lineStart;
    let indent = '';
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
        indent += text[i];
        i++;
    }
    // Add one level of nesting relative to the closing brace's indent.
    const usesTabs = indent.includes('\t');
    return indent + (usesTabs ? '\t' : '    ');
}

/**
 * Re-indent a multi-line snippet so every line starts with `indent`.
 * We first strip the common leading whitespace from the snippet (so a
 * 4-space-indented block doesn't end up at 8 spaces in the host file).
 */
function indentBlock(snippet: string, indent: string): string {
    const lines = snippet.split(/\r?\n/);
    // Find minimum leading whitespace across non-empty lines.
    let min = Infinity;
    for (const l of lines) {
        if (l.trim() === '') { continue; }
        const m = /^[\t ]*/.exec(l);
        if (m) { min = Math.min(min, m[0].length); }
    }
    if (!isFinite(min)) { min = 0; }
    return lines
        .map(l => (l.trim() === '' ? '' : indent + l.slice(min)))
        .join('\n');
}

function endsWithBlankLine(text: string): boolean {
    // True when text ends with "\n\n" or is empty / ends with whitespace-only line.
    if (text.length === 0) { return true; }
    const tail = text.slice(-2);
    return tail === '\n\n' || /\n[ \t]*$/.test(text.slice(-50));
}

function startsWithBlankLine(text: string): boolean {
    return /^[ \t]*\n/.test(text);
}

/* --------------------------------------------------------------------------
 * Conflict resolution
 *
 * Before we touch the file, see whether the fragment would collide with
 * an existing member (trigger / procedure / field / action) and ask the
 * user what to do. The returned object tells the caller whether to
 * proceed with an insert, perform a replace, skip the operation, or
 * rewrite the snippet (Insert-as-Foo2 / Use-next-id).
 * ------------------------------------------------------------------------ */

interface ConflictResolution {
    action: 'insert' | 'replace' | 'cancel';
    /** Possibly rewritten snippet (e.g. with a renamed member). */
    code: string;
    /** Set when action === 'replace': the existing member's full range. */
    replaceRange?: vscode.Range;
}

async function resolveConflicts(
    text: string,
    code: string,
    info: FragmentInfo
): Promise<ConflictResolution> {
    const ref = extractSnippetMember(code);
    if (!ref) {
        return { action: 'insert', code };
    }

    // Locate any existing member of the same kind+name (or same id for fields).
    let existing: MemberRange | undefined;
    let secondaryExisting: MemberRange | undefined; // for field name vs id distinction
    if (ref.kind === 'trigger' && ref.name) {
        existing = findTriggerByName(text, ref.name);
    } else if (ref.kind === 'procedure' && ref.name) {
        existing = findProcedureByName(text, ref.name);
    } else if (ref.kind === 'field') {
        if (typeof ref.id === 'number') { existing = findFieldById(text, ref.id); }
        if (ref.name) { secondaryExisting = findFieldByName(text, ref.name); }
    } else if (ref.kind === 'action' && ref.name) {
        existing = findActionByName(text, ref.name);
    }

    if (!existing && !secondaryExisting) {
        return { action: 'insert', code };
    }

    // Build a tailored prompt for the kind of conflict we found.
    if (ref.kind === 'field') {
        return await resolveFieldConflict(text, code, ref, existing, secondaryExisting);
    }
    if (existing && ref.name) {
        return await resolveNamedMemberConflict(code, ref.kind, ref.name, existing);
    }
    return { action: 'insert', code };
}

async function resolveNamedMemberConflict(
    code: string,
    kind: 'trigger' | 'procedure' | 'action',
    name: string,
    existing: MemberRange
): Promise<ConflictResolution> {
    const altName = nextAvailableName(name);
    const choice = await vscode.window.showWarningMessage(
        `AL Genius: ${kind} "${name}" already exists. What should I do?`,
        { modal: true },
        'Replace existing',
        'Skip',
        `Insert as ${altName}`
    );
    if (choice === 'Replace existing') {
        return {
            action: 'replace',
            code,
            replaceRange: memberRangeToVsRange(existing)
        };
    }
    if (choice === `Insert as ${altName}`) {
        return {
            action: 'insert',
            code: renameSnippetMember(code, name, altName)
        };
    }
    return { action: 'cancel', code };
}

async function resolveFieldConflict(
    text: string,
    code: string,
    ref: { id?: number; name?: string },
    existingById: MemberRange | undefined,
    existingByName: MemberRange | undefined
): Promise<ConflictResolution> {
    // Field conflicts come in two flavours: same id, or same name. Handle
    // the id conflict first since BC compiles refuse duplicate ids.
    if (existingById) {
        const nextId = findNextFreeFieldId(text, (ref.id ?? 50100) + 1);
        const choice = await vscode.window.showWarningMessage(
            `AL Genius: field id ${ref.id} is already used in this file. What should I do?`,
            { modal: true },
            'Replace existing',
            'Skip',
            `Use next free id (${nextId})`
        );
        if (choice === 'Replace existing') {
            return {
                action: 'replace',
                code,
                replaceRange: memberRangeToVsRange(existingById)
            };
        }
        if (choice && choice.startsWith('Use next free id')) {
            return {
                action: 'insert',
                code: replaceSnippetFieldId(code, nextId)
            };
        }
        return { action: 'cancel', code };
    }

    if (existingByName && ref.name) {
        const choice = await vscode.window.showWarningMessage(
            `AL Genius: field "${ref.name}" already exists in this file. What should I do?`,
            { modal: true },
            'Replace existing',
            'Skip',
            'Insert anyway'
        );
        if (choice === 'Replace existing') {
            return {
                action: 'replace',
                code,
                replaceRange: memberRangeToVsRange(existingByName)
            };
        }
        if (choice === 'Insert anyway') {
            return { action: 'insert', code };
        }
        return { action: 'cancel', code };
    }

    return { action: 'insert', code };
}

/**
 * Convert raw member offsets into a vscode.Range. We don't have the
 * Document at this layer so we encode offsets into a Range using
 * line=0 column=offset, and the consumer (applyReplacement) decodes
 * them via doc.positionAt(range.start.character).
 *
 * This is a deliberate, tiny hack to avoid threading the document
 * through the conflict-resolution helpers.
 */
function memberRangeToVsRange(m: MemberRange): vscode.Range {
    return new vscode.Range(
        new vscode.Position(0, m.startOffset),
        new vscode.Position(0, m.endOffset)
    );
}

/**
 * Naive next-name generator: Foo -> Foo2 -> Foo3 ... Doesn't check the
 * host file (the user will see the prompt and can decline if it still
 * collides).
 */
function nextAvailableName(name: string): string {
    const m = /^(.*?)(\d+)$/.exec(name);
    if (m) {
        return m[1] + (parseInt(m[2], 10) + 1);
    }
    return name + '2';
}

/**
 * Replace the existing member with the new snippet, registering the swap
 * with EditSession so Undo can restore the original text.
 *
 * `encodedRange` carries the start/end offsets in its `.character` fields
 * (see memberRangeToVsRange above).
 */
async function applyReplacement(
    editor: vscode.TextEditor,
    encodedRange: vscode.Range,
    code: string,
    editSession: EditSession,
    info: FragmentInfo
): Promise<InsertOutcome | undefined> {
    const doc = editor.document;
    const startOffset = encodedRange.start.character;
    const endOffset = encodedRange.end.character;

    const text = doc.getText();
    const lineStart = startOfLineOffset(text, startOffset);
    const indent = detectIndentAt(text, lineStart);
    const body = indentBlock(code.trim(), indent);

    const replaceRange = new vscode.Range(
        doc.positionAt(lineStart),
        doc.positionAt(endOffset)
    );
    const originalText = doc.getText(replaceRange);
    const startPos = replaceRange.start;

    if (isPreviewEnabled()) {
        const fullText = doc.getText();
        const startOffset2 = doc.offsetAt(replaceRange.start);
        const endOffset2 = doc.offsetAt(replaceRange.end);
        const proposed = fullText.slice(0, startOffset2) + body + fullText.slice(endOffset2);
        const ok = await confirmWithDiff(doc.uri, undefined, proposed, vscode.workspace.asRelativePath(doc.uri));
        if (!ok) { return undefined; }
    }

    const ok = await editor.edit(b => b.replace(replaceRange, body));
    if (!ok) {
        vscode.window.showWarningMessage('AL Genius: Replace failed.');
        return undefined;
    }

    const insertedRange = computeInsertedRange(startPos, body);
    editSession.addEdit({
        uri: doc.uri,
        originalText,
        insertedText: body,
        insertedRange,
        timestamp: Date.now()
    });

    editor.revealRange(insertedRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);

    const fileLabel = vscode.workspace.asRelativePath(doc.uri);
    vscode.window.showInformationMessage(
        `AL Genius: Replaced ${info.kind} in ${fileLabel}.`,
        'Keep', 'Undo', 'Review All'
    ).then(async action => {
        if (action === 'Keep') { editSession.keepForFile(doc.uri); }
        else if (action === 'Undo') { await editSession.undoForFile(doc.uri); }
        else if (action === 'Review All') { vscode.commands.executeCommand('alGenius.viewPendingEdits'); }
    });

    return { uri: doc.uri, insertedRange };
}

function startOfLineOffset(text: string, offset: number): number {
    let i = offset;
    while (i > 0 && text[i - 1] !== '\n') { i--; }
    return i;
}

/* --------------------------------------------------------------------------
 * Cross-file target selection
 *
 * If an .al file is already active we use it. Otherwise we surface a
 * workspace QuickPick of every .al file so the user can pick the host
 * for this fragment without manually opening it first. The last picked
 * file is remembered for the session so chained Apply calls don't keep
 * re-prompting.
 * ------------------------------------------------------------------------ */

async function resolveTargetEditor(info: FragmentInfo): Promise<vscode.TextEditor | undefined> {
    const active = vscode.window.activeTextEditor;
    if (active && isAlDocument(active.document)) {
        return active;
    }

    // Try the cached last target first.
    if (lastFragmentTargetUri) {
        try {
            const doc = await vscode.workspace.openTextDocument(lastFragmentTargetUri);
            const useCached = await vscode.window.showInformationMessage(
                `Apply this ${info.kind} into the previously used file ${vscode.workspace.asRelativePath(lastFragmentTargetUri)}?`,
                'Use it',
                'Pick another',
                'Cancel'
            );
            if (useCached === 'Use it') {
                return await vscode.window.showTextDocument(doc, { preview: false });
            }
            if (useCached !== 'Pick another') {
                return undefined;
            }
        } catch {
            // Cached file was deleted/renamed; fall through to picker.
            lastFragmentTargetUri = undefined;
        }
    }

    // Fall back to a workspace-wide picker.
    const files = await vscode.workspace.findFiles(
        '**/*.al',
        '**/{.alpackages,node_modules,out,bin,.snapshots}/**',
        2000
    );
    if (files.length === 0) {
        vscode.window.showWarningMessage('AL Genius: No .al files found in this workspace. Open or create the target file first.');
        return undefined;
    }
    const picked = await vscode.window.showQuickPick(
        files.map(uri => ({
            label: vscode.workspace.asRelativePath(uri),
            description: uri.fsPath,
            uri
        })),
        {
            placeHolder: `Pick the host .al file for this ${info.kind}`,
            matchOnDescription: true
        }
    );
    if (!picked) { return undefined; }
    lastFragmentTargetUri = picked.uri;
    const doc = await vscode.workspace.openTextDocument(picked.uri);
    return await vscode.window.showTextDocument(doc, { preview: false });
}

function isAlDocument(doc: vscode.TextDocument): boolean {
    return doc.languageId === 'al' || doc.fileName.toLowerCase().endsWith('.al');
}

/**
 * Public reset hook - used by New Chat / Clear so the cached cross-file
 * target doesn't persist longer than the user expects.
 */
export function resetCrossFileTarget(): void {
    lastFragmentTargetUri = undefined;
}
