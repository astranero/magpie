---
name: install-vesper
description: Use when a user asks an agent to clone, install, build, or set up the Vesper cross-browser MV3 extension (Chrome, Edge, Brave, Arc, Firefox, Safari) from https://github.com/astranero/vesper, or to load the built extension into the browser. Covers Node.js prerequisites, the npm-workspaces build, Windows PowerShell gotchas, and loading the unpacked extension.
---

# Install Vesper (AI Research Assistant browser extension)

Vesper is an npm-workspaces monorepo. The buildable app is the cross-browser MV3
extension at `apps/extension`; the build outputs are:
- Chromium (Chrome, Edge, Brave, Arc, Vivaldi, Opera): `apps/extension/dist`
- Firefox (Firefox, Zen, Floorp, LibreWolf): `apps/extension/dist-firefox`
- Safari (macOS / iOS): `apps/extension/dist-safari`

## Goal

Produce a working extension build and tell the user how to load it in their
browser.

## Steps

### 1. Check prerequisites

Verify Node.js (v18+, v20 LTS recommended) and npm (v9+) are installed:

```bash
node -v
npm -v
```

If missing on Windows, install and reopen the terminal:

```powershell
winget install OpenJS.NodeJS.LTS
```

Node/npm won't be on the current shell's `PATH` until the terminal is
reopened. If you can't reopen it, invoke the tools by full path, e.g.
`& "C:\Program Files\nodejs\node.exe" -v`.

### 2. Clone (skip if already cloned)

```bash
git clone https://github.com/astranero/vesper.git
cd vesper
```

### 3. Install dependencies from the repo ROOT

This is a workspaces monorepo — install at the root, not inside
`apps/extension`:

```bash
npm install
```

### 4. Build the extension

```bash
npm run build:extension     # Chromium → apps/extension/dist
npm run build:firefox       # Firefox  → apps/extension/dist-firefox
npm run build:safari        # Safari   → apps/extension/dist-safari
# Or build all browser targets at once:
npm run build:all-browsers
```

This runs `tsc` (typecheck), the main Vite build, and the content-script builds.
It is cross-platform.

### 5. Verify the output

`apps/extension/dist` should contain at least:
`manifest.json`, `background.js`, `content.js`, `inject.js`, `net-observer.js`,
`sidepanel.html`, `offscreen.html`, plus `assets/`, `icons/`, and `transformers/`
(the flattened ONNX wasm runtimes). If any are missing, the build did not
complete — re-run step 4 and read the error.

### 6. Load it in the browser

Tell the user to:

- **Chrome / Edge / Brave / Arc / Vivaldi / Opera:**
  1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
  2. Enable **Developer mode**.
  3. Click **Load unpacked** and select `apps/extension/dist`.
  4. Click the Vesper toolbar icon (or press `Alt+V` / `Option+V`) to open the side panel.
- **Firefox / Zen / Floorp / LibreWolf (121+):**
  1. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**.
  2. Select `apps/extension/dist-firefox/manifest.json`.
- **Safari (macOS 13+ / Safari 16.4+ & iOS):**
  1. Run `./scripts/package-safari.sh` with Xcode installed.
  2. Open `safari-app/Vesper/Vesper.xcodeproj`, run the app, and enable **Vesper** in Safari Settings → Extensions.

## Windows / PowerShell notes

- If `npm` fails with "npm.ps1 cannot be loaded because running scripts is
  disabled", call `npm.cmd` (and `npx.cmd`) directly instead of `npm`/`npx`.
- Do not `cd` into a path containing spaces without quoting it.

## Troubleshooting

- **`node`/`npm` not recognized** → Node.js isn't installed or isn't on
  `PATH`. Install it (step 1) and reopen the terminal.
- **`ERESOLVE` peer-dependency errors** → the lockfile expects a clean tree;
  run `npm install` from the repo root. Avoid `--force` unless the user asks.
- **`tsc` type errors** → these fail the build by design; report them, don't
  bypass `tsc`.
- **Build succeeded but `dist` is incomplete** → run `npm run build:extension`
  again from the repo root and inspect the full output.

## Do NOT

- Run `npm install` inside `apps/extension` (breaks workspace hoisting).
- Load the `apps/extension` source folder into the browser — load `dist` / `dist-firefox` / `dist-safari`.
- Commit, push, or open PRs unless the user explicitly asks.
