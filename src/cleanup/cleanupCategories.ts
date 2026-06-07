/**
 * Cleanup categories the AI can apply to an AL file in one pass.
 *
 * Inspired by the long list of code transforms in AL Code Outline but
 * deliberately distilled to the highest-impact ones. Each category has
 * a stable id (used to build the AI prompt), a user-facing title, a
 * short description, and an `enabledByDefault` flag for the multi-pick.
 */

export interface CleanupCategory {
    id: string;
    title: string;
    description: string;
    enabledByDefault: boolean;
}

export const CLEANUP_CATEGORIES: CleanupCategory[] = [
    {
        id: 'add-captions',
        title: 'Add missing Captions',
        description: 'Every page field, action, group, table field, and enum value gets a readable Caption.',
        enabledByDefault: true
    },
    {
        id: 'add-app-area',
        title: 'Add missing ApplicationArea',
        description: 'Every page field and action gets ApplicationArea = All (AA0228).',
        enabledByDefault: true
    },
    {
        id: 'add-tooltips',
        title: 'Add missing ToolTips',
        description: 'Every page field gets a ToolTip derived from its Caption.',
        enabledByDefault: true
    },
    {
        id: 'data-classification',
        title: 'Set DataClassification on tables',
        description: 'Promote uniform per-field DataClassification to table level; add default CustomerContent if missing.',
        enabledByDefault: true
    },
    {
        id: 'remove-unused-vars',
        title: 'Remove unused variables (AA0137)',
        description: 'Drop var entries that are never referenced inside the procedure body. Keeps parameters.',
        enabledByDefault: true
    },
    {
        id: 'fix-keyword-case',
        title: 'Fix keyword case',
        description: 'AL keywords (table, page, begin, end, var, procedure, ...) lower-cased; object refs keep PascalCase.',
        enabledByDefault: true
    },
    {
        id: 'sort-fields',
        title: 'Sort table fields by id',
        description: 'Reorder field declarations inside `fields { ... }` by their numeric id.',
        enabledByDefault: false
    },
    {
        id: 'sort-procedures',
        title: 'Sort procedures alphabetically',
        description: 'Reorder procedures within an object (preserving triggers in their natural order).',
        enabledByDefault: false
    },
    {
        id: 'remove-with',
        title: 'Remove `with` statements',
        description: 'Replace `with X do begin Y; end;` with explicit member access (X.Y;).',
        enabledByDefault: true
    },
    {
        id: 'remove-empty-triggers',
        title: 'Remove empty triggers',
        description: 'Delete triggers whose body is `begin end;` or contains only comments.',
        enabledByDefault: true
    },
    {
        id: 'add-rec-prefix',
        title: 'Add `Rec.` to page field expressions (AL0118)',
        description: 'Every page field source argument becomes `Rec.<Name>` to avoid AL0118 compile errors.',
        enabledByDefault: true
    },
    {
        id: 'add-proc-docs',
        title: 'Add XML doc comments to public procedures',
        description: 'Insert `/// <summary>` blocks above public procedures (skipped if already present).',
        enabledByDefault: false
    }
];

export function getCategoryById(id: string): CleanupCategory | undefined {
    return CLEANUP_CATEGORIES.find(c => c.id === id);
}
