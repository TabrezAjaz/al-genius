# 🚀 AL Genius - Launch Playbook (v0.1.0)

Step-by-step plan for the first public release on GitHub + LinkedIn + YouTube.
Pre-Marketplace, post-internal-testing.

---

## ✅ Phase 0 - Pre-flight (today, 30 min)

These run BEFORE you touch GitHub.

### 0.1 Final smoke test in a clean VS Code window
1. Close all VS Code windows
2. `npx vsce package --allow-missing-repository --no-dependencies`
3. Install the produced `al-genius-0.1.0.vsix` in a clean VS Code profile:
   ```powershell
   code --install-extension al-genius-0.1.0.vsix --profile=test-launch
   code --profile=test-launch
   ```
4. Open a real AL workspace
5. Smoke checklist:
   - [ ] Chat opens; Pop Out works
   - [ ] Tools picker shows all categories
   - [ ] `📄 New Page (Wizard)` → autocomplete shows Customer / Vendor / Item
   - [ ] `🔌 Subscribe to Event` → after first-time index, IntegrationEvent shows non-zero count
   - [ ] `📋 Review Entire Project` → produces a markdown report
   - [ ] `⏹ Stop` button → instantly releases Send

### 0.2 Fix any blocker now
If anything fails, fix and rebuild before continuing.

---

## 📦 Phase 1 - GitHub Repository (1 hour)

### 1.1 Create the repo
1. GitHub → **New repository**
2. Name: **`al-genius`**
3. Owner: `TabrezAjaz`
4. Description: `AI Assistant for Microsoft Dynamics 365 Business Central AL Development. Local-first (Ollama) and cloud-ready. VS Code extension.`
5. Public ✅
6. **Do NOT** initialise with README / license / .gitignore (we already have them)
7. Click **Create repository**

### 1.2 Push the code
```powershell
cd C:\Users\tabre\al-genius

# Init + commit
git init -b main
git add .
git status         # verify .alpackages NOT included (should be ignored)
git commit -m "feat: AL Genius v0.1.0 - initial public release"

# Connect + push
git remote add origin https://github.com/TabrezAjaz/al-genius.git
git push -u origin main
```

> 💡 If `git push` asks for credentials, use a GitHub Personal Access Token (Settings → Developer settings → Tokens → Fine-grained, scope: this repo + `Contents: read+write`).

### 1.3 Configure repo settings
On the GitHub repo page:

- **About** (right sidebar gear):
  - Description: same as step 1.1
  - Website: leave blank for now (or LinkedIn profile)
  - Topics: `vscode-extension`, `business-central`, `dynamics-365`, `al-language`, `ai`, `llm`, `ollama`, `microsoft-dynamics`, `bc-developer`, `copilot`
- **Settings → General**:
  - Default branch: `main` ✅
  - Features: enable **Issues** and **Discussions**
- **Settings → Features → Discussions** → **Set up discussions**
  - Pick categories: General / Q&A / Ideas / Show and Tell

### 1.4 Create the v0.1.0 release
1. Go to **Releases → Create a new release**
2. **Choose a tag**: `v0.1.0` (Create new tag on publish)
3. **Release title**: `🚀 AL Genius v0.1.0 - First Public Release`
4. **Description** - paste:
   ````markdown
   # AL Genius v0.1.0 🎉

   The first public release of **AL Genius** - an AI assistant for Microsoft Dynamics 365 Business Central AL development. Runs **locally** by default (Ollama), supports every major cloud LLM, and ships with a complete Apply pipeline so AI-generated code becomes real `.al` files with Keep/Undo CodeLens.

   ## Highlights
   - 💬 Rich AI chat (3 modes, 3 length presets, Pop Out, smart auto-scroll, true HTTP abort)
   - 🌐 Multi-LLM: Ollama + OpenAI + Anthropic + Groq + OpenRouter + DeepSeek + Mistral + Together + custom endpoints
   - 🪄 Form-based wizards: Table / Page / Codeunit (no more step-by-step QuickPicks)
   - 🔌 Subscribe-to-Event form wizard with Base App event indexing from `.alpackages`
   - 🛠️ AI Cleanup + Auto-Fix loop + Code Action lightbulb
   - 📋 Project Review + Recent Changes Review
   - 🏗️ Generators: Object / Test / Doc Comments / Requirement-to-AL
   - 🛠️ Tools picker in toolbar

   ## Install
   1. Download `al-genius-0.1.0.vsix` from the assets below
   2. VS Code → Extensions → `···` menu → **Install from VSIX...**
   3. Reload

   Make sure [Ollama](https://ollama.com) is installed and you've pulled a model:
   ```
   ollama pull deepseek-coder-v2:latest
   ```

   Full feature list: [CHANGELOG.md](https://github.com/TabrezAjaz/al-genius/blob/main/CHANGELOG.md)
   Full documentation: [Supportive Documents/AL-Genius-Documentation.html](https://github.com/TabrezAjaz/al-genius/blob/main/Supportive%20Documents/AL-Genius-Documentation.html)

   ⭐ If this saves you time, star the repo - it really helps.
   ````
5. **Attach binaries**: drag `al-genius-0.1.0.vsix` into the upload area
6. **Set as the latest release** ✅
7. Click **Publish release**

### 1.5 Pin announcements in Discussions
Create a pinned discussion:
- **Title**: `👋 Welcome - read me first`
- **Body**: short intro + link to README + link to ROADMAP + how to file bugs vs. ideas

---

## 🎬 Phase 2 - Demo Videos (1-2 weeks, parallel with promo)

You said you'll record tool-by-tool videos. Suggested order (lowest effort → highest impact):

| # | Video | Length | Key shots |
|---|---|---|---|
| 1 | **30-sec intro** - what is AL Genius | 0:30 | Logo → Chat opening → Tools picker → tagline |
| 2 | **New Table wizard** | 1:00 | Form open → fields → PK chips → Generate → file created |
| 3 | **New Page wizard** | 1:30 | Source table → autocomplete `Customer` → field chips → Generate |
| 4 | **Subscribe to Event** | 2:00 | Kind chips → Codeunit → search `Sales-Post` → pick event → intent → Generate |
| 5 | **Build Solution** | 2:30 | Describe a feature → plan → multi-object generation → Apply All |
| 6 | **Detect Dead Subscribers** | 2:00 | Run on a v25 project → list → AI suggest replacement → Apply |
| 7 | **Review Entire Project** | 1:30 | One click → markdown report opens side-by-side |
| 8 | **Tools tour** | 2:00 | Quick walk through every Tools picker entry |

Record tips:
- 1920×1080, 30fps, zoom level 150% in VS Code
- Show a real BC workspace with `.alpackages` populated
- No audio? Add captions with [Veed.io](https://veed.io) or `ffmpeg`
- Upload to YouTube → set as Unlisted while polishing → make Public at launch

---

## 📣 Phase 3 - LinkedIn Promotion (launch day + week 1)

### Launch-day post (Day 0)

Format suggestion:

```
🚀 Launching AL Genius - an AI assistant for Microsoft Dynamics 365 Business Central AL developers.

After [N] weeks of building, the v0.1.0 is live on GitHub.

What it does:
✅ AI chat fine-tuned for AL (knows AL0118, AA0137, AS0020, ...)
✅ Form-based wizards for Table / Page / Codeunit (no more 11-step QuickPicks)
✅ Subscribe to Base App events with one click - `.alpackages` indexed automatically
✅ Detect dead subscribers after BC upgrades
✅ Project-wide AI code review
✅ Runs 100% locally via Ollama - your AL code never leaves your machine
✅ Switchable to OpenAI / Anthropic / Groq / etc. when you want extra power

It's free, open-source (MIT), and made by an AL developer for AL developers.

⭐ GitHub: github.com/TabrezAjaz/al-genius
🎥 Demo: [YouTube link]

If you work with Business Central, give it a star and tell me what's missing.

#BusinessCentral #Dynamics365 #ALLanguage #DevTools #AI #OpenSource
```

Attach the 30-sec intro video.

### Week 1 - one post per day

| Day | Topic | Hook |
|---|---|---|
| 1 | Launch post | as above |
| 2 | Table wizard | "How I made BC table creation 5× faster" |
| 3 | Page wizard | "Page wizard with Customer table autocomplete" |
| 4 | Subscribe to Event | "Stop hunting for OnBeforePostSalesDoc - pick it from a dropdown" |
| 5 | Dead subscriber detection | "Found 12 dead subscribers in a real BC v25 → v26 upgrade. Watch:" |
| 6 | Project Review | "AI just reviewed 200 files of AL in 30 seconds" |
| 7 | Lessons learned + roadmap | tease Sprint A items |

### Other channels
- **MSDyn365BC subreddit** - value-first post, link in comments
- **BC community forums** (community.dynamics.com)
- **X (Twitter)** - same thread style as LinkedIn
- **DevOps blog / Medium article** - long-form deep dive on architecture

---

## 📈 Phase 4 - Feedback Loop (week 2-4)

- Triage issues within 48 h (label `bug` / `enhancement` / `question`)
- Ship a **v0.1.1** patch within week 1 with any critical fixes
- Aim for **v0.1.2** within week 3 with top-voted enhancement
- Update [ROADMAP.md](ROADMAP.md) based on community input

---

## 🏪 Phase 5 - VS Code Marketplace (after v0.2.0)

When you have:
- 50+ GitHub stars
- 5+ unsolicited GitHub issues from real users
- 2-3 weeks of stability with no critical bugs
- A polished 128×128 icon
- A few high-quality screenshots / GIFs in the README

Then publish to the Marketplace:

1. **Azure DevOps account** (free) - https://dev.azure.com
2. **PAT** with Marketplace `Manage` + `Acquire` scope
3. **Publisher** - https://marketplace.visualstudio.com/manage → already `tabrez-ajaz`
4. Add the icon to `package.json`:
   ```json
   "icon": "resources/icons/al-genius-128.png"
   ```
5. Add the icon file at `resources/icons/al-genius-128.png` (128×128 PNG, transparent bg)
6. Bump version to `0.2.0` in `package.json`
7. `npx vsce login tabrez-ajaz` → paste PAT
8. `npx vsce publish` → live in ~5 min

---

## 🔁 Routine commands

```powershell
# Build + package
npm run compile && npx vsce package --allow-missing-repository --no-dependencies

# Bump version + create tag + push
$v = "0.1.1"
(Get-Content package.json) -replace '"version": ".*"', ('"version": "' + $v + '"') | Set-Content package.json
git commit -am ("chore: bump version to v" + $v)
git tag ("v" + $v)
git push --follow-tags

# Create new GitHub release with the produced VSIX (manual via UI)
```

---

## 🆘 If something breaks at launch

1. **Pull the release** (Edit release → check "Set as a pre-release" or delete tag)
2. **Hotfix on `main`**, build new VSIX
3. **Re-publish** as `v0.1.1`
4. Post update on LinkedIn pinned to launch post

Stay calm - it's just a VSIX, not surgery.

---

🚀 **Ready when you are.** Start at Phase 0 above.
