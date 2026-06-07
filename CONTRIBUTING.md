# Contributing to AL Genius

Thanks for thinking about contributing! AL Genius is a community-driven tool for AL / Business Central developers and every issue, suggestion, and PR helps make it better.

## 🐛 Reporting Bugs

1. Search [existing issues](https://github.com/TabrezAjaz/al-genius/issues) first - your bug might already be tracked
2. Use the **Bug Report** issue template
3. Include:
   - VS Code version
   - AL Genius version
   - Active LLM (Ollama model / cloud provider)
   - Steps to reproduce
   - Expected vs. actual behaviour
   - Output of `AL Genius: Diagnose Symbol Packages` (if related to BC tables/events)

## 💡 Feature Requests

1. Open an issue with the **Feature Request** template
2. Describe the **problem you're solving** (not just the solution you imagined)
3. Link any BC documentation / Microsoft Learn pages relevant to the scenario

## ⭐ If you found this useful

- Star the repo
- Share on LinkedIn / X / BC Yammer
- Write about it in a blog post - link back so others find it
- Mention it to your BC team

---

## 🛠️ Local Development

### Prerequisites
- Node.js ≥ 16
- VS Code ≥ 1.85
- Microsoft AL Language extension (for testing in a real AL workspace)
- Optional: Ollama installed locally with a code model pulled

### Setup
```powershell
git clone https://github.com/TabrezAjaz/al-genius.git
cd al-genius
npm install
```

### Build
```powershell
npm run compile        # one-shot tsc
npm run watch          # incremental tsc -w
```

### Run / Debug
1. Open the repo folder in VS Code
2. Press **F5** → launches an **Extension Development Host** window
3. Open any AL workspace in that window
4. Try the feature you're changing

### Package a VSIX (for manual install)
```powershell
npx vsce package --allow-missing-repository --no-dependencies
# → al-genius-<version>.vsix in repo root
```

---

## 🧱 Project Structure

| Folder | What lives there |
|---|---|
| `src/extension.ts` | Activation + command registrations |
| `src/webview/chatPanel.ts` | The chat UI (sidebar + editor tab + all webview HTML/JS) |
| `src/llm/` | Provider-agnostic LLM layer (interface + registry + secrets + model picker) |
| `src/llm/providers/` | Concrete provider implementations |
| `src/ollama/` | Raw Ollama HTTP client |
| `src/modes/` | Chat modes (Agent / Ask / Plan) |
| `src/prompts/` | AL system prompts + prompt enhancer |
| `src/commands/` | Single-command features (Explain, Fix, Review, etc.) |
| `src/wizards/` | Object wizards (QuickPick + Form webviews + symbol readers) |
| `src/solution/` | Multi-object solution planner |
| `src/cleanup/` | AI Cleanup orchestrator |
| `src/autofix/` | Auto-Fix loop + Code Action provider |
| `src/events/` | Event subscribers, dead detector, `.app` symbol reader, ZIP reader |

Full architecture diagram is in [Supportive Documents/AL-Genius-Documentation.html](Supportive%20Documents/AL-Genius-Documentation.html).

---

## 📋 Coding Guidelines

We try to keep the code:

- **Minimal** - no over-engineering. Only what the change needs.
- **Comment-light** - only add a comment when the **why** is non-obvious (a constraint, a workaround, a surprising invariant). Never narrate **what** the code already says.
- **Self-contained** - zero runtime dependencies. We use Node's built-in `http`, `https`, `zlib`, `path`, `vscode`. Don't add `npm install xyz` without strong justification.
- **VS Code-native UI** - webviews use VS Code CSS variables (`--vscode-editor-background`, etc.) so they match user themes automatically.
- **Backwards-compatible defaults** - never silently break an existing user's workspace settings.

### Style
- 4-space indent, single quotes, semicolons.
- Prefer `const` + arrow functions over `function` declarations inside modules.
- Strict TypeScript (`tsconfig.json`).
- Use `vscode.Uri.fsPath` to read files (avoid raw `path.join` from `Uri.path`).

---

## 🚦 Submitting a PR

1. **Fork** the repo, create a branch (`feat/foo` / `fix/bar`)
2. **Run `npm run compile`** - must be 0 errors
3. **Update [CHANGELOG.md](CHANGELOG.md)** under "Unreleased" (or open a new version section)
4. **Update [Supportive Documents/AL-Genius-Documentation.html](Supportive%20Documents/AL-Genius-Documentation.html)** if the change is user-visible (new feature, command, setting, or UI change)
5. **Open the PR** referencing any related issue
6. **Be patient** - we'll review as soon as we can.

---

## 📜 Licensing

By contributing you agree that your work is released under the [MIT License](LICENSE).
