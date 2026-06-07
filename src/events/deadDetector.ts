/**
 * Dead Subscriber Detection.
 *
 * Given a list of workspace subscribers (subscriberScanner) and the full
 * event index (workspace + .alpackages), find every subscriber whose
 * target event no longer exists. For each one we also surface the top
 * fuzzy-matched candidates from the index so the user (or the AI) can
 * pick the most likely replacement.
 */

import { SubscriberRef } from './subscriberScanner';
import { PublishedEvent } from './eventTypes';

export interface DeadSubscriber {
    subscriber: SubscriberRef;
    /** Closest matches across the full event index, best first. */
    candidates: PublishedEvent[];
}

export interface DetectionOptions {
    /** Maximum number of fuzzy candidates per dead subscriber. */
    maxCandidates?: number;
}

/**
 * Cross-reference subscribers with events. A subscriber is "alive" when an
 * event in the index has the SAME target object name (case-insensitive)
 * AND the same event procedure name. Object id is not required to match
 * since users sometimes reference by name only.
 */
export function detectDeadSubscribers(
    subscribers: SubscriberRef[],
    events: PublishedEvent[],
    opts: DetectionOptions = {}
): DeadSubscriber[] {
    const maxCandidates = opts.maxCandidates ?? 5;

    // Build a fast lookup: "type|object|event" -> exists?
    const liveKeys = new Set<string>();
    for (const e of events) {
        liveKeys.add(keyOf(e.hostObjectType, e.hostObjectName, e.name));
    }

    // Pre-bucket events by object type for cheaper candidate generation.
    const eventsByType = new Map<string, PublishedEvent[]>();
    for (const e of events) {
        const arr = eventsByType.get(e.hostObjectType) ?? [];
        arr.push(e);
        eventsByType.set(e.hostObjectType, arr);
    }

    const dead: DeadSubscriber[] = [];
    for (const s of subscribers) {
        const key = keyOf(s.targetObjectType, s.targetObjectName, s.targetEventName);
        if (liveKeys.has(key)) { continue; }

        const candidates = rankCandidates(s, eventsByType.get(s.targetObjectType) ?? events, maxCandidates);
        dead.push({ subscriber: s, candidates });
    }
    return dead;
}

function keyOf(type: string, object: string, event: string): string {
    return `${type.toLowerCase()}|${object.toLowerCase()}|${event.toLowerCase()}`;
}

/**
 * Rank candidate events by a small heuristic:
 *   +50 if same host object name (most subscribers stay on the same object)
 *   +30 if event name fuzzy-similar to the dead one
 *   +10 if the dead name appears as a prefix/suffix of the candidate
 *   +5  if both start with OnBefore / OnAfter (common rename pattern)
 *
 * Then sort descending and take the top N.
 */
function rankCandidates(s: SubscriberRef, pool: PublishedEvent[], maxN: number): PublishedEvent[] {
    const scored = pool.map(e => ({ event: e, score: score(s, e) }));
    scored.sort((a, b) => b.score - a.score);
    return scored.filter(x => x.score > 0).slice(0, maxN).map(x => x.event);
}

function score(s: SubscriberRef, e: PublishedEvent): number {
    let pts = 0;
    if (e.hostObjectName.toLowerCase() === s.targetObjectName.toLowerCase()) { pts += 50; }
    const sim = nameSimilarity(s.targetEventName, e.name);
    if (sim >= 0.7) { pts += 30; }
    else if (sim >= 0.5) { pts += 15; }
    if (containsSubstring(e.name, s.targetEventName)) { pts += 10; }
    if (sameOnPrefix(s.targetEventName, e.name)) { pts += 5; }
    return pts;
}

function containsSubstring(a: string, b: string): boolean {
    if (!a || !b) { return false; }
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la.includes(lb) || lb.includes(la);
}

function sameOnPrefix(a: string, b: string): boolean {
    const prefixes = ['OnBefore', 'OnAfter', 'OnRun', 'OnInsert', 'OnModify', 'OnDelete', 'OnValidate'];
    for (const p of prefixes) {
        if (a.startsWith(p) && b.startsWith(p)) { return true; }
    }
    return false;
}

/**
 * Tiny normalised Levenshtein-distance-based similarity (0..1).
 * Good enough for event name proximity ranking.
 */
function nameSimilarity(a: string, b: string): number {
    if (!a || !b) { return 0; }
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la === lb) { return 1; }
    const d = levenshtein(la, lb);
    const maxLen = Math.max(la.length, lb.length);
    return maxLen === 0 ? 1 : 1 - d / maxLen;
}

function levenshtein(a: string, b: string): number {
    const m = a.length, n = b.length;
    if (m === 0) { return n; }
    if (n === 0) { return m; }
    const prev = new Array(n + 1);
    const curr = new Array(n + 1);
    for (let j = 0; j <= n; j++) { prev[j] = j; }
    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost
            );
        }
        for (let j = 0; j <= n; j++) { prev[j] = curr[j]; }
    }
    return prev[n];
}
