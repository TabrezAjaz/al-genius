/**
 * Webview-based form for the Page Wizard.
 *
 * Single-screen alternative to the 11-step QuickPick flow. The form
 * shows/hides sections dynamically based on the chosen PageType:
 *   - Source Table + Fields hidden for RoleCenter / NavigatePage /
 *     HeadlinePart / ConfirmationDialog
 *   - Card Page ID + Editable only shown for List / Worksheet
 *
 * Workspace tables (scanned via tableScanner.ts) are injected as a
 * datalist for source-table auto-complete with field discovery.
 */

import * as vscode from 'vscode';
import { findAppManifest, suggestNextId, AppManifest } from './objectIdAllocator';
import { buildPagePrompt } from './promptBuilder';
import { scanAllTables, ScannedTable } from './tableScanner';

export interface PageFormResult {
    prompt: string;
    summary: string;
}

interface FormSubmit {
    pageType: string;
    objectId: number;
    name: string;
    sourceTable: string;
    fields: string[];
    applicationArea: string;
    usageCategory: string;
    caption: string;
    cardPageId: number | null;
    editable: boolean;
    actions: string[];
    addFactBoxes: boolean;
    extras: string;
}

const PAGE_TYPES = [
    { value: 'Card',               needsSource: true,  needsFields: true,  defUsage: 'None' },
    { value: 'List',               needsSource: true,  needsFields: true,  defUsage: 'Lists' },
    { value: 'Document',           needsSource: true,  needsFields: true,  defUsage: 'Documents' },
    { value: 'ListPart',           needsSource: true,  needsFields: true,  defUsage: 'None' },
    { value: 'CardPart',           needsSource: true,  needsFields: true,  defUsage: 'None' },
    { value: 'Worksheet',          needsSource: true,  needsFields: true,  defUsage: 'Tasks' },
    { value: 'ConfirmationDialog', needsSource: false, needsFields: false, defUsage: 'None' },
    { value: 'StandardDialog',     needsSource: true,  needsFields: true,  defUsage: 'None' },
    { value: 'NavigatePage',       needsSource: false, needsFields: false, defUsage: 'None' },
    { value: 'RoleCenter',         needsSource: false, needsFields: false, defUsage: 'None' },
    { value: 'API',                needsSource: true,  needsFields: true,  defUsage: 'None' },
    { value: 'HeadlinePart',       needsSource: false, needsFields: false, defUsage: 'None' }
];

const APPLICATION_AREAS = ['All', 'Basic', 'Suite', 'Manufacturing', 'Service', 'FixedAssets', 'Jobs', 'Warehouse', 'Inventory', 'Assembly', 'Location'];
const USAGE_CATEGORIES = ['None', 'Lists', 'Tasks', 'ReportsAndAnalysis', 'Documents', 'History', 'Administration'];

const COMMON_ACTIONS = [
    { value: 'New',                   desc: 'Create a new record' },
    { value: 'Edit',                  desc: 'Open linked card to edit' },
    { value: 'View',                  desc: 'Open linked card read-only' },
    { value: 'Delete',                desc: 'Delete selected record(s)' },
    { value: 'Post',                  desc: 'Post the document' },
    { value: 'Preview Posting',       desc: 'Preview without committing' },
    { value: 'Reopen',                desc: 'Reopen released document' },
    { value: 'Release',               desc: 'Release for processing' },
    { value: 'Approve',               desc: 'Approve workflow request' },
    { value: 'Reject',                desc: 'Reject workflow request' },
    { value: 'Send Approval Request', desc: 'Submit for approval' },
    { value: 'Print',                 desc: 'Run standard report layout' },
    { value: 'Navigate',              desc: 'Find related entries' },
    { value: 'Refresh',               desc: 'Reload from database' }
];

export async function runPageFormWizard(extensionUri: vscode.Uri): Promise<PageFormResult | undefined> {
    const manifest = await findAppManifest();
    const idSuggestion = await suggestNextId('page', manifest);

    // Scan workspace tables AND .alpackages symbol packages so the picker
    // can offer BC base-app tables (Customer, Vendor, Item, Sales Header, etc.).
    const tables = await scanAllTables();

    return new Promise<PageFormResult | undefined>((resolve) => {
        const panel = vscode.window.createWebviewPanel(
            'alGenius.pageForm',
            'New Page (Form)',
            { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );

        let resolved = false;
        const safeResolve = (v: PageFormResult | undefined) => {
            if (!resolved) {
                resolved = true;
                resolve(v);
                panel.dispose();
            }
        };

        panel.webview.html = renderHtml(manifest, idSuggestion?.id ?? 50100, tables);

        panel.webview.onDidReceiveMessage((data: any) => {
            if (data?.type === 'cancel') { safeResolve(undefined); return; }
            if (data?.type === 'submit' && data.payload) {
                const result = buildResult(data.payload as FormSubmit);
                if (typeof result === 'string') {
                    panel.webview.postMessage({ type: 'validationError', message: result });
                    return;
                }
                safeResolve(result);
            }
        });

        panel.onDidDispose(() => safeResolve(undefined));
    });
}

function buildResult(p: FormSubmit): PageFormResult | string {
    if (!p.pageType) { return 'Page type is required.'; }
    if (!p.name?.trim()) { return 'Page name is required.'; }
    if (p.name.length > 30) { return 'AL page names are limited to 30 characters.'; }
    if (!Number.isInteger(p.objectId) || p.objectId <= 0) { return 'Object id must be a positive integer.'; }

    const meta = PAGE_TYPES.find(t => t.value === p.pageType);
    if (meta?.needsSource && !p.sourceTable?.trim()) {
        return `Source table is required for PageType ${p.pageType}.`;
    }

    const fields = (p.fields || []).filter(f => !!f && f.trim().length > 0);
    if (meta?.needsFields && fields.length === 0) {
        return `At least one field is required for PageType ${p.pageType}.`;
    }

    const prompt = buildPagePrompt({
        id: p.objectId,
        name: p.name.trim(),
        pageType: p.pageType,
        sourceTable: p.sourceTable?.trim() || undefined,
        fields: fields.length > 0 ? fields : undefined,
        applicationArea: p.applicationArea || 'All',
        usageCategory: p.usageCategory || meta?.defUsage || 'None',
        caption: p.caption?.trim() || undefined,
        cardPageId: typeof p.cardPageId === 'number' && p.cardPageId > 0 ? p.cardPageId : undefined,
        editable: typeof p.editable === 'boolean' ? p.editable : undefined,
        actions: (p.actions || []).filter(a => !!a),
        addFactBoxes: !!p.addFactBoxes,
        extras: p.extras?.trim() || undefined
    });

    const summary = `${p.pageType} page "${p.name}"${p.sourceTable ? ' over ' + p.sourceTable : ''}`;
    return { prompt, summary };
}

// ------------------------------------------------------------------
// HTML
// ------------------------------------------------------------------

function renderHtml(manifest: AppManifest | undefined, suggestedId: number, tables: ScannedTable[]): string {
    const rangeText = manifest
        ? manifest.ranges.map(r => `${r.from}..${r.to}`).join(', ')
        : '50000..99999';

    // Pre-serialise minimal table data for the client (name + fields + source label).
    const tableSummaries = tables.map(t => ({
        name: t.name,
        fields: (t.fields || []).map(f => f.name),
        // relativePath holds either the workspace path or "Base App: <Name>" tag.
        source: t.relativePath
    }));

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>New Page</title>
<style>
:root {
  --bg: var(--vscode-editor-background);
  --fg: var(--vscode-foreground);
  --muted: var(--vscode-descriptionForeground);
  --border: var(--vscode-panel-border);
  --input-bg: var(--vscode-input-background);
  --input-fg: var(--vscode-input-foreground);
  --input-border: var(--vscode-input-border, var(--border));
  --btn-bg: var(--vscode-button-background);
  --btn-fg: var(--vscode-button-foreground);
  --btn-hover: var(--vscode-button-hoverBackground);
  --btn-sec-bg: var(--vscode-button-secondaryBackground, transparent);
  --btn-sec-fg: var(--vscode-button-secondaryForeground, var(--fg));
  --accent: var(--vscode-focusBorder);
  --danger: var(--vscode-errorForeground);
  --row-bg: var(--vscode-list-hoverBackground);
}
* { box-sizing: border-box; }
body { margin:0; padding:0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size,13px); background: var(--bg); color: var(--fg); }
.container { max-width: 1040px; margin: 0 auto; padding: 24px 28px 48px; }
h1 { font-size: 22px; margin: 0 0 4px 0; display:flex; align-items:center; gap:10px; }
.subtitle { color: var(--muted); margin-bottom: 22px; font-size: 13px; }

.section { border:1px solid var(--border); border-radius:8px; padding:16px 18px; margin-bottom:16px; background: var(--bg); }
.section h2 { font-size:14px; font-weight:600; margin:0 0 12px 0; padding-bottom:8px; border-bottom:1px solid var(--border); color: var(--accent); }
.section.hidden { display:none; }

.grid-2 { display:grid; grid-template-columns: 1fr 1fr; gap:14px; }
.grid-3 { display:grid; grid-template-columns: 1fr 1fr 1fr; gap:14px; }
.grid-4 { display:grid; grid-template-columns: repeat(4, 1fr); gap:14px; }
.form-row { display:flex; flex-direction:column; gap:4px; }
.form-row label { font-size:12px; color: var(--muted); font-weight:500; }
.form-row .hint { font-size:11px; color: var(--muted); margin-top:2px; }

input[type="text"], input[type="number"], select, textarea {
  width:100%; padding:6px 10px; background: var(--input-bg); color: var(--input-fg);
  border:1px solid var(--input-border); border-radius:4px; font-family:inherit; font-size:13px; outline:none;
}
input:focus, select:focus, textarea:focus { border-color: var(--accent); }
textarea { resize: vertical; min-height: 60px; font-family: var(--vscode-editor-font-family); }

.checkbox-row { display:flex; align-items:center; gap:6px; font-size:12px; }
.checkbox-row input { width:auto; }

.chip-list { display:flex; flex-wrap:wrap; gap:6px; margin-top:4px; }
.chip {
  display:inline-flex; align-items:center; gap:6px;
  padding:4px 10px; border:1px solid var(--border); border-radius:999px;
  font-size:12px; cursor:pointer; user-select:none;
  background: var(--bg); color: var(--fg);
  transition: all .15s;
}
.chip:hover { background: var(--row-bg); }
.chip.selected { background: var(--accent); color: white; border-color: var(--accent); }
.chip-tooltip { font-size:11px; color: var(--muted); margin-left:4px; }

.field-pick-area {
  border:1px solid var(--input-border); border-radius:4px;
  padding:8px 10px; min-height:60px; max-height:200px; overflow-y:auto;
  background: var(--input-bg);
}
.field-pick-empty { color: var(--muted); font-size:12px; padding:8px; text-align:center; }
.field-chip {
  display:inline-flex; align-items:center; gap:4px;
  padding:3px 9px; margin:3px; border:1px solid var(--border); border-radius:14px;
  font-size:12px; cursor:pointer; font-family: var(--vscode-editor-font-family);
  background: var(--bg);
}
.field-chip.selected { background: var(--accent); color: white; border-color: var(--accent); }

.icon-btn {
  background:none; border:1px solid var(--border); color: var(--fg);
  border-radius:4px; cursor:pointer; padding:5px 9px; font-size:12px; transition: all .15s;
}
.icon-btn:hover { background: var(--row-bg); }
.icon-btn.danger:hover { color: var(--danger); border-color: var(--danger); }

.footer {
  display:flex; justify-content:flex-end; gap:10px; padding-top:18px;
  border-top:1px solid var(--border); margin-top:24px; position:sticky; bottom:0; background: var(--bg); padding-bottom:8px;
}
.btn { padding:8px 18px; border-radius:4px; font-size:13px; cursor:pointer; border:none; font-weight:500; }
.btn-primary { background: var(--btn-bg); color: var(--btn-fg); }
.btn-primary:hover { background: var(--btn-hover); }
.btn-secondary { background: var(--btn-sec-bg); color: var(--btn-sec-fg); border:1px solid var(--border); }
.btn-secondary:hover { background: var(--row-bg); }

.validation-banner {
  background: rgba(255,100,100,0.12); border-left:3px solid var(--danger); color: var(--danger);
  padding:10px 14px; border-radius:4px; margin-bottom:14px; font-size:13px; display:none;
}
.validation-banner.show { display:block; }

.helper-text { font-size:11px; color: var(--muted); }
.add-bar { margin-top:10px; display:flex; gap:8px; align-items:center; }
.add-bar button {
  background: var(--btn-sec-bg); color: var(--btn-sec-fg); border:1px solid var(--border);
  padding:5px 12px; border-radius:4px; cursor:pointer; font-size:12px;
}
.add-bar button:hover { background: var(--row-bg); }

/* Searchable table dropdown */
.table-dropdown {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  max-height: 280px;
  overflow-y: auto;
  background: var(--input-bg);
  border: 1px solid var(--accent);
  border-radius: 0 0 4px 4px;
  z-index: 100;
  box-shadow: 0 4px 12px rgba(0,0,0,0.3);
  margin-top: -1px;
}
.table-dropdown-item {
  padding: 8px 12px;
  cursor: pointer;
  font-size: 13px;
  border-bottom: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.table-dropdown-item:last-child { border-bottom: none; }
.table-dropdown-item:hover, .table-dropdown-item.active {
  background: var(--accent);
  color: white;
}
.table-dropdown-item .source-tag {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 8px;
  background: var(--row-bg);
  color: var(--muted);
  margin-left: 8px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.table-dropdown-item.active .source-tag { background: rgba(255,255,255,0.2); color: white; }
.table-dropdown-empty {
  padding: 12px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}
</style>
</head>
<body>
  <div class="container">
    <h1>📄 New Page</h1>
    <div class="subtitle">Fill in once, generate in one click. Object ID range: <strong>${rangeText}</strong> &nbsp;\u2022&nbsp; Tables available: <strong>${tableSummaries.length}</strong> (workspace + Microsoft symbol packages)</div>

    <div class="validation-banner" id="validationBanner"></div>

    <!-- ============ TYPE + BASICS ============ -->
    <div class="section">
      <h2>Page Basics</h2>
      <div class="grid-4">
        <div class="form-row">
          <label for="pageType">Page Type *</label>
          <select id="pageType">
            ${PAGE_TYPES.map(t => `<option value="${t.value}">${t.value}</option>`).join('')}
          </select>
        </div>
        <div class="form-row">
          <label for="objectId">Object ID *</label>
          <input type="number" id="objectId" value="${suggestedId}" min="1" />
        </div>
        <div class="form-row" style="grid-column: span 2;">
          <label for="name">Page Name *</label>
          <input type="text" id="name" placeholder="e.g. Customer Card, Sales Order List" maxlength="30" />
        </div>
      </div>

      <div class="grid-2" style="margin-top: 12px;">
        <div class="form-row">
          <label for="caption">Caption (optional)</label>
          <input type="text" id="caption" placeholder="Defaults to Page Name" />
        </div>
        <div class="form-row">
          <label for="applicationArea">Application Area</label>
          <select id="applicationArea">
            ${APPLICATION_AREAS.map(a => `<option value="${a}" ${a === 'All' ? 'selected' : ''}>${a}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="grid-2" style="margin-top: 12px;">
        <div class="form-row">
          <label for="usageCategory">Usage Category</label>
          <select id="usageCategory">
            ${USAGE_CATEGORIES.map(u => `<option value="${u}">${u}</option>`).join('')}
          </select>
          <span class="hint">Auto-suggested by Page Type</span>
        </div>
        <div class="form-row" id="cardPageIdRow">
          <label for="cardPageId">Card Page ID (List only)</label>
          <input type="number" id="cardPageId" min="1" placeholder="e.g. 50101" />
          <span class="hint">Used by View/Edit action</span>
        </div>
      </div>

      <div class="checkbox-row" style="margin-top: 12px;" id="editableRow">
        <input type="checkbox" id="editable" />
        <label for="editable">Editable = true (List / Worksheet pages)</label>
      </div>
      <div class="checkbox-row" style="margin-top: 8px;">
        <input type="checkbox" id="addFactBoxes" />
        <label for="addFactBoxes">Add an <code>area(FactBoxes)</code> with related-record FactBoxes</label>
      </div>
    </div>

    <!-- ============ SOURCE TABLE ============ -->
    <div class="section" id="sourceTableSection">
      <h2>Source Table</h2>
      <div class="form-row" style="position: relative;">
        <label for="sourceTable">Source table name *</label>
        <input type="text" id="sourceTable" placeholder="Start typing... (e.g. Customer, Item, Sales Header)" autocomplete="off" />
        <div id="tableDropdown" class="table-dropdown" style="display:none;"></div>
        <span class="hint" id="tableCountHint">${tableSummaries.length} tables loaded (workspace + .alpackages). Start typing to filter.</span>
      </div>
    </div>

    <!-- ============ FIELDS ============ -->
    <div class="section" id="fieldsSection">
      <h2>Fields</h2>
      <div class="form-row">
        <label>Pick fields (click chips to toggle)</label>
        <div class="field-pick-area" id="fieldPickArea">
          <div class="field-pick-empty">Pick a Source Table above to see its fields. You can also type custom field names below.</div>
        </div>
        <span class="hint">Selected fields will appear in the page layout in the order you click them.</span>
      </div>

      <div class="form-row" style="margin-top: 10px;">
        <label for="customFields">Custom fields (comma-separated, optional)</label>
        <input type="text" id="customFields" placeholder="e.g. Total Amount, Status, Created At" />
      </div>
    </div>

    <!-- ============ ACTIONS ============ -->
    <div class="section">
      <h2>Actions (optional)</h2>
      <div class="chip-list" id="actionsList">
        ${COMMON_ACTIONS.map(a => `<span class="chip" data-action="${escapeAttr(a.value)}" title="${escapeAttr(a.desc)}">${escapeHtml(a.value)}</span>`).join('')}
      </div>

      <div class="form-row" style="margin-top: 12px;">
        <label for="customActions">Custom actions (comma-separated)</label>
        <input type="text" id="customActions" placeholder="e.g. Recalculate Bonus, Send to ERP" />
      </div>
    </div>

    <!-- ============ EXTRAS ============ -->
    <div class="section">
      <h2>Extras (optional)</h2>
      <div class="form-row">
        <label for="extras">Additional requirements</label>
        <textarea id="extras" placeholder="e.g. Group fields under General and Address FastTabs. Add a promoted Print action. Show only customers from current company."></textarea>
      </div>
    </div>

    <!-- ============ FOOTER ============ -->
    <div class="footer">
      <button type="button" class="btn btn-secondary" id="cancelBtn">Cancel</button>
      <button type="button" class="btn btn-primary" id="generateBtn">\u2728 Generate Page</button>
    </div>
  </div>

<script>
const vscode = acquireVsCodeApi();

const PAGE_TYPES = ${JSON.stringify(PAGE_TYPES)};
const WORKSPACE_TABLES = ${JSON.stringify(tableSummaries)};

const state = {
  selectedActions: new Set(),
  selectedFields: []  // ordered array
};

function escapeHtml(s) {
  if (!s) return '';
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function getMeta(type) { return PAGE_TYPES.find(t => t.value === type); }

function applyTypeVisibility() {
  const type = document.getElementById('pageType').value;
  const meta = getMeta(type);
  document.getElementById('sourceTableSection').classList.toggle('hidden', !meta?.needsSource);
  document.getElementById('fieldsSection').classList.toggle('hidden', !meta?.needsFields);
  document.getElementById('cardPageIdRow').style.display = type === 'List' ? '' : 'none';
  document.getElementById('editableRow').style.display = (type === 'List' || type === 'Worksheet') ? '' : 'none';
  // Smart default Usage Category
  if (meta?.defUsage) document.getElementById('usageCategory').value = meta.defUsage;
}

function renderFieldChips() {
  const tableName = document.getElementById('sourceTable').value.trim();
  // Case-insensitive match so users typing "customer" still match "Customer".
  const t = WORKSPACE_TABLES.find(x => x.name.toLowerCase() === tableName.toLowerCase());
  const area = document.getElementById('fieldPickArea');
  area.innerHTML = '';
  if (!t || !t.fields || t.fields.length === 0) {
    if (tableName && WORKSPACE_TABLES.length > 0) {
      area.innerHTML = '<div class="field-pick-empty">No exact table match for "' + escapeHtml(tableName) + '". Pick from the dropdown above, or use Custom fields below.</div>';
    } else {
      area.innerHTML = '<div class="field-pick-empty">Pick a Source Table above to see its fields. You can also use Custom fields below.</div>';
    }
    return;
  }
  t.fields.forEach(f => {
    const chip = document.createElement('span');
    chip.className = 'field-chip' + (state.selectedFields.includes(f) ? ' selected' : '');
    chip.textContent = f;
    chip.addEventListener('click', () => {
      const idx = state.selectedFields.indexOf(f);
      if (idx >= 0) state.selectedFields.splice(idx, 1);
      else state.selectedFields.push(f);
      renderFieldChips();
    });
    area.appendChild(chip);
  });
}

// ---- Searchable Source Table dropdown ----
function getSourceLabel(t) {
  if (!t.source) return 'WORKSPACE';
  if (t.source.includes(':')) return t.source.split(':')[0].trim().toUpperCase();
  return 'WORKSPACE';
}

function renderTableDropdown(query) {
  const dropdown = document.getElementById('tableDropdown');
  const q = (query || '').trim().toLowerCase();
  let matches;
  if (!q) {
    // Empty query: show first 50 alphabetically.
    matches = WORKSPACE_TABLES.slice(0, 50);
  } else {
    matches = WORKSPACE_TABLES
      .filter(t => t.name.toLowerCase().includes(q))
      .slice(0, 100);
    // Boost exact prefix matches to the top.
    matches.sort((a, b) => {
      const aPrefix = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bPrefix = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return a.name.localeCompare(b.name);
    });
  }

  dropdown.innerHTML = '';
  if (matches.length === 0) {
    dropdown.innerHTML = '<div class="table-dropdown-empty">No tables match "' + escapeHtml(query) + '". You can still type a custom name.</div>';
  } else {
    matches.forEach((t, i) => {
      const item = document.createElement('div');
      item.className = 'table-dropdown-item' + (i === 0 ? ' active' : '');
      item.innerHTML = '<span>' + escapeHtml(t.name) + '</span><span class="source-tag">' + escapeHtml(getSourceLabel(t)) + '</span>';
      item.addEventListener('mousedown', (e) => {
        // mousedown (not click) so it fires before blur hides the dropdown.
        e.preventDefault();
        document.getElementById('sourceTable').value = t.name;
        hideTableDropdown();
        state.selectedFields = [];
        renderFieldChips();
      });
      dropdown.appendChild(item);
    });
  }
  dropdown.style.display = 'block';
}

function hideTableDropdown() {
  document.getElementById('tableDropdown').style.display = 'none';
}

document.getElementById('pageType').addEventListener('change', applyTypeVisibility);

const sourceTableInput = document.getElementById('sourceTable');
sourceTableInput.addEventListener('input', (e) => {
  state.selectedFields = []; // reset when table changes
  renderTableDropdown(e.target.value);
  renderFieldChips();
});
sourceTableInput.addEventListener('focus', (e) => {
  renderTableDropdown(e.target.value);
});
sourceTableInput.addEventListener('blur', () => {
  // small delay so click on dropdown item is captured first
  setTimeout(hideTableDropdown, 150);
});
sourceTableInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { hideTableDropdown(); }
  if (e.key === 'Enter') {
    const active = document.querySelector('.table-dropdown-item.active');
    if (active) {
      e.preventDefault();
      const name = active.querySelector('span').textContent;
      sourceTableInput.value = name;
      hideTableDropdown();
      state.selectedFields = [];
      renderFieldChips();
    }
  }
});

document.querySelectorAll('#actionsList .chip').forEach(c => {
  c.addEventListener('click', () => {
    const a = c.getAttribute('data-action');
    if (state.selectedActions.has(a)) { state.selectedActions.delete(a); c.classList.remove('selected'); }
    else { state.selectedActions.add(a); c.classList.add('selected'); }
  });
});

function showError(msg) {
  const b = document.getElementById('validationBanner');
  b.textContent = msg; b.classList.add('show');
  setTimeout(() => b.classList.remove('show'), 4500);
}

document.getElementById('cancelBtn').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
document.getElementById('generateBtn').addEventListener('click', () => {
  const custom = document.getElementById('customFields').value.split(',').map(s => s.trim()).filter(Boolean);
  const customActions = document.getElementById('customActions').value.split(',').map(s => s.trim()).filter(Boolean);
  const allFields = [...state.selectedFields, ...custom];
  const allActions = [...Array.from(state.selectedActions), ...customActions];

  const cardPageRaw = document.getElementById('cardPageId').value;
  const cardPageId = cardPageRaw ? parseInt(cardPageRaw, 10) : null;

  const payload = {
    pageType: document.getElementById('pageType').value,
    objectId: parseInt(document.getElementById('objectId').value, 10),
    name: document.getElementById('name').value,
    sourceTable: document.getElementById('sourceTable').value,
    fields: allFields,
    applicationArea: document.getElementById('applicationArea').value,
    usageCategory: document.getElementById('usageCategory').value,
    caption: document.getElementById('caption').value,
    cardPageId,
    editable: document.getElementById('editable').checked,
    actions: allActions,
    addFactBoxes: document.getElementById('addFactBoxes').checked,
    extras: document.getElementById('extras').value
  };
  vscode.postMessage({ type: 'submit', payload });
});

window.addEventListener('message', e => {
  if (e.data?.type === 'validationError') showError(e.data.message);
});

// Initial render
applyTypeVisibility();
renderFieldChips();
setTimeout(() => document.getElementById('name').focus(), 100);
</script>
</body>
</html>`;
}

function escapeAttr(s: string): string {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function escapeHtml(s: string): string {
    return escapeAttr(s);
}
