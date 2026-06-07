/**
 * Webview-based form for Subscribe-to-Event.
 *
 * Replaces the sequential QuickPick / InputBox flow with a single rich
 * form where the user can:
 *   1. Pick Event Kind (IntegrationEvent / BusinessEvent / InternalEvent) as chips
 *   2. Pick Host Object Type (codeunit / table / page / report / query / xmlport) as chips
 *   3. Search & pick the host object from a filtered dropdown (workspace + Base App)
 *   4. Search & pick the event from the chosen object
 *   5. Toggle which parameters to include on the subscriber (each row)
 *   6. Customize handler name
 *   7. Describe what the subscriber should do (intent)
 *   8. Submit
 *
 * Submission posts a structured payload back to the host which then
 * routes through the existing subscriberGenerator + buildSubscriberSnippet
 * + applyCodeAsAlFile pipeline.
 */

import * as vscode from 'vscode';
import { EventIndex } from './eventIndexer';
import { PublishedEvent, EventKind, EventParameter } from './eventTypes';

export interface SubscribeEventFormResult {
    event: PublishedEvent;
    selectedParams: EventParameter[];
    handlerName: string;
    intent: string;
}

interface FormSubmit {
    eventKey: string;       // unique key encoded from event fields
    paramFlags: boolean[];  // one per event parameter, true = keep
    handlerName: string;
    intent: string;
}

interface IndexActions {
    onRefreshWorkspace(): Promise<void>;
    onIndexPackages(): Promise<void>;
}

export async function runSubscribeEventForm(
    extensionUri: vscode.Uri,
    index: EventIndex,
    actions: IndexActions
): Promise<SubscribeEventFormResult | undefined> {
    return new Promise<SubscribeEventFormResult | undefined>((resolve) => {
        const panel = vscode.window.createWebviewPanel(
            'alGenius.subscribeEventForm',
            'Subscribe to Event (Form)',
            { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );

        let resolved = false;
        const safeResolve = (v: SubscribeEventFormResult | undefined) => {
            if (!resolved) {
                resolved = true;
                resolve(v);
                panel.dispose();
            }
        };

        const pushEvents = () => {
            const events = index.all();
            panel.webview.postMessage({
                type: 'events',
                workspaceCount: index.workspaceSize(),
                packageCount: index.packageSize(),
                events: events.map(serializeEvent)
            });
        };

        panel.webview.html = renderHtml();
        // Initial push.
        pushEvents();

        panel.webview.onDidReceiveMessage(async (data: any) => {
            if (data?.type === 'cancel') { safeResolve(undefined); return; }
            if (data?.type === 'refreshWorkspace') {
                await actions.onRefreshWorkspace();
                pushEvents();
                return;
            }
            if (data?.type === 'indexPackages') {
                await actions.onIndexPackages();
                pushEvents();
                return;
            }
            if (data?.type === 'submit' && data.payload) {
                const result = resolveSubmit(index, data.payload as FormSubmit);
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

function resolveSubmit(index: EventIndex, p: FormSubmit): SubscribeEventFormResult | string {
    if (!p.eventKey) { return 'Pick an event first.'; }
    if (!p.intent?.trim()) { return 'Describe what the subscriber should do.'; }

    const event = index.all().find(e => keyOf(e) === p.eventKey);
    if (!event) { return 'The selected event is no longer in the index. Refresh and try again.'; }

    const flags = p.paramFlags ?? [];
    const selected: EventParameter[] = event.parameters.filter((_, i) => flags[i] !== false);

    return {
        event,
        selectedParams: selected,
        handlerName: (p.handlerName?.trim() || event.name).slice(0, 80),
        intent: p.intent.trim()
    };
}

function keyOf(e: PublishedEvent): string {
    return `${e.kind}|${e.hostObjectType}|${e.hostObjectName}|${e.name}`;
}

function serializeEvent(e: PublishedEvent) {
    return {
        key: keyOf(e),
        kind: e.kind,
        hostObjectType: e.hostObjectType,
        hostObjectId: e.hostObjectId,
        hostObjectName: e.hostObjectName,
        name: e.name,
        parametersText: e.parametersText,
        parameters: e.parameters.map(p => ({ declaration: p.declaration, isVar: p.isVar }))
    };
}

// ------------------------------------------------------------------
// HTML
// ------------------------------------------------------------------

function renderHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>Subscribe to Event</title>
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
.section.disabled { opacity: 0.5; pointer-events: none; }

.form-row { display:flex; flex-direction:column; gap:4px; }
.form-row label { font-size:12px; color: var(--muted); font-weight:500; }
.form-row .hint { font-size:11px; color: var(--muted); margin-top:2px; }
.grid-2 { display:grid; grid-template-columns: 1fr 1fr; gap:14px; }

input[type="text"], textarea {
  width:100%; padding:6px 10px; background: var(--input-bg); color: var(--input-fg);
  border:1px solid var(--input-border); border-radius:4px; font-family:inherit; font-size:13px; outline:none;
}
input:focus, textarea:focus { border-color: var(--accent); }
textarea { resize: vertical; min-height: 60px; font-family: var(--vscode-editor-font-family); }

.chip-row { display:flex; flex-wrap:wrap; gap:8px; margin-top:4px; }
.chip {
  display:inline-flex; align-items:center; gap:6px;
  padding:6px 14px; border:1px solid var(--border); border-radius:999px;
  font-size:12px; cursor:pointer; user-select:none;
  background: var(--bg); color: var(--fg);
  transition: all .15s;
}
.chip:hover { background: var(--row-bg); }
.chip.selected { background: var(--accent); color: white; border-color: var(--accent); }
.chip-count { font-size: 10px; opacity: 0.7; }

.search-row {
  position: relative;
}
.search-results {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  max-height: 320px;
  overflow-y: auto;
  background: var(--input-bg);
  border: 1px solid var(--accent);
  border-radius: 0 0 4px 4px;
  z-index: 100;
  box-shadow: 0 4px 12px rgba(0,0,0,0.3);
  margin-top: -1px;
  display: none;
}
.search-results.show { display: block; }
.search-item {
  padding: 8px 12px;
  cursor: pointer;
  font-size: 13px;
  border-bottom: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.search-item:last-child { border-bottom: none; }
.search-item:hover, .search-item.active {
  background: var(--accent);
  color: white;
}
.search-item .tag {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 8px;
  background: var(--row-bg);
  color: var(--muted);
  margin-left: 8px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.search-item.active .tag { background: rgba(255,255,255,0.2); color: white; }
.search-empty {
  padding: 12px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}

.event-list {
  margin-top: 12px;
  max-height: 360px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.event-item {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  transition: all .12s;
}
.event-item:last-child { border-bottom: none; }
.event-item:hover { background: var(--row-bg); }
.event-item.selected { background: var(--accent); color: white; }
.event-item .name { font-weight: 500; font-size: 13px; font-family: var(--vscode-editor-font-family); }
.event-item .params { font-size: 11px; color: var(--muted); margin-top: 3px; font-family: var(--vscode-editor-font-family); }
.event-item.selected .params { color: rgba(255,255,255,0.85); }
.event-item .no-params { font-style: italic; }

.param-row {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  font-family: var(--vscode-editor-font-family);
  font-size: 12px;
}
.param-row:last-child { border-bottom: none; }
.param-row input[type="checkbox"] { margin: 0; }
.param-row .var-tag {
  font-size: 10px; padding: 1px 6px; border-radius: 3px;
  background: rgba(245,158,11,0.15); color: #f59e0b;
  font-family: var(--vscode-font-family);
}

.summary-box {
  background: var(--row-bg);
  border-left: 3px solid var(--accent);
  padding: 10px 14px;
  border-radius: 4px;
  margin-bottom: 14px;
  font-size: 12px;
  display: none;
}
.summary-box.show { display: block; }
.summary-box .label { color: var(--muted); margin-right: 6px; }

.footer {
  display:flex; justify-content:flex-end; gap:10px; padding-top:18px;
  border-top:1px solid var(--border); margin-top:24px; position:sticky; bottom:0; background: var(--bg); padding-bottom:8px;
}
.btn { padding:8px 18px; border-radius:4px; font-size:13px; cursor:pointer; border:none; font-weight:500; }
.btn-primary { background: var(--btn-bg); color: var(--btn-fg); }
.btn-primary:hover { background: var(--btn-hover); }
.btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-secondary { background: var(--btn-sec-bg); color: var(--btn-sec-fg); border:1px solid var(--border); }
.btn-secondary:hover { background: var(--row-bg); }

.validation-banner {
  background: rgba(255,100,100,0.12); border-left:3px solid var(--danger); color: var(--danger);
  padding:10px 14px; border-radius:4px; margin-bottom:14px; font-size:13px; display:none;
}
.validation-banner.show { display:block; }

.actions-bar {
  display: flex; gap: 8px; margin-bottom: 14px;
}
.actions-bar button {
  background: var(--btn-sec-bg); color: var(--btn-sec-fg); border:1px solid var(--border);
  padding:5px 12px; border-radius:4px; cursor:pointer; font-size:12px;
}
.actions-bar button:hover { background: var(--row-bg); }
</style>
</head>
<body>
  <div class="container">
    <h1>🔌 Subscribe to Event</h1>
    <div class="subtitle">Pick the event you want to subscribe to. AL Genius will generate the subscriber procedure for you.</div>

    <div class="validation-banner" id="validationBanner"></div>
    <div class="summary-box" id="summaryBox"></div>

    <div class="actions-bar">
      <button id="refreshWorkspaceBtn">🔄 Re-scan workspace events</button>
      <button id="indexPackagesBtn">📦 Index .alpackages events</button>
      <span style="margin-left:auto;color:var(--muted);font-size:12px;" id="indexStatus">Loading...</span>
    </div>

    <!-- ============ STEP 1: KIND ============ -->
    <div class="section">
      <h2>1. Event Kind</h2>
      <div class="chip-row" id="kindChips">
        <span class="chip" data-kind="IntegrationEvent">⚡ IntegrationEvent <span class="chip-count" id="cnt-IntegrationEvent">0</span></span>
        <span class="chip" data-kind="BusinessEvent">💼 BusinessEvent <span class="chip-count" id="cnt-BusinessEvent">0</span></span>
        <span class="chip" data-kind="InternalEvent">🔒 InternalEvent <span class="chip-count" id="cnt-InternalEvent">0</span></span>
      </div>
    </div>

    <!-- ============ STEP 2: HOST OBJECT TYPE ============ -->
    <div class="section disabled" id="objectTypeSection">
      <h2>2. Host Object Type</h2>
      <div class="chip-row" id="objectTypeChips">
        <span class="chip" data-otype="codeunit">📦 Codeunit <span class="chip-count" id="cnt-codeunit">0</span></span>
        <span class="chip" data-otype="table">📋 Table <span class="chip-count" id="cnt-table">0</span></span>
        <span class="chip" data-otype="page">📄 Page <span class="chip-count" id="cnt-page">0</span></span>
        <span class="chip" data-otype="report">📊 Report <span class="chip-count" id="cnt-report">0</span></span>
        <span class="chip" data-otype="query">🔍 Query <span class="chip-count" id="cnt-query">0</span></span>
        <span class="chip" data-otype="xmlport">📥 XmlPort <span class="chip-count" id="cnt-xmlport">0</span></span>
      </div>
    </div>

    <!-- ============ STEP 3: HOST OBJECT ============ -->
    <div class="section disabled" id="objectSection">
      <h2>3. Host Object</h2>
      <div class="form-row search-row">
        <label for="objectSearch">Search by object name</label>
        <input type="text" id="objectSearch" placeholder="Type to filter (e.g. Sales Header, Customer, ...)" autocomplete="off" />
        <div class="search-results" id="objectResults"></div>
        <span class="hint" id="objectCountHint">0 objects available</span>
      </div>
    </div>

    <!-- ============ STEP 4: EVENT ============ -->
    <div class="section disabled" id="eventSection">
      <h2>4. Event</h2>
      <div class="form-row">
        <label for="eventSearch">Search events on the selected object</label>
        <input type="text" id="eventSearch" placeholder="Type to filter event names (e.g. OnBeforePost, OnAfterInsert, ...)" autocomplete="off" />
      </div>
      <div class="event-list" id="eventList"></div>
    </div>

    <!-- ============ STEP 5: PARAMS + HANDLER + INTENT ============ -->
    <div class="section disabled" id="detailsSection">
      <h2>5. Subscriber Details</h2>
      <div class="form-row" style="margin-bottom:12px;">
        <label>Parameters to include (uncheck any you don't need)</label>
        <div id="paramList" style="border:1px solid var(--border);border-radius:4px;"></div>
        <span class="hint">AL allows you to omit trailing parameters. Unchecking a middle parameter may cause compile errors.</span>
      </div>

      <div class="grid-2" style="margin-bottom:12px;">
        <div class="form-row">
          <label for="handlerName">Handler procedure name</label>
          <input type="text" id="handlerName" placeholder="(defaults to event name)" />
        </div>
        <div class="form-row">
          <label>&nbsp;</label>
          <span class="hint">e.g. <code>OnBeforePostSalesDoc_HandleAudit</code></span>
        </div>
      </div>

      <div class="form-row">
        <label for="intent">What should this subscriber do? *</label>
        <textarea id="intent" placeholder="e.g. Log the SalesHeader No. and current user to a custom Audit table. Use Error() if user is blocked."></textarea>
      </div>
    </div>

    <!-- ============ FOOTER ============ -->
    <div class="footer">
      <button type="button" class="btn btn-secondary" id="cancelBtn">Cancel</button>
      <button type="button" class="btn btn-primary" id="generateBtn" disabled>✨ Generate Subscriber</button>
    </div>
  </div>

<script>
const vscode = acquireVsCodeApi();

const state = {
  allEvents: [],
  workspaceCount: 0,
  packageCount: 0,
  kind: null,
  objectType: null,
  objectName: null,
  selectedEventKey: null,
  paramFlags: []
};

function escapeHtml(s) {
  if (!s) return '';
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function updateCounts() {
  // Per-kind counts.
  const kinds = ['IntegrationEvent', 'BusinessEvent', 'InternalEvent'];
  for (const k of kinds) {
    const c = state.allEvents.filter(e => e.kind === k).length;
    const el = document.getElementById('cnt-' + k);
    if (el) el.textContent = c;
  }
  // Per-objecttype counts (filtered to current kind if set).
  const otypes = ['codeunit', 'table', 'page', 'report', 'query', 'xmlport'];
  const kindFiltered = state.kind ? state.allEvents.filter(e => e.kind === state.kind) : state.allEvents;
  for (const t of otypes) {
    const c = kindFiltered.filter(e => e.hostObjectType === t).length;
    const el = document.getElementById('cnt-' + t);
    if (el) el.textContent = c;
  }
  document.getElementById('indexStatus').textContent =
    state.workspaceCount + ' workspace + ' + state.packageCount + ' package events';
}

function setSection(id, enabled) {
  const el = document.getElementById(id);
  if (enabled) el.classList.remove('disabled');
  else el.classList.add('disabled');
}

function showError(msg) {
  const b = document.getElementById('validationBanner');
  b.textContent = msg;
  b.classList.add('show');
  setTimeout(() => b.classList.remove('show'), 4500);
}

function updateSummary() {
  const box = document.getElementById('summaryBox');
  const parts = [];
  if (state.kind) parts.push('<span class="label">Kind:</span><strong>' + escapeHtml(state.kind) + '</strong>');
  if (state.objectType) parts.push('<span class="label">Type:</span><strong>' + escapeHtml(state.objectType) + '</strong>');
  if (state.objectName) parts.push('<span class="label">Object:</span><strong>' + escapeHtml(state.objectName) + '</strong>');
  const event = currentEvent();
  if (event) parts.push('<span class="label">Event:</span><strong>' + escapeHtml(event.name) + '</strong>');
  if (parts.length > 0) {
    box.innerHTML = parts.join(' &nbsp;·&nbsp; ');
    box.classList.add('show');
  } else {
    box.classList.remove('show');
  }
}

function currentEvent() {
  return state.allEvents.find(e => e.key === state.selectedEventKey);
}

function pickKind(kind) {
  state.kind = kind;
  state.objectType = null;
  state.objectName = null;
  state.selectedEventKey = null;
  document.querySelectorAll('#kindChips .chip').forEach(c => {
    c.classList.toggle('selected', c.getAttribute('data-kind') === kind);
  });
  document.querySelectorAll('#objectTypeChips .chip').forEach(c => c.classList.remove('selected'));
  setSection('objectTypeSection', true);
  setSection('objectSection', false);
  setSection('eventSection', false);
  setSection('detailsSection', false);
  document.getElementById('generateBtn').disabled = true;
  updateCounts();
  updateSummary();
}

function pickObjectType(otype) {
  state.objectType = otype;
  state.objectName = null;
  state.selectedEventKey = null;
  document.querySelectorAll('#objectTypeChips .chip').forEach(c => {
    c.classList.toggle('selected', c.getAttribute('data-otype') === otype);
  });
  setSection('objectSection', true);
  setSection('eventSection', false);
  setSection('detailsSection', false);
  document.getElementById('generateBtn').disabled = true;
  document.getElementById('objectSearch').value = '';
  document.getElementById('objectSearch').focus();
  renderObjectSearch('');
  updateCounts();
  updateSummary();
}

function objectsForCurrent() {
  const list = state.allEvents.filter(e =>
    (!state.kind || e.kind === state.kind) &&
    (!state.objectType || e.hostObjectType === state.objectType)
  );
  // Dedupe by object name.
  const seen = new Map();
  for (const e of list) {
    const k = e.hostObjectName;
    if (!seen.has(k)) {
      seen.set(k, { name: e.hostObjectName, id: e.hostObjectId, eventCount: 1 });
    } else {
      seen.get(k).eventCount++;
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function renderObjectSearch(query) {
  const objs = objectsForCurrent();
  const q = (query || '').trim().toLowerCase();
  let matches = q
    ? objs.filter(o => o.name.toLowerCase().includes(q))
    : objs.slice(0, 100);

  if (q) {
    matches.sort((a, b) => {
      const aPrefix = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bPrefix = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return a.name.localeCompare(b.name);
    });
    matches = matches.slice(0, 100);
  }

  document.getElementById('objectCountHint').textContent = objs.length + ' objects available';

  const results = document.getElementById('objectResults');
  results.innerHTML = '';
  if (matches.length === 0) {
    results.innerHTML = '<div class="search-empty">No objects match "' + escapeHtml(query) + '".</div>';
  } else {
    matches.forEach((o, i) => {
      const item = document.createElement('div');
      item.className = 'search-item' + (i === 0 ? ' active' : '');
      item.innerHTML = '<span>' + escapeHtml(o.name) +
        (o.id ? ' <span style="color:var(--muted);font-size:11px;">(' + o.id + ')</span>' : '') +
        '</span><span class="tag">' + o.eventCount + ' EVENT' + (o.eventCount === 1 ? '' : 'S') + '</span>';
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pickObject(o.name);
      });
      results.appendChild(item);
    });
  }
  results.classList.add('show');
}

function pickObject(name) {
  state.objectName = name;
  state.selectedEventKey = null;
  document.getElementById('objectSearch').value = name;
  document.getElementById('objectResults').classList.remove('show');
  setSection('eventSection', true);
  setSection('detailsSection', false);
  document.getElementById('generateBtn').disabled = true;
  document.getElementById('eventSearch').value = '';
  renderEventList('');
  updateSummary();
}

function eventsForCurrent() {
  return state.allEvents
    .filter(e =>
      e.kind === state.kind &&
      e.hostObjectType === state.objectType &&
      e.hostObjectName === state.objectName
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

function renderEventList(query) {
  const events = eventsForCurrent();
  const q = (query || '').trim().toLowerCase();
  const matches = q
    ? events.filter(e => e.name.toLowerCase().includes(q))
    : events;

  const list = document.getElementById('eventList');
  list.innerHTML = '';
  if (matches.length === 0) {
    list.innerHTML = '<div class="search-empty">No events match.</div>';
    return;
  }
  matches.forEach(e => {
    const item = document.createElement('div');
    item.className = 'event-item' + (e.key === state.selectedEventKey ? ' selected' : '');
    const params = e.parametersText || '';
    item.innerHTML =
      '<div class="name">' + escapeHtml(e.name) + '</div>' +
      '<div class="params">' + (params ? '(' + escapeHtml(params) + ')' : '<span class="no-params">(no parameters)</span>') + '</div>';
    item.addEventListener('click', () => pickEvent(e.key));
    list.appendChild(item);
  });
}

function pickEvent(key) {
  state.selectedEventKey = key;
  const e = currentEvent();
  if (!e) return;
  state.paramFlags = e.parameters.map(() => true);
  renderEventList(document.getElementById('eventSearch').value);
  renderParamList();
  document.getElementById('handlerName').value = e.name;
  setSection('detailsSection', true);
  document.getElementById('generateBtn').disabled = false;
  updateSummary();
  document.getElementById('intent').focus();
}

function renderParamList() {
  const e = currentEvent();
  const body = document.getElementById('paramList');
  body.innerHTML = '';
  if (!e || e.parameters.length === 0) {
    body.innerHTML = '<div class="search-empty" style="border:none;">This event has no parameters.</div>';
    return;
  }
  e.parameters.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'param-row';
    row.innerHTML =
      '<input type="checkbox" id="param-' + i + '" ' + (state.paramFlags[i] !== false ? 'checked' : '') + ' />' +
      '<label for="param-' + i + '" style="flex:1;cursor:pointer;">' +
        (p.isVar ? '<span class="var-tag">VAR</span> ' : '') +
        escapeHtml(p.declaration) +
      '</label>';
    const cb = row.querySelector('input');
    cb.addEventListener('change', () => { state.paramFlags[i] = cb.checked; });
    body.appendChild(row);
  });
}

// ---- Wire up ----
document.querySelectorAll('#kindChips .chip').forEach(c => {
  c.addEventListener('click', () => pickKind(c.getAttribute('data-kind')));
});
document.querySelectorAll('#objectTypeChips .chip').forEach(c => {
  c.addEventListener('click', () => pickObjectType(c.getAttribute('data-otype')));
});

const objectSearch = document.getElementById('objectSearch');
objectSearch.addEventListener('input', (e) => renderObjectSearch(e.target.value));
objectSearch.addEventListener('focus', (e) => renderObjectSearch(e.target.value));
objectSearch.addEventListener('blur', () => {
  setTimeout(() => document.getElementById('objectResults').classList.remove('show'), 150);
});
objectSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.getElementById('objectResults').classList.remove('show');
  if (e.key === 'Enter') {
    const active = document.querySelector('.search-item.active');
    if (active) {
      e.preventDefault();
      const name = active.querySelector('span').textContent.replace(/\\s+\\(\\d+\\)$/, '');
      pickObject(name);
    }
  }
});

document.getElementById('eventSearch').addEventListener('input', (e) => renderEventList(e.target.value));

document.getElementById('refreshWorkspaceBtn').addEventListener('click', () => {
  vscode.postMessage({ type: 'refreshWorkspace' });
});
document.getElementById('indexPackagesBtn').addEventListener('click', () => {
  vscode.postMessage({ type: 'indexPackages' });
});

document.getElementById('cancelBtn').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
document.getElementById('generateBtn').addEventListener('click', () => {
  const payload = {
    eventKey: state.selectedEventKey,
    paramFlags: state.paramFlags,
    handlerName: document.getElementById('handlerName').value,
    intent: document.getElementById('intent').value
  };
  vscode.postMessage({ type: 'submit', payload });
});

window.addEventListener('message', e => {
  const data = e.data;
  if (data?.type === 'events') {
    state.allEvents = data.events || [];
    state.workspaceCount = data.workspaceCount || 0;
    state.packageCount = data.packageCount || 0;
    updateCounts();
  }
  if (data?.type === 'validationError') showError(data.message);
});
</script>
</body>
</html>`;
}
