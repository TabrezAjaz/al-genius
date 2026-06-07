/**
 * Persists chat sessions across VS Code restarts using the extension's
 * globalState (so chats survive workspace switches too).
 *
 * Design notes:
 *  - Each session stores raw user messages (NOT the context-wrapped prompts
 *    actually sent to the model). This keeps titles clean and re-opened
 *    chats readable.
 *  - The store is capped at MAX_SESSIONS to keep globalState small; oldest
 *    sessions are evicted first.
 *  - Titles are derived from the first user message on save; users can also
 *    explicitly delete sessions from the history picker.
 */

import * as vscode from 'vscode';

const STORAGE_KEY = 'alGenius.chatSessions';
const MAX_SESSIONS = 50;
const MAX_TITLE_LEN = 60;

/** A single chat exchange item, in display form (raw, never context-wrapped). */
export interface StoredMessage {
    role: 'user' | 'assistant';
    content: string;
    /** Optional: the enhancer's rewrite, shown as a subtle note under user bubbles. */
    enhanced?: string;
}

export interface ChatSession {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    messages: StoredMessage[];
}

export class ChatStorage {
    constructor(private readonly context: vscode.ExtensionContext) {}

    /** Returns sessions newest-first. */
    list(): ChatSession[] {
        const sessions = this.context.globalState.get<ChatSession[]>(STORAGE_KEY, []);
        return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    }

    get(id: string): ChatSession | undefined {
        return this.list().find(s => s.id === id);
    }

    /**
     * Upserts a session, refreshing updatedAt and capping total stored sessions.
     * Empty sessions (no messages) are not persisted.
     */
    async save(session: ChatSession): Promise<void> {
        if (session.messages.length === 0) {
            return;
        }
        session.updatedAt = Date.now();
        if (!session.title || session.title === 'New chat') {
            session.title = deriveTitle(session);
        }

        const sessions = this.context.globalState.get<ChatSession[]>(STORAGE_KEY, []);
        const idx = sessions.findIndex(s => s.id === session.id);
        if (idx >= 0) {
            sessions[idx] = session;
        } else {
            sessions.push(session);
        }
        sessions.sort((a, b) => b.updatedAt - a.updatedAt);
        const capped = sessions.slice(0, MAX_SESSIONS);
        await this.context.globalState.update(STORAGE_KEY, capped);
    }

    async delete(id: string): Promise<void> {
        const sessions = this.context.globalState.get<ChatSession[]>(STORAGE_KEY, []);
        const filtered = sessions.filter(s => s.id !== id);
        await this.context.globalState.update(STORAGE_KEY, filtered);
    }

    async clearAll(): Promise<void> {
        await this.context.globalState.update(STORAGE_KEY, []);
    }
}

/** Creates a fresh empty session with a stable ID. */
export function createSession(): ChatSession {
    return {
        id: generateId(),
        title: 'New chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: []
    };
}

/** Derives a short title from the first user message in a session. */
export function deriveTitle(session: ChatSession): string {
    const firstUser = session.messages.find(m => m.role === 'user');
    if (!firstUser) { return 'New chat'; }
    const cleaned = firstUser.content.trim().replace(/\s+/g, ' ');
    if (cleaned.length === 0) { return 'New chat'; }
    if (cleaned.length <= MAX_TITLE_LEN) { return cleaned; }
    return cleaned.slice(0, MAX_TITLE_LEN - 1).trimEnd() + '\u2026';
}

/** Human-friendly relative time ("2m ago", "yesterday", "Jan 5"). */
export function relativeTime(ts: number): string {
    const diff = Date.now() - ts;
    const sec = Math.floor(diff / 1000);
    if (sec < 60) { return 'just now'; }
    const min = Math.floor(sec / 60);
    if (min < 60) { return `${min}m ago`; }
    const hr = Math.floor(min / 60);
    if (hr < 24) { return `${hr}h ago`; }
    const day = Math.floor(hr / 24);
    if (day === 1) { return 'yesterday'; }
    if (day < 7) { return `${day}d ago`; }
    const d = new Date(ts);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function generateId(): string {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
