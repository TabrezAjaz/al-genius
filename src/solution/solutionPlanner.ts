/**
 * Solution Planner: turns a free-text user request into a structured
 * SolutionPlan (list of AL objects), validates it, then resolves each
 * object's id and suggested file name using the existing id allocator.
 *
 * The LLM is asked to return strict JSON. We retry once if the first
 * response is not parseable.
 */

import { OllamaClient } from '../ollama/ollamaClient';
import {
    SOLUTION_PLANNER_SYSTEM,
    buildPlannerPrompt
} from './solutionPrompts';
import {
    SolutionPlan,
    PlannedObject,
    ResolvedPlan,
    ResolvedObject
} from './solutionTypes';
import { AlObjectType } from '../alFileParser';
import {
    findAppManifest,
    suggestNextId,
    AppManifest
} from '../wizards/objectIdAllocator';

const VALID_TYPES: AlObjectType[] = [
    'table', 'tableextension',
    'page', 'pageextension',
    'codeunit', 'report', 'reportextension',
    'query', 'xmlport',
    'enum', 'enumextension',
    'interface', 'permissionset', 'permissionsetextension',
    'profile', 'controladdin', 'entitlement'
];

const TYPE_SUFFIX: Record<string, string> = {
    table: 'Table',
    tableextension: 'TableExt',
    page: 'Page',
    pageextension: 'PageExt',
    codeunit: 'Codeunit',
    report: 'Report',
    reportextension: 'ReportExt',
    query: 'Query',
    xmlport: 'XmlPort',
    enum: 'Enum',
    enumextension: 'EnumExt',
    interface: 'Interface',
    permissionset: 'PermissionSet',
    permissionsetextension: 'PermissionSetExt',
    profile: 'Profile',
    controladdin: 'ControlAddIn',
    entitlement: 'Entitlement'
};

export interface PlannerOptions {
    client: OllamaClient;
    request: string;
}

export interface PlannerOutcome {
    plan: ResolvedPlan;
    manifest?: AppManifest;
}

/**
 * Drive the planner end-to-end: call the LLM, parse + validate, then
 * resolve object ids. Throws a descriptive Error on irrecoverable
 * problems so the caller can surface them to the user.
 */
export async function planSolution(opts: PlannerOptions): Promise<PlannerOutcome> {
    const raw = await callPlannerLLM(opts.client, opts.request);
    const plan = parseAndValidatePlan(raw);
    const manifest = await findAppManifest();
    const resolved = await resolveIds(plan, manifest);
    return { plan: resolved, manifest };
}

async function callPlannerLLM(client: OllamaClient, request: string): Promise<string> {
    const prompt = buildPlannerPrompt(request);
    // Two attempts: first the model often returns extra prose; we then
    // ask it to retry returning ONLY JSON.
    let response = await client.generate(prompt, SOLUTION_PLANNER_SYSTEM);
    if (!response) { throw new Error('Solution planner returned an empty response.'); }
    const extracted = extractJsonObject(response);
    if (extracted) { return extracted; }
    // Retry with a stricter nudge.
    const retryPrompt = `${prompt}\n\nIMPORTANT: respond with the JSON object only. No text before or after.`;
    response = await client.generate(retryPrompt, SOLUTION_PLANNER_SYSTEM);
    const retryExtracted = extractJsonObject(response);
    if (retryExtracted) { return retryExtracted; }
    throw new Error('Solution planner did not return valid JSON. Try rephrasing your request.');
}

/**
 * Pull the first balanced {...} block out of an arbitrary string. We do
 * a tiny brace counter that ignores braces inside strings so prose +
 * trailing notes do not break parsing.
 */
function extractJsonObject(text: string): string | undefined {
    const start = text.indexOf('{');
    if (start === -1) { return undefined; }
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            if (escape) { escape = false; continue; }
            if (c === '\\') { escape = true; continue; }
            if (c === '"') { inString = false; }
            continue;
        }
        if (c === '"') { inString = true; continue; }
        if (c === '{') { depth++; continue; }
        if (c === '}') {
            depth--;
            if (depth === 0) { return text.slice(start, i + 1); }
        }
    }
    return undefined;
}

function parseAndValidatePlan(rawJson: string): SolutionPlan {
    let parsed: any;
    try { parsed = JSON.parse(rawJson); }
    catch (e: any) { throw new Error(`Plan JSON is not parseable: ${e?.message ?? e}`); }
    if (!parsed || typeof parsed !== 'object') { throw new Error('Plan JSON is not an object.'); }
    if (!Array.isArray(parsed.objects) || parsed.objects.length === 0) {
        throw new Error('Plan must contain a non-empty "objects" array.');
    }
    const cleaned: PlannedObject[] = [];
    for (const raw of parsed.objects) {
        const cleanedObj = cleanObject(raw);
        if (cleanedObj) { cleaned.push(cleanedObj); }
    }
    if (cleaned.length === 0) {
        throw new Error('Plan contains no recognised object types.');
    }
    return {
        name: typeof parsed.name === 'string' ? parsed.name : 'Untitled Solution',
        summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
        objects: cleaned
    };
}

function cleanObject(raw: any): PlannedObject | undefined {
    if (!raw || typeof raw !== 'object') { return undefined; }
    const type = (raw.type ?? '').toString().toLowerCase();
    if (!VALID_TYPES.includes(type as AlObjectType)) { return undefined; }
    const name = (raw.name ?? '').toString().trim();
    if (!name) { return undefined; }
    const obj: PlannedObject = {
        type: type as AlObjectType,
        name,
        purpose: typeof raw.purpose === 'string' ? raw.purpose.trim() : undefined,
        pageType: typeof raw.pageType === 'string' ? raw.pageType.trim() : undefined,
        sourceTable: typeof raw.sourceTable === 'string' ? raw.sourceTable.trim() : undefined,
        extends: typeof raw.extends === 'string' ? raw.extends.trim() : undefined
    };
    if (Array.isArray(raw.fields)) {
        const fields = raw.fields
            .filter((f: any) => f && typeof f.name === 'string' && typeof f.type === 'string')
            .map((f: any) => ({ name: f.name.trim(), type: f.type.trim() }));
        if (fields.length > 0) { obj.fields = fields; }
    }
    if (Array.isArray(raw.procedures)) {
        const procs = raw.procedures
            .filter((p: any) => typeof p === 'string')
            .map((p: string) => p.trim())
            .filter((p: string) => p.length > 0);
        if (procs.length > 0) { obj.procedures = procs; }
    }
    return obj;
}

/**
 * Assign a free id to every object in the plan. IDs are scoped per
 * type (table 50100 doesn't conflict with page 50100), and we track
 * the ids handed out within this planning session so two objects of
 * the same type don't collide.
 */
async function resolveIds(
    plan: SolutionPlan,
    manifest: AppManifest | undefined
): Promise<ResolvedPlan> {
    // Pre-fetch the next free id per distinct type, then walk forward
    // within the session.
    const usedThisSession = new Map<AlObjectType, Set<number>>();
    const cursorByType = new Map<AlObjectType, number>();

    const resolved: ResolvedObject[] = [];
    for (const o of plan.objects) {
        let cursor = cursorByType.get(o.type);
        if (cursor === undefined) {
            const next = await suggestNextId(o.type, manifest);
            cursor = next?.id ?? 50100;
        }
        const usedSet = usedThisSession.get(o.type) ?? new Set<number>();
        while (usedSet.has(cursor)) { cursor++; }
        const id = cursor;
        usedSet.add(id);
        usedThisSession.set(o.type, usedSet);
        cursorByType.set(o.type, id + 1);

        resolved.push({
            ...o,
            id,
            suggestedFileName: suggestFileName(o, id)
        });
    }
    return {
        name: plan.name,
        summary: plan.summary,
        objects: resolved
    };
}

function suggestFileName(o: PlannedObject, _id: number): string {
    const suffix = TYPE_SUFFIX[o.type] ?? 'Object';
    const safe = sanitize(o.name);
    return `${safe}.${suffix}.al`;
}

function sanitize(name: string): string {
    return name
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .replace(/\s+/g, '');
}
