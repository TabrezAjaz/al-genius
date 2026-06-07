/**
 * Shared interfaces for Solution Mode - the multi-object AL extension
 * builder. The flow has three stages and these types are the data
 * passed between them:
 *
 *   1. Planner   -> SolutionPlan        (JSON from LLM)
 *   2. Allocator -> ResolvedPlan        (plan + assigned ids + suggested file names)
 *   3. Executor  -> GeneratedObject[]   (one per object, with raw AL code)
 */

import { AlObjectType } from '../alFileParser';

export interface PlannedField {
    name: string;
    type: string;
}

export interface PlannedObject {
    type: AlObjectType;
    name: string;
    purpose?: string;
    /** Only for pages. */
    pageType?: string;
    /** Only for pages with a source table. */
    sourceTable?: string;
    /** Only for tables. */
    fields?: PlannedField[];
    /** Only for codeunits (optional list of procedure signatures). */
    procedures?: string[];
    /** Only for *extension objects. */
    extends?: string;
}

export interface SolutionPlan {
    name: string;
    summary?: string;
    objects: PlannedObject[];
}

export interface ResolvedObject extends PlannedObject {
    /** Assigned object id from the workspace's allowed range. */
    id: number;
    /** Suggested file name following BC conventions, e.g. "Student.Table.al". */
    suggestedFileName: string;
}

export interface ResolvedPlan {
    name: string;
    summary?: string;
    objects: ResolvedObject[];
}

export interface GeneratedObject {
    object: ResolvedObject;
    /** Raw AL code returned by the per-object generator (the `al` fenced
     *  block stripped to its inner contents). */
    code: string;
}
