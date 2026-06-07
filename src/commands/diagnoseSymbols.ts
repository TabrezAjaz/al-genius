/**
 * Diagnostic helpers for symbol package indexing.
 *
 * Surfaces what AL Genius actually sees when it scans the workspace
 * `.alpackages` folder. Useful when the user reports "tables not
 * showing up in the Page wizard" - they can run this command to see
 * exactly which .app files were found and how many tables were
 * extracted from each.
 */

import * as vscode from 'vscode';
import { findSymbolPackages, describeAppPackage } from '../wizards/appTableReader';
import { scanAllTables } from '../wizards/tableScanner';

export async function diagnoseSymbolPackages(): Promise<void> {
    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'AL Genius: Diagnosing symbol packages...', cancellable: false },
        async () => {
            const lines: string[] = [];
            lines.push('# AL Genius - Symbol Package Diagnostic');
            lines.push('');
            lines.push(`Date: ${new Date().toISOString()}`);
            lines.push('');

            // Workspace folders.
            const folders = vscode.workspace.workspaceFolders ?? [];
            lines.push('## Workspace folders');
            if (folders.length === 0) {
                lines.push('_None - open a workspace first._');
            } else {
                for (const f of folders) {
                    lines.push(`- ${f.uri.fsPath}`);
                }
            }
            lines.push('');

            // .app discovery.
            const apps = await findSymbolPackages();
            lines.push('## .alpackages discovery');
            lines.push(`Pattern used: \`**/.alpackages/*.app\``);
            lines.push(`Files found: **${apps.length}**`);
            lines.push('');
            if (apps.length === 0) {
                lines.push('⚠️ No .app files matched. Possible reasons:');
                lines.push('- Workspace has no `.alpackages/` folder');
                lines.push('- Files are excluded by `files.exclude` setting');
                lines.push('- `.alpackages/` is outside any workspace folder');
                const doc = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'markdown' });
                await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
                return;
            }

            // Per-app deep diagnostic.
            lines.push('## Per-package deep diagnostic');
            lines.push('');
            for (const uri of apps) {
                const desc = await describeAppPackage(uri);
                lines.push(`### ${desc.fileName}`);
                lines.push(`- Size: ${Math.round(desc.sizeBytes / 1024)} KB`);
                lines.push(`- Path: \`${uri.fsPath}\``);
                lines.push(`- Entries in archive: **${desc.entries.length}**`);
                lines.push(`- \`.Table.al\` / \`.TableExt.al\` source files: **${desc.tableSourceFileCount}**`);
                if (desc.sampleTableFiles.length > 0) {
                    lines.push('  - First 10 table source files:');
                    for (const e of desc.sampleTableFiles) {
                        lines.push(`    - \`${e}\``);
                    }
                }
                lines.push(`- Tables extracted: **${desc.tableCount}**`);
                if (desc.parseError) {
                    lines.push(`- ⚠️ Parse error: ${desc.parseError}`);
                }
                if (desc.note) {
                    lines.push(`- ℹ️ Note: ${desc.note}`);
                }
                lines.push('');
            }

            // Merged scan.
            lines.push('## Merged view (scanAllTables)');
            const merged = await scanAllTables();
            lines.push(`Total tables visible to Page Wizard: **${merged.length}**`);
            lines.push('');
            if (merged.length > 0) {
                lines.push('### Sample (first 30)');
                lines.push('| Name | Kind | Source | Fields |');
                lines.push('|------|------|--------|--------|');
                for (const t of merged.slice(0, 30)) {
                    const source = t.relativePath.includes(':')
                        ? t.relativePath.split(':')[0].trim()
                        : 'Workspace';
                    lines.push(`| \`${t.name}\` | ${t.kind} | ${source} | ${t.fields.length} |`);
                }
            }

            // Search hint.
            lines.push('');
            lines.push('## Customer table check');
            const customer = merged.find(t => t.name.toLowerCase() === 'customer');
            if (customer) {
                lines.push(`✅ \`Customer\` table found in **${customer.relativePath}** with **${customer.fields.length}** fields.`);
                if (customer.fields.length > 0) {
                    lines.push(`Sample fields: ${customer.fields.slice(0, 12).map(f => `\`${f.name}\``).join(', ')}${customer.fields.length > 12 ? ', ...' : ''}`);
                }
            } else {
                lines.push('❌ `Customer` table NOT found in any symbol package or workspace.');
                lines.push('');
                lines.push('This usually means BC v22+ uses **binary symbols** instead of JSON. The `.app` archive contains a `NavxManifest.xml` but no `SymbolReference.json`. AL Genius currently reads only JSON symbols.');
            }

            // Display result.
            const doc = await vscode.workspace.openTextDocument({
                content: lines.join('\n'),
                language: 'markdown'
            });
            await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
        }
    );
}
