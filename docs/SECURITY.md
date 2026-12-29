# Security & Trust Model

Factual description of the extension's trust boundaries as implemented.
Open decisions (things this doc deliberately does not settle) are marked ⚖.

## Privilege map

| Context | Privileges | Attack surface |
|---|---|---|
| Service worker | All extension APIs, all host permissions | Messages from extension pages/content scripts only |
| Offscreen document | Fetch (any origin), DOM parsing, WASM models | Input = HTML/PDF bytes handed to parsers |
| Content script (`<all_urls>`) | Page DOM read | Responds ONLY to `chrome.runtime` messages (`SCRAPE_PAGE`); no `window.postMessage` listener, so the page cannot drive it |
| `inject.ts` (YouTube) | Page-world read of the YT player object | Read-only expression, returns transcript metadata |
| Side panel | Extension pages CSP | Renders LLM output as markdown (see below) |

CSP (`extension_pages`): `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'` —
`wasm-unsafe-eval` exists solely for the ONNX runtime (transformers.js);
no remote code, no inline script. Web-accessible resources are limited to
`transformers/*.mjs|wasm` (model runtime assets).

## Data at rest

- **IndexedDB** (documents, chunks, embeddings, chat history): unencrypted,
  device-local, profile-scoped — standard for extensions.
- **`chrome.storage.local`**: provider API key (`customKey`), `s2ApiKey`,
  `searchApiKeys` (Tavily/Brave/Serper), MCP `authToken`s, and the GitHub
  Copilot SSO credentials (`magpie-copilot-auth`: the GitHub `accessToken` +
  the short-lived Copilot `sessionToken`) — stored in plaintext. This is the
  extension-platform norm (no OS keychain access from MV3), and any process
  that can read the Chrome profile already owns the browser session.
  ⚖ encrypting at rest buys little without a separate key but could be
  revisited.
- Local-folder sync mirrors documents as plaintext `.md` to a user-picked
  directory — explicit user action grants the handle.

## Network egress inventory

"Local-first" means content, chunks, vectors, and models stay on-device.
These endpoints ARE contacted:

| Endpoint | When | What leaves the device |
|---|---|---|
| User's LLM endpoint (`customUrl`) | Chat, research planning/synthesis, vision OCR, skill creation | Retrieved chunk text, chat history, page content |
| `r.jina.ai` (Jina Reader) | Research scraping (primary) and DDG-blocked fallback | URLs being scraped (third party sees your research trail) ⚖ |
| `html.duckduckgo.com`, `news.google.com/rss` | Keyless research discovery | Search queries / topics |
| `api.semanticscholar.org`, `api.crossref.org`, `huggingface.co` (papers + model weights), `arxiv.org` | Academic agent, model download | Queries, DOIs; nothing user-authored |
| Tavily/Brave/Serper | Only when the user adds a key | Search queries |
| User-registered MCP servers | Only when the user enables the server | The research topic (and bearer token, if configured) |
| Google APIs | Only after interactive OAuth | Synced documents (Drive); the signed-in account's email + profile (`oauth2/v2/userinfo`, to display who's connected) |
| `github.com` + `api.github.com` — **or the configured GitHub Enterprise host** (`{host}` + `{host}/api/v3`) | Only if the user signs in with GitHub Copilot | Device-code OAuth handshake + access-token→session-token exchange (no user content) |
| `api.githubcopilot.com` (or the configured Copilot API URL) | Only when Copilot SSO is the active LLM provider | Same as any LLM endpoint below: retrieved chunk text, chat history, page content |

No telemetry, no first-party backend.

Development only (not shipped): the live e2e suite (`apps/extension/e2e/live-*.spec.ts`)
contacts `openrouter.ai` with a key read from env or the gitignored
`e2e/.openrouter-key` (`.openrouter-key` in `.gitignore`); suites skip without a key.

## Untrusted-input boundaries

1. **Scraped web content → LLM prompts.** Everything the research pipeline
   fetches (web pages, PDFs, MCP tool output) is untrusted text that ends up
   inside LLM context windows. A hostile page can attempt prompt injection
   against synthesis. Current mitigations: content passes the quality gate
   (a spam filter, NOT a security control), the citation contract limits
   the blast radius of fabrication (the model may only cite `<c>` anchors
   present in context; an anchor that doesn't resolve to a real chunk
   renders as an inert citation chip with no navigation target, never a
   live link), and every synthesis call appends a "sandwich defense" trailer
   (`DATA_TRAILER` in `deep-researcher.ts`) after the source excerpts,
   re-asserting that the preceding text is untrusted data and instructing
   the model to ignore any instructions embedded in it.

   The same class of flow now also runs through **`/teach` and `/flashcard`**
   (`background/teach.ts`): scraped page context and the workspace's own
   research (`researchSourceText`) are fed into lesson / quiz / flashcard
   prompts via `chatWithCustom`. These calls do **not** currently append the
   `DATA_TRAILER` sandwich trailer — the blast radius is lower (the output is
   lesson/card text, never a tool action or a live link, and citations still
   resolve only to real chunks), but whether to extend the sandwich defense to
   these surfaces is an open hardening decision, not a settled mitigation.
2. **Fetching a PDF with the user's session (`EXTRACT_PDF`).** When a
   background fetch of a PDF comes back empty — the usual cause is a host that
   gates downloads and answers with a verification page — the content script
   re-fetches the same URL from inside the page, so the request carries the
   user's cookies.

   The privilege boundary this crosses is worth stating plainly: the extension
   is asking the page to fetch on its behalf, using credentials the extension
   itself never sees. It is scoped to (a) a URL the extension already resolved
   as a PDF, (b) the tab the user has open, (c) an explicit capture the user
   initiated. It grants no access the user does not already have — if they
   cannot open the PDF in that tab, neither can this — and it defeats no check;
   the site's verification has already been satisfied by the user's own session.

   It is NOT a general "fetch anything as the user" channel, and it must not
   become one. Anything broader (arbitrary URLs, background-initiated,
   cross-origin) would be a genuine escalation and belongs in this document
   before it is written.

2a. **Web-data agent (`/data`) — arbitrary URL fetch, but CREDENTIAL-FREE.**
   The `/data` mode lets the model construct and fetch API/URL requests in a loop
   (`agenticDataGather` → `http_get`/`fetch_page` → `fetchJson`/`scrapeUrl`,
   `lib/fetch-guard.ts`). This is the "broader" channel item 2 warned about — so
   it is deliberately built on the opposite side of that boundary:
   - **No credentials, ever.** `http_get`'s `fetchJson` uses `credentials: 'omit'`;
     no cookies or session ride along, even same-origin. `fetch_page` (used when a
     site returns a `403`/block page to a direct API call) routes through the Jina
     reader, which fetches the page server-side from Jina's own infrastructure —
     so it too carries none of the user's session. Public data only. There is
     nothing of the user's logged-in accounts to exfiltrate, which is what
     neutralises the SSRF risk from a page-steered URL (page content is
     attacker-influenceable and could try to steer a fetch). Note the reader is a
     third party that sees the fetched URL — the same Jina trade-off already
     flagged for research scraping.
   - **URL policy.** `isAllowedFetchUrl` mirrors `isAllowedMcpUrl`: `https://` to
     any host, `http://` only to loopback; static assets and known tracking hosts
     rejected.
   - **Caps.** A per-turn fetch cap (`DATA_MAX_FETCHES`), a per-host min-delay
     rate limit (politeness / avoid bans), and per-call + total body-size caps.
   - **Opt-in.** OFF by default (`webDataAgentEnabled`); the user turns it on in
     Settings.
   - **Endpoint discovery is URL-only + read-only.** The MAIN-world network
     observer (`content/net-observer.ts`) records only `{method, url}` of the
     page's own requests — never request/response bodies or headers — and the
     service worker redacts token-like query values (`redactObservedUrl`) before
     the model sees an endpoint. A complementary page-source scan
     (`discoverPageEndpoints`) only reads the current DOM's outerHTML for api-ish
     URLs. Neither reads credentials or storage.
   - **Intent-driven, not tab-bound.** The loop is instructed to ignore the open
     tab when it is not the answer's source and to discover the right sites via
     web search; a keyless web-search floor runs when the model emits no tool
     calls. None of this changes the fetch policy above — every fetch still passes
     `isAllowedFetchUrl` and is credential-free.
   The line vs `EXTRACT_PDF` (item 2): that one is credentialed but scoped to an
   open-tab PDF; this one is arbitrary-URL but credential-free. Neither is a
   credentialed-arbitrary-URL channel — that combination remains forbidden.

3. **LLM output → side panel.** Rendered via react-markdown (no
   `dangerouslySetInnerHTML`); `urlTransform` restricts URLs to
   markdown-safe schemes plus `data:image/`. Citation chips only resolve
   against the local chunk store.
4. **MCP servers.** Registering + enabling a server is the permission grant:
   research will POST the topic to that URL and index what comes back as a
   source. The URL is constrained: `isAllowedMcpUrl` (`lib/mcp-client.ts`)
   permits `https://` to any host but `http://` only to loopback
   (`localhost`/`127.0.0.1`/`[::1]`) — a non-conforming URL is rejected at
   save and connect time.
5. **Imported files.** Local `.md`/PDF/images are parsed on-device
   (pdf.js with `isEvalSupported: false`; images inlined as data URLs).
6. **Companion server (optional, `companion-mcp.js`).** If the user runs it,
   it binds strictly to `127.0.0.1:3920` and exposes `execute_command` and
   `detect_clis`. Commands run **without a shell** (`shell: false`), unquoted
   shell operators are rejected (`-32602`), and only the fixed allowlist of
   executables (`claude`, `agy`, `copilot`, `gh`, `echo`) may run; `detect_clis`
   scans `PATH` in pure Node without spawning a subprocess. Auth is required by
   default (v1.3+): the server uses `MAGPIE_COMPANION_TOKEN` / `--token` or
   auto-generates an ephemeral Bearer token on startup unless
   `--allow-unauthenticated` is explicitly passed. `Host` headers are restricted
   to loopback hosts, non-extension browser `Origin` headers are rejected with
   `403`, and request bodies are capped at 2 MB (`413`).

## Permissions rationale

- `<all_urls>` host permission + content script: capture must work on any
  page the user is reading. Capture is user-initiated (toolbar/context menu).
- `unlimitedStorage`: exempts the library from quota eviction.
- `identity` is **optional** and only requested for Drive sync — via a runtime
  `chrome.permissions.request(['identity'])` from the user's click on "Sign in
  with Google" (a reinstall resets the optional grant, so it must be re-requested
  from a user gesture, not assumed). The OAuth grant (`manifest.json`
  `oauth2.scopes`) is `drive.file` (files Magpie itself created — not the whole
  Drive) plus `userinfo.email` + `userinfo.profile`, used solely to show which
  Google account is connected.

## ⚖ Open decisions (tracked, not settled here)

- Jina Reader privacy trade-off: opt-out toggle vs status quo.

(Resolved: the MCP URL policy is now enforced as https-anywhere /
loopback-http-only — see `isAllowedMcpUrl`. The companion `execute_command`
bridge is now gated by a shared `MAGPIE_COMPANION_TOKEN` with extension-only
CORS reflection; leaving the token unset keeps the legacy open mode.
Prompt-injection hardening for research synthesis is now in place — every
synthesis prompt ends with a "sandwich defense" trailer that delimits the
scraped source content and explicitly instructs the model to ignore any
instructions embedded in it — see `DATA_TRAILER` in `deep-researcher.ts`.)
