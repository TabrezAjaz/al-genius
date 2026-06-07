/**
 * Webview-based form for the Codeunit Wizard.
 *
 * Replaces the sequential InputBox/QuickPick flow with a single form
 * where the user can specify ID, Name, Purpose, dynamic Procedure rows,
 * and Extras in any order, then submit once.
 */

import * as vscode from 'vscode';
import { findAppManifest, suggestNextId, AppManifest } from './objectIdAllocator';
import { buildCodeunitPrompt } from './promptBuilder';

export interface CodeunitFormResult {
    prompt: string;
}

interface ProcedureRow {
    id: number;
    signature: string;
}

interface FormSubmit {
    objectId: number;
    name: string;
    purpose: string;
    procedures: ProcedureRow[];
    isSingleInstance: boolean;
    subscriberHints: string;
    extras: string;
}

export async function runCodeunitFormWizard(extensionUri: vscode.Uri): Promise<CodeunitFormResult | undefined> {
    const manifest = await findAppManifest();
    const idSuggestion = await suggestNextId('codeunit', manifest);

    return new Promise<CodeunitFormResult | undefined>((resolve) => {
        const panel = vscode.window.createWebviewPanel(
            'alGenius.codeunitForm',
            'New Codeunit (Form)',
            { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );

        let resolved = false;
        const safeResolve = (v: CodeunitFormResult | undefined) => {
            if (!resolved) {
                resolved = true;
                resolve(v);
                panel.dispose();
            }
        };

        panel.webview.html = renderHtml(manifest, idSuggestion?.id ?? 50100);

        panel.webview.onDidReceiveMessage((data: any) => {
            if (data?.type === 'cancel') { safeResolve(undefined); return; }
            if (data?.type === 'submit' && data.payload) {
                const result = buildResult(data.payload as FormSubmit);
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

function buildResult(p: FormSubmit): { prompt: string } | string {
    if (!p.name?.trim()) { return 'Codeunit name is required.'; }
    if (p.name.length > 30) { return 'AL codeunit names are limited to 30 characters.'; }
    if (!Number.isInteger(p.objectId) || p.objectId <= 0) { return 'Object id must be a positive integer.'; }
    if (!p.purpose?.trim()) { return 'Purpose is required.'; }

    const procedures = (p.procedures || [])
        .map(pr => pr.signature?.trim())
        .filter((s): s is string => !!s && s.length > 0);

    const extraLines: string[] = [];
    if (p.isSingleInstance) {
        extraLines.push('- Set the codeunit property: SingleInstance = true.');
    }
    if (p.subscriberHints?.trim()) {
        extraLines.push(`- Add event subscribers as described: ${p.subscriberHints.trim()}`);
    }
    if (p.extras?.trim()) {
        extraLines.push(`- Additional requirements: ${p.extras.trim()}`);
    }

    const prompt = buildCodeunitPrompt({
        id: p.objectId,
        name: p.name.trim(),
        purpose: p.purpose.trim(),
        procedures,
        extras: extraLines.length > 0 ? extraLines.join('\n') : undefined
    });

    return { prompt };
}

// ------------------------------------------------------------------
// HTML
// ------------------------------------------------------------------

function renderHtml(manifest: AppManifest | undefined, suggestedId: number): string {
    const rangeText = manifest
        ? manifest.ranges.map(r => `${r.from}..${r.to}`).join(', ')
        : '50000..99999';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>New Codeunit</title>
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
.container { max-width: 980px; margin: 0 auto; padding: 24px 28px 48px; }
h1 { font-size: 22px; margin: 0 0 4px 0; display:flex; align-items:center; gap:10px; }
.subtitle { color: var(--muted); margin-bottom: 22px; font-size: 13px; }

.section { border:1px solid var(--border); border-radius:8px; padding:16px 18px; margin-bottom:16px; background: var(--bg); }
.section h2 { font-size:14px; font-weight:600; margin:0 0 12px 0; padding-bottom:8px; border-bottom:1px solid var(--border); color: var(--accent); }

.grid-2 { display:grid; grid-template-columns: 1fr 1fr; gap:14px; }
.grid-3 { display:grid; grid-template-columns: 1fr 1fr 1fr; gap:14px; }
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

.proc-row {
  display:flex; gap:8px; align-items:center; margin-bottom:6px;
}
.proc-row input { flex:1; font-family: var(--vscode-editor-font-family); }

.icon-btn {
  background:none; border:1px solid var(--border); color: var(--fg);
  border-radius:4px; cursor:pointer; padding:5px 9px; font-size:12px; transition: all .15s;
}
.icon-btn:hover { background: var(--row-bg); }
.icon-btn.danger:hover { color: var(--danger); border-color: var(--danger); }

.add-bar { margin-top:10px; display:flex; gap:8px; align-items:center; }
.add-bar button {
  background: var(--btn-sec-bg); color: var(--btn-sec-fg); border:1px solid var(--border);
  padding:5px 12px; border-radius:4px; cursor:pointer; font-size:12px;
}
.add-bar button:hover { background: var(--row-bg); }
.helper-text { font-size:11px; color: var(--muted); }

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
</style>
</head>
<body>
  <div class="container">
    <h1>🧩 New Codeunit</h1>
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
          <label for="name">Codeunit Name *</label>
          <input type="text" id="name" placeholder="e.g. Student Mgt, Sales Discount Calc" maxlength="30" />
          <span class="hint">Max 30 characters</span>
        </div>
      </div>

      <div class="form-row" style="margin-top: 12px;">
        <label for="purpose">Purpose *</label>
        <textarea id="purpose" placeholder="What does this codeunit do? e.g. Validate email format and check uniqueness in the Customer table."></textarea>
      </div>

      <div class="checkbox-row" style="margin-top: 12px;">
        <input type="checkbox" id="isSingleInstance" />
        <label for="isSingleInstance">SingleInstance = true (keep one instance per session)</label>
      </div>
    </div>

    <!-- ============ PROCEDURES ============ -->
    <div class="section">
      <h2>Procedures (optional)</h2>
      <div id="procsBody"></div>
      <div class="add-bar">
        <button type="button" id="addProcBtn">+ Add Procedure</button>
        <span class="helper-text">Format: <code>ProcedureName(Param1: Type; Param2: Type): ReturnType</code> &nbsp;\u2014&nbsp; leave empty to let AI decide.</span>
      </div>
    </div>

    <!-- ============ EVENTS ============ -->
    <div class="section">
      <h2>Event Subscribers (optional)</h2>
      <div class="form-row">
        <label for="subscriberHints">Event subscriber hints</label>
        <textarea id="subscriberHints" placeholder="e.g. Subscribe to OnAfterInsertEvent of Customer table; Subscribe to OnBeforeModifyEvent of Sales Line"></textarea>
      </div>
    </div>

    <!-- ============ EXTRAS ============ -->
    <div class="section">
      <h2>Extras (optional)</h2>
      <div class="form-row">
        <label for="extras">Additional requirements</label>
        <textarea id="extras" placeholder="e.g. Throw clear Error messages with TextConst, use TestField, no HttpClient unless asked."></textarea>
      </div>
    </div>

    <!-- ============ FOOTER ============ -->
    <div class="footer">
      <button type="button" class="btn btn-secondary" id="cancelBtn">Cancel</button>
      <button type="button" class="btn btn-primary" id="generateBtn">\u2728 Generate Codeunit</button>
    </div>
  </div>

<script>
const vscode = acquireVsCodeApi();
let nextId = 1;
const procs = [];

function addProc(prefill) {
  procs.push({ id: nextId++, signature: prefill || '' });
  renderProcs();
}
function removeProc(id) {
  const idx = procs.findIndex(p => p.id === id);
  if (idx >= 0) { procs.splice(idx, 1); renderProcs(); }
}
function renderProcs() {
  const body = document.getElementById('procsBody');
  body.innerHTML = '';
  procs.forEach(p => {
    const row = document.createElement('div');
    row.className = 'proc-row';
    row.innerHTML = \`
      <input type="text" placeholder="ProcedureName(Param: Type): ReturnType" value="\${escapeHtml(p.signature)}" data-id="\${p.id}" />
      <button class="icon-btn danger" title="Remove" data-id="\${p.id}">\u2715</button>
    \`;
    body.appendChild(row);
  });
  body.querySelectorAll('input[data-id]').forEach(el => {
    el.addEventListener('input', e => {
      const id = parseInt(e.target.getAttribute('data-id'), 10);
      const p = procs.find(x => x.id === id);
      if (p) p.signature = e.target.value;
    });
  });
  body.querySelectorAll('button[data-id]').forEach(btn => {
    btn.addEventListener('click', e => {
      const id = parseInt(e.currentTarget.getAttribute('data-id'), 10);
      removeProc(id);
    });
  });
}

function escapeHtml(s) {
  if (!s) return '';
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function showError(msg) {
  const b = document.getElementById('validationBanner');
  b.textContent = msg; b.classList.add('show');
  setTimeout(() => b.classList.remove('show'), 4500);
}

document.getElementById('addProcBtn').addEventListener('click', () => addProc());
document.getElementById('cancelBtn').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
document.getElementById('generateBtn').addEventListener('click', () => {
  const payload = {
    objectId: parseInt(document.getElementById('objectId').value, 10),
    name: document.getElementById('name').value,
    purpose: document.getElementById('purpose').value,
    procedures: procs,
    isSingleInstance: document.getElementById('isSingleInstance').checked,
    subscriberHints: document.getElementById('subscriberHints').value,
    extras: document.getElementById('extras').value
  };
  vscode.postMessage({ type: 'submit', payload });
});

window.addEventListener('message', e => {
  if (e.data?.type === 'validationError') showError(e.data.message);
});

addProc();
setTimeout(() => document.getElementById('name').focus(), 100);
</script>
</body>
</html>`;
}
