<div align="center">

<img src="apps/extension/src/icons/icon128.png" width="88" alt="" />

# Magpie

**Your research collector.**

*A magpie gathers what glitters and keeps it somewhere safe. This one does it for
reading: capture the page, keep the source, and every answer comes back with a
thread you can pull.*

[![Build](https://img.shields.io/github/actions/workflow/status/astranero/magpie/verify.yml?style=flat-square&label=build&labelColor=392C23&color=406D53)](https://github.com/astranero/magpie/actions/workflows/verify.yml)
[![License](https://img.shields.io/badge/license-non--commercial-D15F2E?style=flat-square&labelColor=392C23)](LICENSE)
[![Chrome MV3](https://img.shields.io/badge/chrome-MV3-CD7087?style=flat-square&labelColor=392C23)](ARCHITECTURE.md)
[![Local first](https://img.shields.io/badge/data-stays%20local-406D53?style=flat-square&labelColor=392C23)](docs/SECURITY.md)

</div>

---

A Chrome extension that turns your browser into a personal research library.
Capture pages and PDFs, search everything you've collected, chat with your
sources, and run multi-agent deep research — every claim traced back to the
paragraph it came from.

```
   capture  ─→  index  ─→  search  ─→  answer
   page,        Orama +    semantic    grounded, with a
   PDF,         ONNX       + keyword   citation on every
   YouTube      embeddings  hybrid     load-bearing claim
```

Nothing leaves your machine except the model calls you configure. Embeddings,
reranking, and the whole library run locally.

## Contents

[Interface](#interface) · [Features](#features) · [Quick start](#quick-start) ·
[Commands](#commands) · [Architecture](#architecture) ·
[Documentation](#documentation) · [Contributing](#contributing) · [License](#license)

## Interface

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/chat-citations.png" alt="Grounded Chat with Markdown tables, KaTeX math, and inline citation chips" width="260" /><br />
      <strong>Grounded Chat &amp; Citations</strong><br />
      <sub>Tables, KaTeX math, follow-ups, and clickable <code>[1]</code> <code>[2]</code> source chips</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/document-reader.png" alt="Document Reader showing highlighted CITED source passage" width="260" /><br />
      <strong>Source Traceability</strong><br />
      <sub>Click any citation chip to jump directly to the <code>[CITED]</code> passage</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/research-plan.png" alt="In-chat Academic Research Plan card with Start and Cancel controls" width="260" /><br />
      <strong>In-Chat Research Plans</strong><br />
      <sub>Refine <code>/research</code>, <code>/deepresearch</code>, and <code>/academic</code> plans before running</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/lore-library.png" alt="Lore Research Library showing Workspace and Global Lore tabs, search, and import tools" width="260" /><br />
      <strong>Research Library (Lore)</strong><br />
      <sub>Workspace &amp; Global Lore, full-text search, and <code>.md</code> / Folder / PDF import</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/theme-ghibli.png" alt="Studio Ghibli illustrated theme on Magpie starter chat view" width="260" /><br />
      <strong>Illustrated Scenes (Ghibli)</strong><br />
      <sub>Light, Dark, Village, and Ghibli palettes with instant switching</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/settings-dark.png" alt="Settings view in Dark theme showing Appearance palettes and Language switcher" width="260" /><br />
      <strong>Settings &amp; Ink Dark Mode</strong><br />
      <sub>BYOK, GitHub Copilot SSO, Local CLI companion, themes, and EN / FI UI</sub>
    </td>
  </tr>
</table>

## Features

| | |
| :-- | :-- |
| **Collect** | Web pages, PDFs, Markdown folders, and YouTube transcripts into one local library |
| **Find** | Hybrid search — local ONNX semantic embeddings *and* exact Orama BM25 keywords |
| **Ask** | Answers grounded in what you actually saved, with Auto / Sources / Web / General routing |
| **Research** | Multi-stage agents: web, academic (arXiv, Semantic Scholar, OpenAlex, PubMed, CrossRef, HuggingFace), and news, cross-checked |
| **Trace** | Every citation chip jumps straight back to the highlighted `[CITED]` source paragraph |
| **Providers** | Any OpenAI-compatible endpoint (OpenRouter, Ollama, OpenAI), GitHub Copilot SSO, or local CLIs (`claude`, `agy`, `copilot`, `gh`) via the loopback companion (`companion-mcp.js` v1.4) |
| **Sync** | Optional two-way Google Drive sync — one subfolder per workspace, restores everything back after a reinstall |
| **Themes & i18n** | 4 palettes (`Light`, `Dark`, `Village`, `Ghibli`) + English and Finnish (`Suomi`) interface |

## Quick start

**You'll need** Node.js 18+ (20 LTS recommended) and npm 9+.

```bash
git clone https://github.com/astranero/magpie.git
cd magpie
npm install            # npm workspaces monorepo — install from the root
npm run build:extension
```

The build is cross-platform (macOS, Linux, Windows PowerShell/cmd) and writes to
`apps/extension/dist`.

Then load it:

1. Open `chrome://extensions` (or `edge://extensions`)
2. Turn on **Developer mode**
3. **Load unpacked** → select `apps/extension/dist`
4. Click the Magpie icon to open the side panel

> [!TIP]
> **Installing with an AI agent?** Point it at
> [.opencode/skill/install-magpie/SKILL.md](.opencode/skill/install-magpie/SKILL.md) —
> a step-by-step guide it can follow to clone, build, and load Magpie.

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
| `/recall <topic>` | Search your captured library (pull relevant docs from Global Lore) |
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

A Chrome MV3 extension in three parts: a service worker that thinks, a side
panel you talk to, and an offscreen document that does the heavy lifting.

```
Service Worker              Side Panel              Offscreen
┌──────────────────┐     ┌──────────────────┐    ┌──────────────────┐
│ Chat streaming   │     │ ChatView         │    │ PDF parser       │
│ Research agents  │     │ Settings         │    │ HTML parser      │
│ Capture pipeline │────▶│ LoreView         │    │ Embeddings (ONNX)│
│ Auth (Copilot/   │     │ DocumentView     │    │ Reranker (ONNX)  │
│   Google Drive)  │     │ Field log        │    │ Inference worker │
└────────┬─────────┘     └──────────────────┘    └──────────────────┘
         │                                               │
         └────────────── IndexedDB ◄─────────────────────┘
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
