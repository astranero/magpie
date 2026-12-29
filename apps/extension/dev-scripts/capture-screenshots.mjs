import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_PATH = path.resolve(__dirname, '../dist');
const OUT_DIR = path.resolve(__dirname, '../../../docs/screenshots');

const DOCS = [
  {
    name: 'Sulfide Solid Electrolytes — 2026 Roadmap.md',
    content: `# Sulfide Solid Electrolytes — 2026 Roadmap

## Conductivity Benchmarks

Argyrodite sulfide electrolytes ($\\mathrm{Li_6PS_5Cl}$) reach room-temperature ionic conductivity of **12.4 mS/cm** under 2–5 MPa stack pressure, outperforming oxide garnet LLZO (1.1 mS/cm at 0.5 MPa).

## Pack Energy Projections

Thin Li-metal anodes lift pack-level energy density to $E_g \\approx 450\\ \\mathrm{Wh/kg}$ when paired with dry-room sulfide sheet casting.`,
  },
  {
    name: 'arXiv 2601.08412 — Li-Metal Dendrite Suppression.md',
    content: `# Interfacial Dendrite Suppression in Li-Metal Anodes

## Abstract

We demonstrate an atomic-layer-deposited $\\mathrm{Li_3N}$–Ag nanocomposite interlayer that maintains **91.4% capacity retention after 1,200 cycles at 4C fast charging** under 2 MPa external stack pressure.

## Key Mechanism

Silver nanoparticles form a solid-solution lithiophilic alloy during initial formation, homogenizing local current density and preventing lithium filament nucleation along sulfide grain boundaries.`,
  },
  {
    name: 'NREL — Oxide Garnet (LLZO) Pilot Cost Analysis.md',
    content: `# Oxide Garnet (LLZO) Pilot Cost Analysis

High-temperature sintering above 1,050 °C dominates LLZO cell manufacturing cost, whereas low-temperature dry-room sulfide casting reduces kiln energy demand by 62%.`,
  },
  {
    name: 'MIT Battery Symposium — Commercialization Panel.md',
    content: `# MIT Battery Symposium — Commercialization Panel

Panelists agreed that passenger EV enclosures target sub-1 MPa stack pressure, making compliant interlayers critical for sulfide adoption in 2027–2029 vehicles.`,
  },
];

function startDemoLLM(anchor1, anchor2) {
  const answer = [
    '| Electrolyte | Conductivity | Pressure |',
    '| --- | --- | --- |',
    '| Sulfide ($\\mathrm{Li_6PS_5Cl}$) | **12.4 mS/cm** | 2–5 MPa |',
    '| Oxide (LLZO) | 1.1 mS/cm | 0.5 MPa |',
    '',
    `- $\\mathrm{Li_3N}$–Ag interlayers retain **91.4% capacity after 1,200 cycles at 4C** [${anchor1}].`,
    `- Thin Li-metal anodes lift pack density to $E_g \\approx 450\\ \\mathrm{Wh/kg}$ [${anchor2}].`,
  ].join('\n');

  const followUpsText = [
    'How does LLZO sintering cost compare with dry-room sulfide casting?',
    'What stack pressure is realistic for passenger EVs?',
  ].join('\n');

  const subQuestionsText = [
    '1. How do Li3N–Ag nanocomposite interlayers homogenize Li-ion flux under 4C cycling?',
    '2. What minimum stack pressure prevents void formation at sulfide grain boundaries?',
  ].join('\n');

  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
        res.end();
        return;
      }
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-4' }, { id: 'openai/gpt-4.1' }] }));
        return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        const rawText = JSON.stringify(parsed.messages || []);
        const isFollowUp = /follow-?up questions/i.test(rawText);
        const isTopicRewrite = /rewrite a user's research request/i.test(rawText);
        const isSubQuestions = /sub-?question|research angle|break .* down|search queries/i.test(rawText);

        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        let content = answer;
        if (isFollowUp) {
          content = followUpsText;
        } else if (isTopicRewrite) {
          content = 'Sulfide solid-state electrolyte dendrite suppression at 4C fast charging';
        } else if (isSubQuestions) {
          content = subQuestionsText;
        }
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function sendMessage(page, action, data = {}) {
  return page.evaluate(([a, d]) => new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: a, ...d }, (res) => resolve(res));
  }), [action, data]);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: { width: 400, height: 700 },
    deviceScaleFactor: 2,
    args: [
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
      // Keep capture offline/deterministic so offscreen ONNX workers fail fast
      // to local Orama BM25 instead of downloading 500 MB weights into temp profile.
      '--host-resolver-rules=MAP huggingface.co 127.0.0.1,MAP cdn-lfs.hf.co 127.0.0.1,MAP cdn-lfs-us-1.hf.co 127.0.0.1,MAP cas-bridge.xethub.hf.co 127.0.0.1',
    ],
  });

  let mockServer = null;
  try {
    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionId = new URL(sw.url()).host;
    const panelUrl = `chrome-extension://${extensionId}/sidepanel.html`;

    const page = await context.newPage();
    await page.setViewportSize({ width: 400, height: 700 });
    await page.goto(panelUrl);
    await page.waitForSelector('header', { timeout: 10000 });

    // Seed workspace and 4 realistic sources
    const proj = await sendMessage(page, 'CREATE_PROJECT', { title: 'Solid-State Batteries' });
    const projectId = proj?.project?.id || proj?.id;
    await sendMessage(page, 'IMPORT_LOCAL_MD', { projectId, files: DOCS });

    // Harvest real chunk anchors for accurate citation click-through
    const hit1 = await sendMessage(page, 'SEARCH_LIBRARY', { query: '91.4% capacity retention after 1,200 cycles' });
    const hit2 = await sendMessage(page, 'SEARCH_LIBRARY', { query: 'Thin Li-metal anodes lift pack-level energy density' });
    const anchor1 = (hit1?.results || []).find((r) => r.anchorId)?.anchorId;
    const anchor2 = (hit2?.results || []).find((r) => r.anchorId)?.anchorId;
    if (!anchor1 || !anchor2) {
      throw new Error(`Missing anchors: anchor1=${anchor1}, anchor2=${anchor2}`);
    }

    const demo = await startDemoLLM(anchor1, anchor2);
    mockServer = demo.server;

    await page.evaluate(async (baseUrl) => {
      localStorage.setItem('vesper-theme', 'dark');
      localStorage.setItem('vesper-ui-language', 'en');
      await chrome.storage.local.set({
        'vesper-ui-language': 'en',
        activeProvider: 'byok',
        byokUrl: baseUrl,
        byokKey: '',
        byokModels: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1'],
        customUrl: baseUrl,
        customKey: '',
        customModel: 'anthropic/claude-sonnet-4',
        customModels: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1'],
        chatWebFallback: false,
      });
    }, demo.url);

    await page.reload();
    await page.waitForSelector('header', { timeout: 10000 });

    // Select Solid-State Batteries workspace, then blur so hover-only icons rest cleanly
    const wsPicker = page.getByRole('combobox').first();
    await wsPicker.click();
    await page.getByRole('option', { name: 'Solid-State Batteries', exact: true }).click();
    await page.evaluate(() => (document.activeElement)?.blur?.());
    await page.waitForTimeout(300);

    // 1. Light mode starter view screenshot (before sending any messages)
    await page.evaluate(() => {
      localStorage.setItem('vesper-theme', 'light');
      window.dispatchEvent(new Event('vesper-theme-changed'));
    });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, 'light-mode.png') });
    console.log('Captured light-mode.png');

    // Back to Obsidian Dark flagship theme
    await page.evaluate(() => {
      localStorage.setItem('vesper-theme', 'dark');
      window.dispatchEvent(new Event('vesper-theme-changed'));
    });
    await page.waitForTimeout(250);

    // 2. Sources library view screenshot
    await page.locator('header nav').getByRole('button', { name: /sources/i }).click();
    await page.waitForSelector('text=Sulfide Solid Electrolytes', { timeout: 8000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, 'sources-library.png') });
    console.log('Captured sources-library.png');

    // 3. Grounded Chat & Citations view screenshot
    await page.locator('header nav').getByRole('button', { name: /chat/i }).click();
    await page.waitForTimeout(300);
    // Ensure mock provider URL is active
    await page.evaluate(async (baseUrl) => {
      await chrome.storage.local.set({
        activeProvider: 'byok',
        byokUrl: baseUrl,
        byokKey: '',
        customUrl: baseUrl,
        customKey: '',
        customModel: 'anthropic/claude-sonnet-4',
        chatWebFallback: false,
      });
    }, demo.url);
    // Genuine grounded Auto mode — Orama BM25 retrieves our 4 Solid-State Battery docs
    const input = page.locator('#chat-input');
    await input.fill('Compare sulfide and oxide solid electrolytes and summarize 4C cycling results.');
    await input.press('Enter');
    await page.waitForSelector('.katex', { timeout: 25000 });
    await page.waitForSelector('button[aria-label*="Citation 1"]', { timeout: 25000 });
    await page.waitForSelector('text=How does LLZO sintering cost', { timeout: 15000 });
    await page.evaluate(() => (document.activeElement)?.blur?.());
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT_DIR, 'chat-citations.png') });
    console.log('Captured chat-citations.png');

    // 4. Document Reader with [CITED] highlight screenshot
    await page.locator('button[aria-label*="Citation 1"]').first().click();
    await page.waitForSelector('text=[CITED]', { timeout: 10000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT_DIR, 'document-reader.png') });
    console.log('Captured document-reader.png');

    // 5. Research Plan Card screenshot (fresh thread so the plan card shines cleanly)
    await page.getByRole('button', { name: /back/i }).click();
    await page.waitForTimeout(200);
    await input.fill('/clear');
    await input.press('Enter');
    await page.waitForTimeout(300);
    await page.locator('button[aria-label="Dismiss notification"]').click().catch(() => {});
    await input.fill('/academic sulfide electrolyte dendrite suppression at 4C');
    await input.press('Enter');
    await page.getByRole('button', { name: /start academic research/i }).waitFor({ timeout: 20000 });
    await page.locator('button[aria-label="Dismiss notification"]').click().catch(() => {});
    await page.mouse.move(10, 10);
    await page.evaluate(() => (document.activeElement)?.blur?.());
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(OUT_DIR, 'research-plan.png') });
    console.log('Captured research-plan.png');

    // 6. Settings & Appearance view screenshot (taken last so unmount auto-save never races chat)
    await page.locator('header nav').getByRole('button', { name: /settings/i }).click();
    const appearanceRadio = page.getByRole('radio', { name: /Dark/i }).first();
    await appearanceRadio.scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, 'settings-appearance.png') });
    console.log('Captured settings-appearance.png');

    await page.close();
  } finally {
    await context.close();
    if (mockServer) await new Promise((r) => mockServer.close(() => r()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
