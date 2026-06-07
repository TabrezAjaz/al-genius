/**
 * Assemble an AL event subscriber procedure given a PublishedEvent and
 * an AI-generated body. The output is a fragment ready to be dropped
 * into a codeunit by the existing fragment-insertion pipeline (see
 * alInserter.ts).
 *
 * Subscriber template:
 *   [EventSubscriber(ObjectType::Codeunit, Codeunit::"<HostName>", '<EventName>', '', false, false)]
 *   local procedure <HandlerName>(<copied params>)
 *   begin
 *       <AI-generated body>
 *   end;
 */

import { PublishedEvent } from './eventTypes';

/**
 * Map the host AL object type to the SubscriberObjectType reference
 * used in the EventSubscriber attribute. Table events bind via
 * `Database::"<table>"` while everything else uses the matching
 * `ObjectType::Codeunit / Page / Report / ...` enum.
 */
function objectTypeRef(host: PublishedEvent): { objectType: string; objectRef: string } {
    switch (host.hostObjectType) {
        case 'codeunit':
            return { objectType: 'Codeunit', objectRef: `Codeunit::"${host.hostObjectName}"` };
        case 'table':
            return { objectType: 'Table', objectRef: `Database::"${host.hostObjectName}"` };
        case 'page':
            return { objectType: 'Page', objectRef: `Page::"${host.hostObjectName}"` };
        case 'report':
            return { objectType: 'Report', objectRef: `Report::"${host.hostObjectName}"` };
        case 'query':
            return { objectType: 'Query', objectRef: `Query::"${host.hostObjectName}"` };
        case 'xmlport':
            return { objectType: 'Xmlport', objectRef: `Xmlport::"${host.hostObjectName}"` };
        default:
            return { objectType: 'Codeunit', objectRef: `Codeunit::"${host.hostObjectName}"` };
    }
}

/**
 * Reconstruct the parameter signature for the subscriber from the
 * publisher's parameter list, preserving the `var` modifier so by-ref
 * params stay by-ref.
 */
export function buildParameterList(event: PublishedEvent): string {
    if (event.parameters.length === 0) { return ''; }
    return event.parameters
        .map(p => `${p.isVar ? 'var ' : ''}${p.declaration}`)
        .join('; ');
}

export interface SubscriberAssemblyOptions {
    event: PublishedEvent;
    /** Procedure name on the subscriber side. Defaults to the event name. */
    handlerName?: string;
    /** Multi-line AL body that goes between `begin` and `end;`. */
    body: string;
    /** Optional one-line comment describing the subscriber's purpose. */
    purposeComment?: string;
}

/**
 * Build the complete subscriber procedure as a string. Indentation is
 * deliberately minimal - the existing alInserter re-indents the snippet
 * to match the host file's style on insert.
 */
export function buildSubscriberSnippet(opts: SubscriberAssemblyOptions): string {
    const { event } = opts;
    const handlerName = (opts.handlerName ?? event.name).trim() || event.name;
    const { objectType, objectRef } = objectTypeRef(event);
    const params = buildParameterList(event);

    const bodyLines = formatBody(opts.body);

    const lines: string[] = [];
    if (opts.purposeComment) {
        lines.push(`// ${opts.purposeComment}`);
    }
    lines.push(`[EventSubscriber(ObjectType::${objectType}, ${objectRef}, '${event.name}', '', false, false)]`);
    lines.push(`local procedure ${handlerName}(${params})`);
    lines.push(`begin`);
    for (const l of bodyLines) {
        lines.push(`    ${l}`);
    }
    lines.push(`end;`);
    return lines.join('\n');
}

/**
 * Normalise an AI-generated body: strip outer fences if present, split
 * on newlines, drop a trailing empty line. We deliberately do NOT trim
 * leading whitespace because the inserter will re-indent the whole
 * snippet relative to its insertion point.
 */
function formatBody(body: string): string[] {
    let txt = body.trim();
    // Strip ```al fences if the model added them.
    txt = txt.replace(/^```[a-zA-Z0-9]*\s*\n?/, '');
    txt = txt.replace(/\n?```\s*$/, '');
    if (!txt) { return ['// TODO: implement subscriber logic']; }
    return txt.split(/\r?\n/);
}
