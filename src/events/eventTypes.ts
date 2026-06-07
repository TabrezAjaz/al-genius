/**
 * Shared types for the Event Subscriber Generator feature.
 *
 * Workspace .al files are scanned for procedures annotated with
 * `[IntegrationEvent]`, `[BusinessEvent]`, or `[InternalEvent]`. Each
 * one becomes a PublishedEvent record that the user can later subscribe
 * to via an AI-generated subscriber procedure.
 */

import * as vscode from 'vscode';

export type EventKind = 'IntegrationEvent' | 'BusinessEvent' | 'InternalEvent';

export interface EventParameter {
    /** Raw declaration without the leading "var" / "temporary" keywords. */
    declaration: string;
    /** True when the parameter is declared with the `var` modifier. */
    isVar: boolean;
}

export interface PublishedEvent {
    /** The host object (codeunit / table / page / ...). */
    hostObjectType: 'codeunit' | 'table' | 'page' | 'report' | 'query' | 'xmlport';
    hostObjectId: number;
    hostObjectName: string;
    /** Event publisher type. */
    kind: EventKind;
    /** Event procedure name (e.g. "OnBeforePostSalesDoc"). */
    name: string;
    /** Parameter list as a single string for display. */
    parametersText: string;
    /** Structured parameter list. */
    parameters: EventParameter[];
    /** Source file where the publisher is declared. */
    uri: vscode.Uri;
    /** Line in the source file where the procedure begins (0-based). */
    line: number;
}
