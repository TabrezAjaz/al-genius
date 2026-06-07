/**
 * Webview-based form for the Table Wizard.
 *
 * Replaces the sequential InputBox/QuickPick flow with a single rich
 * form where the user can fill / edit every field in any order, see
 * everything at once, and only submit when they're satisfied.
 *
 * The form posts a `submit` message back to the host with a structured
 * payload that is fed into the existing `buildTablePrompt(spec)`.
 */

import * as vscode from 'vscode';
import { findAppManifest, suggestNextId, AppManifest } from './objectIdAllocator';
import { buildTablePrompt, FieldSpec } from './promptBuilder';

export interface TableFormResult {
    /** Final LLM-ready prompt. */
    prompt: string;
}

interface FormFieldRow {
    id: number;
    name: string;
    type: string;          // raw AL type string e.g. "Code[20]", "Text[100]", "Decimal", "Enum \"MyEnum\""
    caption: string;
    dataClassification: string;
    notBlank: boolean;
    notMandatory: boolean;
}

interface FormSubmit {
    objectId: number;
    name: string;
    caption: string;
    description: string;
    dataClassification: string;
    primaryKeyFieldIds: number[];
    fields: FormFieldRow[];
    extras: string;
}

export async function runTableFormWizard(extensionUri: vscode.Uri): Promise<TableFormResult | undefined> {
    const manifest = await findAppManifest();
    const idSuggestion = await suggestNextId('table', manifest);

    return new Promise<TableFormResult | undefined>((resolve) => {
        const panel = vscode.window.createWebviewPanel(
            'alGenius.tableForm',
            'New Table (Form)',
            { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );

        let resolved = false;
        const safeResolve = (val: TableFormResult | undefined) => {
            if (!resolved) {
                resolved = true;
                resolve(val);
                panel.dispose();
            }
        };

        panel.webview.html = renderHtml(manifest, idSuggestion?.id ?? 50100);

        panel.webview.onDidReceiveMessage((data: any) => {
            if (data?.type === 'cancel') {
                safeResolve(undefined);
                return;
            }
            if (data?.type === 'submit' && data.payload) {
                const payload = data.payload as FormSubmit;
                const result = buildResult(payload);
                if (typeof result === 'string') {
                    panel.webview.postMessage({ type: 'validationError', message: result });
                    return;
                }
                safeResolve({ prompt: result.prompt });
            }
        });

        panel.onDidDispose(() => safeResolve(undefined));
    });
}

function buildResult(payload: FormSubmit): { prompt: string } | string {
    if (!payload.name || !payload.name.trim()) {
        return 'Table name is required.';
    }
    if (payload.name.length > 30) {
        return 'AL table names are limited to 30 characters.';
    }
    if (!Number.isInteger(payload.objectId) || payload.objectId <= 0) {
        return 'Object id must be a positive integer.';
    }
    const validFields = payload.fields.filter(f => f.name && f.name.trim() && f.type && f.type.trim());
    if (validFields.length === 0) {
        return 'Add at least one field.';
    }

    const fieldSpecs: FieldSpec[] = validFields.map(f => ({
        name: f.name.trim(),
        type: f.type.trim()
    }));

    // Build an "extras" block from the structured form choices so the
    // existing buildTablePrompt() picks them up without schema changes.
    const extraLines: string[] = [];
    if (payload.caption && payload.caption.trim()) {
        extraLines.push(`- Table Caption: ${payload.caption.trim()}`);
    }
    if (payload.description && payload.description.trim()) {
        extraLines.push(`- Purpose / description: ${payload.description.trim()}`);
    }
    if (payload.dataClassification && payload.dataClassification.trim()) {
        extraLines.push(`- Use DataClassification = ${payload.dataClassification.trim()} at the table level.`);
    }
    if (payload.primaryKeyFieldIds && payload.primaryKeyFieldIds.length > 0) {
        const keyNames = payload.primaryKeyFieldIds
            .map(id => validFields.find(f => f.id === id)?.name)
            .filter((n): n is string => !!n);
        if (keyNames.length > 0) {
            extraLines.push(`- Primary key columns: ${keyNames.map(n => `"${n}"`).join(', ')} (clustered).`);
        }
    }
    const perFieldRules: string[] = [];
    for (const f of validFields) {
        const parts: string[] = [];
        if (f.caption && f.caption.trim() && f.caption.trim() !== f.name.trim()) {
            parts.push(`Caption = '${f.caption.trim()}'`);
        }
        if (f.dataClassification && f.dataClassification.trim()) {
            parts.push(`DataClassification = ${f.dataClassification.trim()}`);
        }
        if (f.notBlank) { parts.push(`NotBlank = true`); }
        if (f.notMandatory === false) { /* default mandatory false in AL, no-op */ }
        if (parts.length > 0) {
            perFieldRules.push(`    - On field "${f.name}": ${parts.join('; ')}`);
        }
    }
    if (perFieldRules.length > 0) {
        extraLines.push('- Apply these per-field properties:');
        extraLines.push(...perFieldRules);
    }
    if (payload.extras && payload.extras.trim()) {
        extraLines.push(`- Additional requirements: ${payload.extras.trim()}`);
    }

    const prompt = buildTablePrompt({
        id: payload.objectId,
        name: payload.name.trim(),
        fields: fieldSpecs,
        extras: extraLines.length > 0 ? extraLines.join('\n') : undefined
    });

    return { prompt };
}

// ------------------------------------------------------------------
// HTML
// ------------------------------------------------------------------

const AL_TYPES = [
    'Code[10]', 'Code[20]', 'Code[30]', 'Code[50]',
    'Text[30]', 'Text[50]', 'Text[100]', 'Text[250]',
    'Integer', 'BigInteger',
    'Decimal',
    'Boolean',
    'Date', 'Time', 'DateTime', 'Duration',
    'Guid',
    'Blob',
    'Option',
    'Enum',
    'RecordId'
];

const DATA_CLASSIFICATIONS = [
    'CustomerContent',
    'OrganizationIdentifiableInformation',
    'EndUserIdentifiableInformation',
    'EndUserPseudonymousIdentifiers',
    'AccountData',
    'CustomerEducationContent',
    'SystemMetadata',
    'ToBeClassified'
];

function renderHtml(manifest: AppManifest | undefined, suggestedId: number): string {
    const rangeText = manifest
        ? manifest.ranges.map(r => `${r.from}..${r.to}`).join(', ')
        : '50000..99999';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>New Table</title>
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
body {
  margin: 0; padding: 0;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  background: var(--bg);
  color: var(--fg);
}
.container { max-width: 980px; margin: 0 auto; padding: 24px 28px 48px; }
h1 {
  font-size: 22px;
  margin: 0 0 4px 0;
  display: flex; align-items: center; gap: 10px;
}
.subtitle { color: var(--muted); margin-bottom: 22px; font-size: 13px; }

.section {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px 18px;
  margin-bottom: 16px;
  background: var(--bg);
}
.section h2 {
  font-size: 14px;
  font-weight: 600;
  margin: 0 0 12px 0;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
  color: var(--accent);
}

.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 14px; }

.form-row { display: flex; flex-direction: column; gap: 4px; }
.form-row label { font-size: 12px; color: var(--muted); font-weight: 500; }
.form-row .hint { font-size: 11px; color: var(--muted); margin-top: 2px; }

input[type="text"], input[type="number"], select, textarea {
  width: 100%;
  padding: 6px 10px;
  background: var(--input-bg);
  color: var(--input-fg);
  border: 1px solid var(--input-border);
  border-radius: 4px;
  font-family: inherit;
  font-size: 13px;
  outline: none;
}
input:focus, select:focus, textarea:focus { border-color: var(--accent); }
textarea { resize: vertical; min-height: 60px; font-family: var(--vscode-editor-font-family); }

.checkbox-row {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px;
}
.checkbox-row input { width: auto; }

/* Field table */
.fields-table {
  width: 100%;
  border-collapse: collapse;
}
.fields-table th {
  text-align: left;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.5px;
  padding: 8px 6px;
  border-bottom: 1px solid var(--border);
}
.fields-table td {
  padding: 6px 4px;
  vertical-align: middle;
}
.fields-table tr:hover td { background: var(--row-bg); }
.fields-table input, .fields-table select { padding: 4px 8px; font-size: 12px; }

.field-name-input { font-weight: 500; }
.field-actions { white-space: nowrap; }
.icon-btn {
  background: none;
  border: 1px solid var(--border);
  color: var(--fg);
  border-radius: 4px;
  cursor: pointer;
  padding: 4px 8px;
  font-size: 12px;
  margin-left: 4px;
  transition: all 0.15s;
}
.icon-btn:hover { background: var(--row-bg); }
.icon-btn.danger:hover { color: var(--danger); border-color: var(--danger); }
.icon-btn.pk.active { background: var(--accent); color: white; border-color: var(--accent); }

.add-field-bar {
  margin-top: 10px;
  display: flex; gap: 8px; align-items: center;
}
.add-field-bar button {
  background: var(--btn-sec-bg);
  color: var(--btn-sec-fg);
  border: 1px solid var(--border);
  padding: 5px 12px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
}
.add-field-bar button:hover { background: var(--row-bg); }

/* Action footer */
.footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 18px;
  border-top: 1px solid var(--border);
  margin-top: 24px;
  position: sticky;
  bottom: 0;
  background: var(--bg);
  padding-bottom: 8px;
}
.btn {
  padding: 8px 18px;
  border-radius: 4px;
  font-size: 13px;
  cursor: pointer;
  border: none;
  font-weight: 500;
}
.btn-primary { background: var(--btn-bg); color: var(--btn-fg); }
.btn-primary:hover { background: var(--btn-hover); }
.btn-secondary {
  background: var(--btn-sec-bg);
  color: var(--btn-sec-fg);
  border: 1px solid var(--border);
}
.btn-secondary:hover { background: var(--row-bg); }

.validation-banner {
  background: rgba(255, 100, 100, 0.12);
  border-left: 3px solid var(--danger);
  color: var(--danger);
  padding: 10px 14px;
  border-radius: 4px;
  margin-bottom: 14px;
  font-size: 13px;
  display: none;
}
.validation-banner.show { display: block; }

.helper-text {
  font-size: 11px;
  color: var(--muted);
  margin-top: 4px;
}
</style>
</head>
<body>
  <div class="container">
    <h1>📋 New Table</h1>
    <div class="subtitle">Fill in once, generate in one click. Object ID range: <strong>${rangeText}</strong></div>

    <div class="validation-banner" id="validationBanner"></div>

    <!-- ============ BASICS ============ -->
    <div class="section">
      <h2>Object Basics</h2>
      <div class="grid-3">
        <div class="form-row">
          <label for="objectId">Object ID *</label>
          <input type="number" id="objectId" value="${suggestedId}" min="1" />
          <span class="hint">Suggested: ${suggestedId}</span>
        </div>
        <div class="form-row" style="grid-column: span 2;">
          <label for="name">Table Name *</label>
          <input type="text" id="name" placeholder="e.g. Student, Customer Rewards" maxlength="30" />
          <span class="hint">Max 30 characters</span>
        </div>
      </div>

      <div class="grid-2" style="margin-top: 12px;">
        <div class="form-row">
          <label for="caption">Caption (optional)</label>
          <input type="text" id="caption" placeholder="Defaults to Table Name" />
        </div>
        <div class="form-row">
          <label for="dataClassification">Table DataClassification</label>
          <select id="dataClassification">
            ${DATA_CLASSIFICATIONS.map(c => `<option value="${c}" ${c === 'CustomerContent' ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="form-row" style="margin-top: 12px;">
        <label for="description">Purpose / Description (optional)</label>
        <textarea id="description" placeholder="What does this table store? e.g. Tracks loyalty points earned by customers."></textarea>
      </div>
    </div>

    <!-- ============ FIELDS ============ -->
    <div class="section">
      <h2>Fields</h2>
      <table class="fields-table">
        <thead>
          <tr>
            <th style="width: 80px;">PK</th>
            <th style="width: 30%;">Name *</th>
            <th style="width: 22%;">Type *</th>
            <th>Caption</th>
            <th style="width: 18%;">DataClassification</th>
            <th style="width: 80px; text-align: center;">NotBlank</th>
            <th style="width: 90px;"></th>
          </tr>
        </thead>
        <tbody id="fieldsBody"></tbody>
      </table>
      <div class="add-field-bar">
        <button type="button" id="addFieldBtn">+ Add Field</button>
        <span class="helper-text">Tip: First field is the default primary key. Click ★ on any field to toggle PK membership.</span>
      </div>
    </div>

    <!-- ============ EXTRAS ============ -->
    <div class="section">
      <h2>Extras (optional)</h2>
      <div class="form-row">
        <label for="extras">Additional requirements</label>
        <textarea id="extras" placeholder="e.g. Add OnInsert validation for the primary field. Add a FlowField for total amount."></textarea>
      </div>
    </div>

    <!-- ============ FOOTER ============ -->
    <div class="footer">
      <button type="button" class="btn btn-secondary" id="cancelBtn">Cancel</button>
      <button type="button" class="btn btn-primary" id="generateBtn">✨ Generate Table</button>
    </div>
  </div>

<script>
const vscode = acquireVsCodeApi();

const AL_TYPES = ${JSON.stringify(AL_TYPES)};
const DATA_CLASSIFICATIONS = ${JSON.stringify(DATA_CLASSIFICATIONS)};

let nextFieldId = 1;
const fields = [];

function defaultRow() {
  return {
    id: nextFieldId++,
    name: '',
    type: 'Code[20]',
    caption: '',
    dataClassification: '',
    notBlank: false,
    isPk: false
  };
}

function addField(prefill) {
  const row = Object.assign(defaultRow(), prefill || {});
  // First field auto-PK
  if (fields.length === 0) { row.isPk = true; }
  fields.push(row);
  renderFields();
}

function removeField(id) {
  const idx = fields.findIndex(f => f.id === id);
  if (idx >= 0) {
    fields.splice(idx, 1);
    // If we deleted the only PK, make the first one PK
    if (fields.length > 0 && !fields.some(f => f.isPk)) {
      fields[0].isPk = true;
    }
    renderFields();
  }
}

function togglePk(id) {
  const f = fields.find(x => x.id === id);
  if (f) { f.isPk = !f.isPk; renderFields(); }
}

function renderFields() {
  const tbody = document.getElementById('fieldsBody');
  tbody.innerHTML = '';
  fields.forEach((f, idx) => {
    const tr = document.createElement('tr');
    tr.innerHTML = \`
      <td style="text-align: center;">
        <button class="icon-btn pk \${f.isPk ? 'active' : ''}" title="Toggle primary key" data-id="\${f.id}" data-action="pk">\${f.isPk ? '★' : '☆'}</button>
      </td>
      <td><input type="text" class="field-name-input" placeholder="Field name" value="\${escapeHtml(f.name)}" data-id="\${f.id}" data-field="name" /></td>
      <td>
        <select data-id="\${f.id}" data-field="type">
          \${AL_TYPES.map(t => \`<option value="\${t}" \${t === f.type ? 'selected' : ''}>\${t}</option>\`).join('')}
          <option value="__custom__" \${AL_TYPES.indexOf(f.type) === -1 ? 'selected' : ''}>Custom...</option>
        </select>
      </td>
      <td><input type="text" placeholder="(auto from name)" value="\${escapeHtml(f.caption)}" data-id="\${f.id}" data-field="caption" /></td>
      <td>
        <select data-id="\${f.id}" data-field="dataClassification">
          <option value="">(inherit table)</option>
          \${DATA_CLASSIFICATIONS.map(c => \`<option value="\${c}" \${c === f.dataClassification ? 'selected' : ''}>\${c}</option>\`).join('')}
        </select>
      </td>
      <td style="text-align: center;">
        <input type="checkbox" \${f.notBlank ? 'checked' : ''} data-id="\${f.id}" data-field="notBlank" />
      </td>
      <td class="field-actions" style="text-align: right;">
        <button class="icon-btn danger" title="Remove field" data-id="\${f.id}" data-action="remove">✕</button>
      </td>
    \`;
    tbody.appendChild(tr);
  });

  // Wire inputs
  tbody.querySelectorAll('input[data-field], select[data-field]').forEach(el => {
    el.addEventListener('input', (e) => {
      const id = parseInt(e.target.getAttribute('data-id'), 10);
      const field = e.target.getAttribute('data-field');
      const row = fields.find(x => x.id === id);
      if (!row) return;

      if (field === 'notBlank') {
        row.notBlank = e.target.checked;
      } else if (field === 'type' && e.target.value === '__custom__') {
        // Replace select with text input for custom AL type
        const custom = prompt('Enter custom AL type (e.g. Enum "Order Status", Code[15])');
        if (custom && custom.trim()) {
          row.type = custom.trim();
        }
        renderFields();
      } else {
        row[field] = e.target.value;
      }
    });
  });

  tbody.querySelectorAll('button[data-action]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const id = parseInt(e.currentTarget.getAttribute('data-id'), 10);
      const action = e.currentTarget.getAttribute('data-action');
      if (action === 'remove') { removeField(id); }
      else if (action === 'pk') { togglePk(id); }
    });
  });
}

function escapeHtml(s) {
  if (!s) return '';
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function showError(msg) {
  const b = document.getElementById('validationBanner');
  b.textContent = msg;
  b.classList.add('show');
  setTimeout(() => b.classList.remove('show'), 4500);
}

document.getElementById('addFieldBtn').addEventListener('click', () => addField());

document.getElementById('cancelBtn').addEventListener('click', () => {
  vscode.postMessage({ type: 'cancel' });
});

document.getElementById('generateBtn').addEventListener('click', () => {
  const payload = {
    objectId: parseInt(document.getElementById('objectId').value, 10),
    name: document.getElementById('name').value,
    caption: document.getElementById('caption').value,
    description: document.getElementById('description').value,
    dataClassification: document.getElementById('dataClassification').value,
    primaryKeyFieldIds: fields.filter(f => f.isPk).map(f => f.id),
    fields: fields.map(f => ({
      id: f.id,
      name: f.name,
      type: f.type,
      caption: f.caption,
      dataClassification: f.dataClassification,
      notBlank: f.notBlank,
      notMandatory: true
    })),
    extras: document.getElementById('extras').value
  };
  vscode.postMessage({ type: 'submit', payload });
});

window.addEventListener('message', (event) => {
  const data = event.data;
  if (data?.type === 'validationError') {
    showError(data.message);
  }
});

// Pre-seed with one empty field
addField();

// Auto-focus name field
setTimeout(() => document.getElementById('name').focus(), 100);
</script>
</body>
</html>`;
}
