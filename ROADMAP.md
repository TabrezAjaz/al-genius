# 🗺️ AL Genius - Roadmap

Live roadmap for the AL Genius extension. Reviewed regularly; community input welcome via [Issues](https://github.com/TabrezAjaz/al-genius/issues) and [Discussions](https://github.com/TabrezAjaz/al-genius/discussions).

Legend:
- ✅ **Shipped** - available in the latest release
- 🚧 **In progress** - actively being built
- 📅 **Planned** - committed for an upcoming sprint
- 💡 **Idea** - under consideration / awaiting feedback

---

## ✅ Shipped - v0.1.0 (2026-06-07)

See [CHANGELOG.md](CHANGELOG.md) for the complete list.

Headlines:
- AI Chat (sidebar + editor tab, modes, length presets, Tools picker)
- Multi-LLM (Ollama default + 7 cloud vendors + custom)
- Webview Form Wizards (Table / Page / Codeunit)
- Subscribe-to-Event form wizard + Dead-Subscriber detection
- AI Clean Up + Auto-Fix loop + Code Action lightbulb
- Project Review + Recent Changes Review
- Object / Test / Doc / Requirement generators
- Apply Pipeline with Keep/Undo CodeLens + diff preview
- `.alpackages` symbol indexing for tables AND events

---

## 🚧 In Progress

_Nothing pinned right now - bring an idea, open an issue._

---

## 📅 Sprint A - Next 2 weeks

1. **Page Wizard Phase B** - drag-to-reorder field chips, FastTab grouping in the form, live AL preview pane
2. **AL Object Outline** - sidebar tree view (replaces AZ AL Dev Tools' "AL Code Outline" feature)
3. **AI Inline Completions (ghost text)** - `InlineCompletionItemProvider` powered by the active LLM
4. **First-Run Setup Wizard** - guided onboarding for Ollama install + model pull + first chat
5. **Solution Templates Library** - CRUD / Setup / Integration / Posting presets ready to scaffold

## 📅 Sprint B - Differentiators

6. **Cross-Extension Dependency Explorer** - webview graph of who-depends-on-whom across `.app` files
7. **Event Chain Visualizer** - Mermaid diagram of publisher → subscriber chains using the existing event index
8. **AL Refactor Suite** - Extract Procedure, Extract Variable, Inline, `WITH` → `Rec`, `IF` → `CASE`
9. **Performance Analyzer (AI)** - finds `FindFirst` in loops, missing `SetLoadFields`, repeated `CalcFields`, COMMIT misuse
10. **Security / Permission Auditor** - flags missing permissions, sensitive fields without DataClassification

## 📅 Sprint C - Senior pack parity

11. **Object ID & Field Number Manager** - visual allocation across multiple ranges
12. **XLIFF Translation Helper** - AI-assisted multilingual workflow
13. **Snippet Manager** - AI-generated, project-scoped snippets
14. **AL Formatter / Beautifier** - opinionated formatter aligned with CodeCop
15. **Symbol Quick Search (natural language)** - "the codeunit that posts sales documents" → results

## 💡 Aspirational

- C/AL → AL migration helper
- Upgrade Analyzer (v22 → v25 → v26 breaking changes)
- AL Test Runner integration + coverage reporting
- Telemetry Event Generator
- API Page Designer
- Report Layout Helper
- Sandbox Publish Helper (BC SaaS / on-prem)
- Multi-Repo Workspace Mode

---

## 📅 Polish (continuous)

- Marketplace listing (icon, screenshots, GIFs)
- Settings UI webview (no JSON editing)
- Status bar enhancements (token usage, queue depth)
- Telemetry opt-in (anonymised, privacy-first)
- Localisation (i18n)

---

## 🤝 How to influence the roadmap

- 👍 **Upvote** issues you want first (we look at thumbs-up reactions)
- 💬 **Discuss** ideas in [Discussions](https://github.com/TabrezAjaz/al-genius/discussions)
- 🧪 **Try the latest VSIX** and report what's broken / slow / confusing
- ✨ **Send a PR** - see [CONTRIBUTING.md](CONTRIBUTING.md)

Have a BC scenario you keep hitting that no existing tool solves? Open an issue with the **`enhancement`** label - that's exactly the signal we look for.
