<div align="center">

# 🤖 AL Genius

### AI Assistant for Microsoft Dynamics 365 Business Central AL Development

**Local-first. Free. Private. Built for AL developers, by an AL developer.**

[![Version](https://img.shields.io/badge/version-0.1.0-blue.svg)](https://github.com/TabrezAjaz/al-genius/releases)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-1.85+-blueviolet.svg)](https://code.visualstudio.com/)
[![Ollama](https://img.shields.io/badge/powered%20by-Ollama-orange.svg)](https://ollama.com)
[![Made for AL](https://img.shields.io/badge/made%20for-Business%20Central%20AL-yellow.svg)](https://learn.microsoft.com/dynamics365/business-central/dev-itpro/developer/devenv-dev-overview)

[Features](#-features) • [Install](#-installation) • [Quick Start](#-quick-start) • [Roadmap](ROADMAP.md) • [Documentation](Supportive%20Documents/AL-Genius-Documentation.html)

</div>

---

## ✨ What is AL Genius?

AL Genius is a **VS Code extension** that brings a complete AI workflow to **Microsoft Dynamics 365 Business Central AL** developers.

It runs **100% locally by default** (via [Ollama](https://ollama.com)) - your AL code never leaves your machine. Or plug in **OpenAI, Anthropic, Groq, OpenRouter, DeepSeek, Mistral, Together AI**, or any **custom OpenAI-compatible endpoint** when you need more power.

Unlike generic AI assistants, AL Genius is **deeply specialised for AL**:
- Knows BC compiler diagnostics (`AL0118`, `AA0137`, `AA0228`, `AS0011`, `AS0020`, ...)
- Generates AL0118-safe page fields with `Rec.<FieldName>` enforcement
- Indexes Microsoft Base Application + System Application from `.alpackages` so you get every BC table, page, event publisher in your wizards
- Has a real **Apply pipeline** - AI output becomes real `.al` files with Keep / Undo / diff preview

---

## 🚀 Features

### 💬 Rich AI Chat
- **Dual surface**: sidebar view + editor tab (Pop Out)
- **3 modes**: Agent (apply code) / Ask (Q&A only) / Plan (clarify first, code later)
- **Response Length presets**: Fast / Balanced / Full
- **Multi-LLM**: switch between Ollama, OpenAI, Anthropic, Groq, OpenRouter, custom endpoints
- **Stop button** with true HTTP abort
- **Smart auto-scroll** during streaming
- **Attach files** as context; toggle active file inclusion
- **Prompt enhancement** (optional) - rewrites short prompts into precise AL specs

### 🪄 Webview Form Wizards
- **New Table** - Object ID, Name, Fields (dynamic rows), PK toggle (multi-column), DataClassification, NotBlank per field, Captions
- **New Page** - Type dropdown (12 BC types), source-table autocomplete from workspace **AND `.alpackages`**, clickable field chips, action chips, smart Usage Category defaults
- **New Codeunit** - Procedures (dynamic rows), SingleInstance toggle, event subscriber hints
- **Build Solution from Description** - natural-language → multi-object plan → AL code

### 🔌 Event Workflows
- **Subscribe to Event** form wizard:
  1. Pick Event Kind (IntegrationEvent / BusinessEvent / InternalEvent) as chips
  2. Pick Host Object Type (codeunit / table / page / report / query / xmlport)
  3. Search & pick the host object (Sales-Post, Customer, ...)
  4. Pick the event from a filterable list (with parameter preview)
  5. Toggle which parameters to include
  6. Describe intent → AI generates subscriber procedure
- **Detect Dead Subscribers** - finds subscribers whose target events no longer exist (post-upgrade audit), suggests AI-generated replacements

### 🛠️ AI Code Quality
- **Clean Up This File** - 12-category cleanup (unused vars, missing ApplicationArea/Caption/ToolTip, WITH → Rec, magic numbers → enums, ...)
- **Auto-Fix AL Errors** - diagnostics-driven self-healing loop
- **Code Action lightbulb** - per-diagnostic `✨ AI Fix this error`

### 📋 Code Review
- **Review Entire Project** - workspace-wide scan, structured Markdown report (Executive Summary / Architecture / Critical Issues / Refactors / Next Actions)
- **Review Recent Changes** - dirty buffers + files modified in the last 24h with a Quality Gate verdict (✅ Safe to commit / ⚠️ Needs minor fixes / ❌ Blockers)
- **Review Active File** - selection or whole file
- **Explain Code** - what it does, how it works, dependencies

### 🏗️ Generators
- **Generate AL Object** - any object from a free-text description
- **Generate Test Codeunit** - GIVEN-WHEN-THEN test stub for current object
- **Generate Documentation** - XML `///` doc-comments for public procedures
- **Convert Requirement to AL Code** - plain English → full implementation

### 🛠️ Apply Pipeline
- **Real file creation** - AI-generated AL code becomes actual `.al` files
- **Inline CodeLens** - `✓ Keep` / `↶ Undo` above every AI edit
- **Diff preview** (opt-in) - see proposed change before applying
- **Cross-file member insertion** - drops a procedure into the right codeunit, with conflict detection (Replace / Skip / Insert as Foo2)

### 🎛️ Tools Picker
Toolbar's **🛠️ Tools** button opens a categorised QuickPick of every action. No need to memorise commands.

---

## 📸 Screenshots

> Screenshots / GIFs coming soon. See [Supportive Documents/AL-Genius-Documentation.html](Supportive%20Documents/AL-Genius-Documentation.html) for the full architecture and feature walkthrough.

---

## 📋 Prerequisites

| Requirement | Version | Notes |
|---|---|---|
| **VS Code** | ≥ 1.85.0 | |
| **Microsoft AL Language Extension** | Latest | For AL diagnostics + language ID |
| **Ollama** | Latest | For local LLM (free). Cloud-only users can skip. |
| **RAM** | ≥ 8 GB | 16 GB recommended for 7B+ models |
| **GPU VRAM** (optional) | ≥ 6 GB | ~5-10× faster than CPU |

---

## ⚙️ Installation

### Option A - From VSIX (recommended during preview)

1. Download the latest `al-genius-*.vsix` from [Releases](https://github.com/TabrezAjaz/al-genius/releases)
2. In VS Code: Extensions panel → `···` menu → **Install from VSIX...**
3. Reload VS Code when prompted

### Option B - Install Ollama (for the default local backend)

```powershell
# Windows
winget install Ollama.Ollama

# macOS
brew install ollama

# Linux
curl -fsSL https://ollama.com/install.sh | sh

# Pull a code model (~9 GB recommended)
ollama pull deepseek-coder-v2:latest

# Lighter alternative (~4.7 GB)
ollama pull qwen2.5-coder:7b
```

### Option C - Use a Cloud LLM Instead

Run `AL Genius: Select AI Model`, pick from the catalogue:
- OpenAI (GPT-4o, GPT-4o mini, o1, ...)
- Anthropic (Claude 3.5 Sonnet, Claude 3 Opus, ...)
- Groq (Llama 3.1 70B, Mixtral, ...)
- OpenRouter (any model on their catalogue)
- DeepSeek, Mistral, Together AI
- Any custom OpenAI-compatible endpoint

API keys are stored in VS Code's **SecretStorage** (OS keychain).

---

## 🏁 Quick Start

1. Open an AL workspace
2. Click the **AL Genius hubot icon** in the Activity Bar (left)
3. Pop the chat out: **↗ Pop Out** to dock it as an editor tab
4. Open the **🛠️ Tools** picker in the chat toolbar - every action is one click away
5. Try:
   - **📄 New Page (Wizard)** → pick `Customer` table → field chips show 100+ Base App fields
   - **🔌 Subscribe to Event** → IntegrationEvent → Codeunit → search "Sales-Post" → pick `OnBeforePostSalesDoc`
   - **📋 Review Entire Project** → structured report opens in a new tab

---

## ⚡ Speed Tips

- Use the **⚡ Fast** response-length preset for conversational chat
- Keep the model warm: set `alGenius.keepAlive` to `30m` or `-1` (forever)
- Lower `alGenius.contextFileMaxChars` if you attach huge files
- Turn off **Enhance Prompts** (✨ toggle in input bar) for quick questions - saves one full round-trip

See the full [performance tuning guide](Supportive%20Documents/AL-Genius-Documentation.html#perf-tips).

---

## ⚙️ Key Settings

| Setting | Default | What it does |
|---|---|---|
| `alGenius.ollamaEndpoint` | `http://localhost:11434` | Ollama API URL |
| `alGenius.model` | `deepseek-coder-v2:latest` | Default Ollama model |
| `alGenius.maxTokens` | `1024` | Cap on LLM response tokens |
| `alGenius.contextWindow` | `8192` | Ollama `num_ctx`. Must hold the system prompt. |
| `alGenius.keepAlive` | `30m` | Time Ollama keeps the model in VRAM |
| `alGenius.preloadOnActivate` | `true` | Warm the model on extension activation |
| `alGenius.temperature` | `0.3` | 0 = deterministic, 1 = creative |
| `alGenius.enhancePrompts` | `false` | Rewrite short prompts into precise specs |
| `alGenius.previewBeforeApply` | `false` | Show diff modal before any AI edit |

Full reference: [Documentation → Settings](Supportive%20Documents/AL-Genius-Documentation.html#settings).

---

## 🗺️ Roadmap

See [ROADMAP.md](ROADMAP.md) for the upcoming sprints, planned features, and long-term direction.

Highlights:
- Page Wizard Phase B - visual webview field picker
- AL Object Outline tree view (sidebar)
- AI Inline Completions (ghost text)
- Cross-Extension Dependency Explorer (graph)
- Event Chain Visualizer (Mermaid)
- AL Refactor Suite (Extract / Inline / WITH → Rec)
- Performance Analyzer
- Security / Permission Auditor
- C/AL → AL migration helper

---

## 🤝 Contributing

Contributions, issues, and feature requests are very welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and PR guidelines.

If you find this useful, **star the repo** ⭐ - it helps a lot.

---

## 🛠️ Built With

- TypeScript + VS Code Extension API
- Node.js native `http` / `https` / `zlib` (zero runtime dependencies)
- [Ollama](https://ollama.com) for local LLM
- Tested with [DeepSeek Coder V2](https://huggingface.co/deepseek-ai/DeepSeek-Coder-V2-Instruct), [Qwen 2.5 Coder](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct), CodeLlama, Llama 3

---

## 📖 Full Documentation

A complete, single-file HTML documentation is shipped with the repo:
[**Supportive Documents/AL-Genius-Documentation.html**](Supportive%20Documents/AL-Genius-Documentation.html)

Open it in any browser. It includes:
- Architecture diagrams (Mermaid)
- Module map
- Per-feature deep-dives
- Every command and setting
- Performance optimisation history
- Troubleshooting table
- Living changelog

---

## 📜 License

[MIT](LICENSE) © Tabrez Ajaz

---

## ⚠️ Disclaimer

AL Genius is an independent, community project. It is **not affiliated with, endorsed by, or sponsored by Microsoft Corporation**. "Microsoft Dynamics 365 Business Central" and "AL" are trademarks of Microsoft Corporation.
