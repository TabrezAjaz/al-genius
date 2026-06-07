# Changelog

All notable changes to **AL Genius** will be documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-06-07 - Initial Public Release

### 💬 AI Chat
- Dual-surface chat: sidebar `WebviewView` + editor `WebviewPanel` (Pop Out)
- Streaming responses with throttled rendering (smooth typing on long answers)
- Smart auto-scroll (stays at bottom unless user scrolls up)
- True HTTP abort on Stop button via `AbortController`
- 3 chat modes: **Agent / Ask / Plan** (persisted per workspace)
- 3 response-length presets: **Fast / Balanced / Full** (persisted per workspace)
- Attach files as context, toggle active file inclusion
- Optional prompt enhancement (auto-rewrite short prompts into precise AL specs)
- Toolbar **🛠️ Tools** button - categorised picker over every AL Genius action
- Chat history persistence + history opener
- Welcome screen with one-click quick actions

### 🌐 Multi-LLM Backend
- Provider-agnostic `LlmProvider` interface with `AbortSignal` plumbing
- **Ollama** (local, default) - auto-discovers pulled models, keep-alive, preload-on-activate
- **OpenAI** + every OpenAI-compatible vendor: Groq, OpenRouter, DeepSeek, Mistral, Together AI
- **Anthropic** Claude (Messages API with SSE)
- User-defined **custom endpoints** (OpenAI-compatible)
- API keys stored in VS Code `SecretStorage` (OS keychain)

### 🪄 Object Wizards (Webview Forms)
- **New Table (Wizard)** - webview form: Object ID auto-suggested, dynamic field rows, PK toggle (multi-column), DataClassification dropdowns (table + per-field), NotBlank toggle, Caption, free-text Extras
- **New Page (Wizard)** - webview form: Page Type dropdown (all 12 BC types) drives dynamic section visibility, source-table autocomplete merges **workspace + `.alpackages`**, clickable field chips, action chips (14 common + custom), Card Page ID (List only), Editable (List/Worksheet), Application Area, Usage Category (smart default per type), FactBoxes toggle, Extras
- **New Codeunit (Wizard)** - webview form: dynamic procedure rows, SingleInstance toggle, event-subscriber hints, Extras
- Legacy step-by-step QuickPick wizards preserved as `alGenius.wizard*QuickPick`
- Smart Object ID allocator (reads `app.json` ranges, suggests next free)

### 🧠 Build Solution from Description
- LLM-driven multi-object planner + executor
- Plain English → list of AL objects → materialised through the Apply pipeline

### 🔌 Event Workflows
- **Subscribe to Event (Form)** - 5-step single-screen wizard:
  - Event Kind chips with live counts
  - Host Object Type chips (codeunit/table/page/report/query/xmlport)
  - Searchable host-object dropdown
  - Filterable event list with parameter preview
  - Per-parameter include toggles + handler name override + intent textarea
- **Detect Dead Subscribers** - workspace subscriber scan, cross-referenced against the event index; AI-suggested replacements applied through Replace path
- **`.alpackages` event indexing** - fast extraction from raw `.al` sources inside `.app` archives
- Workspace + package event cache with mtime invalidation
- "Refresh Event Index" command

### 🛠️ AI Code Quality
- **Clean Up This File** - 12-category cleanup orchestrator (unused vars, missing Caption/ApplicationArea/ToolTip, `WITH` → `Rec`, magic numbers → enums, obsolete API replacements, ...)
- **Auto-Fix AL Errors (Workspace / Active File)** - diagnostics-driven self-healing loop, repeats until clean or max iterations
- **Code Action lightbulb** - per-diagnostic `✨ AI Fix this error`

### 📋 Code Review
- **Review Entire Project (AI)** - workspace scanner builds a skeleton index of every AL object, picks top-N largest objects for full source inclusion, runs a structured project-review prompt (Executive Summary / Architecture / Critical Issues / Cross-cutting Concerns / Refactor Opportunities / Next Actions)
- **Review Recent Changes (AI)** - reviews dirty buffers + files modified in the last 24 h, produces a Quality Gate verdict (✅ / ⚠️ / ❌)
- **Review Active File (AI)** - selection or whole file
- **Explain Code** - structured explanation

### 🏗️ Generators
- **Generate AL Object** - any object from a free-text description
- **Generate Test Codeunit** - GIVEN-WHEN-THEN stub
- **Generate Documentation** - XML `///` doc comments for public procedures
- **Convert Requirement to AL Code** - plain English → full AL implementation

### 🛠️ Apply Pipeline (`alFileParser`, `alFileCreator`, `alInserter`, `EditSession`)
- AI-generated AL code parsed for object header (type, id, name)
- New objects → real `.al` files at the right folder
- Member inserts → routed into existing codeunits with conflict detection (Replace / Skip / Insert as Foo2)
- `EditSession` tracks every applied edit
- **`✓ Keep` / `↶ Undo` CodeLens** above every AI edit (configurable)
- Optional diff modal before any insert/replace/create (`alGenius.previewBeforeApply`)
- Batch commands: View Pending Edits, Keep All, Undo All

### 🔎 Symbol Package Reader (`.alpackages`)
- Fast extraction of `.Table.al` / `.TableExt.al` / `.Codeunit.al` / `.Page.al` / `.Report.al` / `.Query.al` / `.Xmlport.al` sources from `.app` archives
- Friendly source labels (Base App, System App, Business Foundation, Application, System)
- Auto-merged into Page Wizard table picker so Customer / Vendor / Item / Sales Header / etc. appear with all fields
- 5-minute in-process cache
- **`AL Genius: Diagnose Symbol Packages`** command for troubleshooting

### 📚 Documentation
- Single-file HTML documentation under [Supportive Documents/AL-Genius-Documentation.html](Supportive%20Documents/AL-Genius-Documentation.html)
- Mermaid architecture + data-flow + chat-turn diagrams
- Per-feature deep-dives, command + setting tables, living changelog
- Updated on every code change so context never drifts

### ⚡ Performance Engineering
- `num_ctx` raised to **8192** (was 2048 which silently truncated the system prompt and forced KV-cache rebuilds every turn)
- `LlmOptions` properly threaded from chat → `OllamaProvider` → `OllamaClient` (was previously ignored)
- History cap (last 6 messages) prevents unbounded context growth
- AL-intent detection - general questions skip the heavy AL system prompt and use a lightweight one
- Dynamic non-AL token budget - list/range prompts ("give 1 to 100") get a larger cap so output isn't truncated
- Throttled stream rendering (80 ms) with plain-text fast path
- Active-file context default OFF (user opts in via chip)

### 🐛 Bug Fixes (during the v0.1.0 development cycle)
- **Tables from `.alpackages` not appearing in Page Wizard** - root cause was the 58 MB `SymbolReference.json` parse; switched to direct `.Table.al` source extraction
- **Events from `.alpackages` not appearing in Subscribe wizard** - same root cause; switched to direct `.Codeunit.al` etc. source extraction
- **Pop Out button doing nothing** - added direct `openInEditor()` call with command fallback
- **Stop button delay** - replaced flag-based cancel with real `req.destroy()`
- **`.alpackages` accidentally bundled into VSIX (57 MB)** - added to `.vscodeignore`

---

_For the complete living changelog including architecture changes, see the [HTML documentation](Supportive%20Documents/AL-Genius-Documentation.html#changelog)._
