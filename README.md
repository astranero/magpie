<div align="center">

<img src="apps/extension/src/icons/icon128.png" width="88" alt="Vesper logo" />

# Vesper

**Your research companion.**

*A local-first research workspace built into your browser side panel: capture
pages and PDFs, search everything locally, and get grounded answers where every
claim links straight back to the source passage.*

[![Build](https://img.shields.io/github/actions/workflow/status/astranero/magpie/verify.yml?style=flat-square&label=build&labelColor=14161C&color=5E6AD2)](https://github.com/astranero/magpie/actions/workflows/verify.yml)
[![License](https://img.shields.io/badge/license-non--commercial-4F5BD5?style=flat-square&labelColor=14161C)](LICENSE)
[![Cross-Browser MV3](https://img.shields.io/badge/browsers-Chrome%20%C2%B7%20Edge%20%C2%B7%20Brave%20%C2%B7%20Arc%20%C2%B7%20Firefox%20%C2%B7%20Safari-7B8AFF?style=flat-square&labelColor=14161C)](ARCHITECTURE.md)
[![Local first](https://img.shields.io/badge/data-stays%20local-2E9E6E?style=flat-square&labelColor=14161C)](docs/SECURITY.md)

</div>

---

A cross-browser MV3 extension (Chrome, Edge, Brave, Arc, Vivaldi, Opera, Firefox,
and Safari) that turns your browser into a focused, local-first research library.
Capture pages and PDFs, search everything you've collected, chat with your
sources, and run multi-agent deep research — every claim traced back to the exact
paragraph it came from.

```
   capture  ─→  index  ─→  search  ─→  answer
   page,        Orama +    semantic    grounded, with a
   PDF,         ONNX       + keyword   citation on every
   YouTube      embeddings  hybrid     load-bearing claim
```

Nothing leaves your machine except the model calls you configure. Embeddings,
reranking, and the entire library run locally. Existing **Magpie** libraries
and settings migrate seamlessly into **Vesper** on first launch.

## Contents

[Interface](#interface) · [Features](#features) · [Quick start](#quick-start) ·
[Commands](#commands) · [Architecture](#architecture) ·
[Documentation](#documentation) · [Contributing](#contributing) · [License](#license)

## Interface

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/chat-citations.png" alt="Vesper Grounded Chat in Obsidian Dark with Markdown tables, KaTeX math, inline citation chips, and floating composer" width="260" /><br />
      <strong>Grounded Chat &amp; Citations</strong><br />
      <sub>Tables, KaTeX math, follow-ups, clickable <code>[1]</code> <code>[2]</code> chips, Save note, Export chat, and floating composer</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/document-reader.png" alt="Vesper Document Reader showing highlighted CITED source passage" width="260" /><br />
      <strong>Source Traceability</strong><br />
      <sub>Click any citation chip to jump to <code>[CITED]</code> text, find in doc (<code>Cmd/Ctrl+F</code>), ask, download, or copy BibTeX</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/research-plan.png" alt="Vesper in-chat Academic Research Plan card with Start and Cancel controls" width="260" /><br />
      <strong>In-Chat Research Plans</strong><br />
      <sub>Refine <code>/research</code>, <code>/deepresearch</code>, and <code>/academic</code> plans before running</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/sources-library.png" alt="Vesper Sources Library showing Workspace and All Sources tabs, search, and compact import controls" width="260" /><br />
      <strong>Sources Library</strong><br />
      <sub>Workspace &amp; All Sources, instant search, bulk mute/enable, and cross-browser <code>.md</code> / Folder / PDF import</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/light-mode.png" alt="Vesper starter chat view in Crisp Daylight light mode" width="260" /><br />
      <strong>Crisp Daylight Mode</strong><br />
      <sub>Dark-first Obsidian precision + Crisp Light &amp; System themes with live switching</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/settings-appearance.png" alt="Vesper Settings view showing Appearance theme cards and Language switcher" width="260" /><br />
      <strong>Settings &amp; Appearance</strong><br />
      <sub>BYOK, GitHub Copilot SSO, Local CLI companion, themes, and EN / FI UI</sub>
    </td>
  </tr>
</table>

## Features

| | |
| :-- | :-- |
| **Collect** | Web pages, PDFs, Markdown folders, YouTube transcripts, drag-and-drop files, clipboard screenshots (`Cmd/Ctrl+V`), and right-click **"Ask Vesper about selection"** — cross-browser across Chrome, Firefox, and Safari |
| **Find** | Hybrid search — local ONNX semantic embeddings *and* exact Orama BM25 keywords, plus in-document Find (`Cmd/Ctrl+F`) |
| **Ask** | Answers grounded in what you actually saved, with Auto / Sources / Web / General routing, bulk source muting, one-click **Save note** to workspace, and **Export chat** to Markdown |
| **Research** | Multi-stage agents: web, academic (arXiv, Semantic Scholar, OpenAlex, PubMed, CrossRef, HuggingFace), and news, cross-checked |
| **Trace** | Every citation chip jumps straight back to the highlighted `[CITED]` source paragraph with BibTeX copy, Markdown export, and one-click "Ask about this source" |
| **Precision UI** | Zero-clutter 42px unified top bar, floating composer, Obsidian Dark + Crisp Light palettes, bundled Geist Variable typography, and keyboard-first shortcuts (`Cmd/Ctrl+1/2/3`, `Cmd/Ctrl+K`, `Cmd/Ctrl+F`, `Esc`) |
| **Providers** | Any OpenAI-compatible endpoint (OpenRouter, Ollama, OpenAI), GitHub Copilot SSO, or local CLIs (`claude`, `agy`, `copilot`, `gh`) via the loopback companion (`companion-mcp.js` v1.4) |
| **Sync & Migration** | Optional two-way Google Drive sync per workspace (Chrome + Firefox/Safari OAuth fallback), cross-browser Markdown export, and automatic lossless migration from legacy Magpie databases and preferences |
| **i18n** | English and Finnish (`Suomi`) interface with instant live switching |

## Quick start

**You'll need** Node.js 18+ (20 LTS recommended) and npm 9+.

```bash
git clone https://github.com/astranero/magpie.git
cd magpie
npm install                # npm workspaces monorepo — install from the root
npm run build:extension    # Chrome, Edge, Brave, Arc, Vivaldi, Opera → apps/extension/dist
npm run build:firefox      # Firefox, Zen, Floorp, LibreWolf → apps/extension/dist-firefox
npm run build:safari       # Safari (macOS / iOS) → apps/extension/dist-safari
# Or build all browser targets at once:
npm run build:all-browsers
```

The build is cross-platform (macOS, Linux, Windows PowerShell/cmd).

### Load in your browser

- **Chrome / Edge / Brave / Arc / Vivaldi / Opera:**
  1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`)
  2. Turn on **Developer mode**
  3. **Load unpacked** → select `apps/extension/dist`
  4. Click the Vesper icon (or press `Alt+V` / `Option+V`) to open the side panel
- **Firefox / Zen / Floorp / LibreWolf (121+):**
  1. Run `npm run build:firefox`
  2. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**
  3. Select `apps/extension/dist-firefox/manifest.json`
  4. Click the Vesper toolbar icon (or press `Alt+V` / `Option+V`) to open the native Firefox sidebar
- **Safari (macOS 13+ / Safari 16.4+ & iOS):**
  1. Install Xcode from the Mac App Store and run `./scripts/package-safari.sh`
  2. Open `safari-app/Vesper/Vesper.xcodeproj` in Xcode and press **Run**
  3. Enable **Vesper** in **Safari → Settings → Extensions**, then click the Vesper toolbar icon (or press `Option+V`) to toggle the slide-over research drawer

> [!TIP]
> **Installing with an AI agent?** Point it at
> [.opencode/skill/install-magpie/SKILL.md](.opencode/skill/install-magpie/SKILL.md) —
> a step-by-step guide it can follow to clone, build, and load Vesper.

> [!NOTE]
> **Windows:** if `node`/`npm` aren't on your `PATH`, install Node.js LTS
> (`winget install OpenJS.NodeJS.LTS`) and reopen your terminal. If your
> execution policy blocks `npm.ps1`, call `npm.cmd` directly.

## Commands

| Command | What it does |
| :--- | :--- |
| `/research <topic>` | Web search + cited report in ~30s |
| `/deepresearch <topic>` | Multi-stage: web + academic + news, cross-checked |
| `/academic <topic>` | Papers only (Semantic Scholar, OpenAlex, PubMed, CrossRef, arXiv, HuggingFace) |
| `/recall <topic>` | Search your captured library (pull relevant docs from All Sources) |
| `/page <question>` | Ask about the current browser tab (not saved) |
| `/analyze [focus]` | Analyze all workspace sources |
| `/follow <url>` | Preview a link inside the panel — capture it if it's a keeper |
| `/data <question>` | Web-data agent: discover a site's APIs, fetch and analyze (opt-in; enable in Settings) |
| `/compare <topic>` | Compare concepts from your sources |
| `/timeline <topic>` | Chronological timeline from your sources |
| `/challenge <topic>` | Devil's advocate analysis of assumptions and counterarguments |
| `/connect <topic>` | Cross-domain patterns, parallels, and mental models |
| `/extract <topic>` | Extract key insights, decisions, and action items from sources |
| `/brief <topic>` | Concise executive briefing |
| `/grill <topic>` | Stress-test a plan — one question at a time; closes with Decisions / Open gaps / Next steps |
| `/teach [topic]` | Build a course from this workspace's research and step through numbered lessons, each with an interactive quiz; `/teach reset` rebuilds it |
| `/flashcard [topic]` | Build a smart study deck from this workspace and play it in a full-panel card player |
| `/create-skill [instruction]` | Distill workspace research into a reusable slash command |
| `/clear` | Reset chat |
| `/help` | List all available commands (including custom skills) |

## Architecture

A cross-browser MV3 extension organized into three logical layers — running as a
**Service Worker + Offscreen document** on Chromium, or a **unified Background
Page** on Firefox and Safari — paired with a single React UI hosted inside
Chromium's **Side Panel**, Firefox's **Sidebar**, or Safari's **Slide-over
Drawer**.

```
Background Engine        Panel UI                 Compute / Parsing
(SW on Chromium;         (Side Panel · Sidebar    (Offscreen on Chromium;
 unified Background Page  · Slide-over Drawer)     in-process in Background
 on Firefox & Safari)                              Page on Firefox & Safari)
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│ Chat streaming   │     │ ChatView         │     │ PDF parser       │
│ Research agents  │     │ SettingsView     │     │ HTML parser      │
│ Capture pipeline │────▶│ Sources library  │     │ Embeddings (ONNX)│
│ Auth (Copilot/   │     │ DocumentView     │     │ Reranker (ONNX)  │
│   Google Drive)  │     │ Field log        │     │ Inference worker │
└────────┬─────────┘     └──────────────────┘     └────────┬─────────┘
         │                                                 │
         └─────────────── IndexedDB ◄──────────────────────┘
                         VesperDB (auto-migrates MagpieDB)
                         documents · chunks · chats · history
                         Orama vector index (in-memory)
```

Built with TypeScript · React · Vite · ONNX Runtime · IndexedDB ·
Orama · Tailwind CSS.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full breakdown.

## Documentation

| | |
| :-- | :-- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Component map |
| [apps/extension/DESIGN.md](apps/extension/DESIGN.md) | Vesper design system |
| [docs/SECURITY.md](docs/SECURITY.md) | Trust model, CSP, egress |
| [docs/STORAGE.md](docs/STORAGE.md) | IndexedDB schema |
| [docs/CAPTURE.md](docs/CAPTURE.md) | Capture paths |
| [docs/RESEARCH-PIPELINE.md](docs/RESEARCH-PIPELINE.md) | Agents & synthesis |
| [docs/CITATIONS.md](docs/CITATIONS.md) | Anchor grammar |
| [docs/MCP.md](docs/MCP.md) | MCP server config |
| [docs/TESTING.md](docs/TESTING.md) | Test suite |
| [CHANGELOG.md](CHANGELOG.md) | What changed, newest first |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). PRs welcome.

## License

Non-Commercial Source-Available — see [LICENSE](LICENSE).

**Free for personal and educational use.** Commercial use requires explicit permission.

<div align="center">

<sub>Built in Helsinki by <a href="https://github.com/astranero">Kozheen Taher Esa</a></sub>

</div>
