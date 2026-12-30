import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_PATH = path.resolve(__dirname, '../dist');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

function startMockLLM(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' });
      const content = '## Sulfide Key Finding\n\nArgyrodite electrolytes reach **12.4 mS/cm** at room temperature.';
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function sendMessage(
  page: Page,
  action: string,
  data: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return page.evaluate(([a, d]) => new Promise<Record<string, unknown>>((resolve) => {
    const rt = (globalThis as unknown as {
      chrome: { runtime: { sendMessage: (msg: unknown, cb: (res: Record<string, unknown>) => void) => void } };
    }).chrome.runtime;
    rt.sendMessage({ action: a, ...(d as object) }, (res) => resolve(res || {}));
  }), [action, data] as const);
}

let context: BrowserContext;
let extensionId: string;
let mock: { server: Server; url: string };

test.beforeAll(async () => {
  mock = await startMockLLM();
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${EXT_PATH}`,
      `--load-extension=${EXT_PATH}`,
      '--host-resolver-rules=MAP huggingface.co 127.0.0.1,MAP cdn-lfs.hf.co 127.0.0.1,MAP cdn-lfs-us-1.hf.co 127.0.0.1,MAP cas-bridge.xethub.hf.co 127.0.0.1',
    ],
  });
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  extensionId = new URL(sw.url()).host;
});

test.afterAll(async () => {
  await context?.close();
  await new Promise<void>((r) => mock.server.close(() => r()));
});

test('keyboard shortcuts, bulk source toggle, in-doc find, ask-about-source, and save-note workflow', async () => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 400, height: 720 });
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await expect(page.getByText('Default Session').first()).toBeVisible({ timeout: 10000 });

  // Seed a fresh workspace with 2 docs + mock LLM provider
  const wsTitle = `Power ${Date.now()}`;
  const proj = await sendMessage(page, 'CREATE_PROJECT', { title: wsTitle });
  const projectId = String((proj.project as { id?: string } | undefined)?.id || proj.id || '');
  await sendMessage(page, 'IMPORT_LOCAL_MD', {
    projectId,
    files: [
      {
        name: 'electrolytes.md',
        content: '# Solid Electrolytes\n\n> Sulfide argyrodite hits 12.4 mS/cm.\n\nSecond sulfide paragraph for find.',
      },
      {
        name: 'anodes.md',
        content: '# Li-Metal Anodes\n\nThin lithium foil improves pack energy density.',
      },
    ],
  });
  await page.evaluate(async (baseUrl) => {
    const st = (globalThis as unknown as {
      chrome: { storage: { local: { set: (items: Record<string, unknown>) => Promise<void> } } };
    }).chrome.storage.local;
    await st.set({
      customUrl: baseUrl,
      customModel: 'mock-model',
      customKey: '',
      chatWebFallback: false,
    });
  }, mock.url);

  await page.reload();
  const wsPicker = page.getByRole('combobox').first();
  await wsPicker.click();
  await page.getByRole('option', { name: wsTitle, exact: true }).click();

  // 1. Keyboard-first navigation: Mod+2 -> Sources, Mod+3 -> Settings, Mod+1 -> Chat, Mod+K -> focus input
  await page.keyboard.press(`${MOD}+2`);
  await expect(page.getByPlaceholder(/Search sources/i)).toBeVisible({ timeout: 8000 });

  // 2. Bulk source toggle: 2/2 -> Mute all -> 0/2 -> Enable all -> 2/2, plus partial 1/2 offers both buttons
  await expect(page.getByText('2/2 active in chat')).toBeVisible({ timeout: 8000 });
  await page.getByRole('button', { name: 'Mute all' }).click();
  await expect(page.getByText('0/2 active in chat')).toBeVisible({ timeout: 5000 });
  await page.getByRole('button', { name: 'Enable all' }).click();
  await expect(page.getByText('2/2 active in chat')).toBeVisible({ timeout: 5000 });
  await page.getByRole('switch').first().click();
  await expect(page.getByText('1/2 active in chat')).toBeVisible({ timeout: 5000 });
  await expect(page.getByRole('button', { name: 'Enable all' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mute all' })).toBeVisible();
  await page.getByRole('button', { name: 'Enable all' }).click();
  await expect(page.getByText('2/2 active in chat')).toBeVisible({ timeout: 5000 });

  // 3. Document Reader: In-document Find (Mod+F) deduplicates blockquote>p (1/2, not 1/3),
  //    Escape closes Find even when focus is on Next button without leaving DocumentView
  await page.getByText(/electrolytes/i).first().click();
  await expect(page.getByRole('button', { name: 'Find in document' })).toBeVisible({ timeout: 8000 });

  await page.keyboard.press(`${MOD}+f`);
  const findInput = page.getByRole('textbox', { name: 'Find in document' });
  await expect(findInput).toBeVisible();
  await findInput.fill('sulfide');
  await expect(page.locator('.vesper-find-match')).toHaveCount(2);
  await expect(page.locator('.vesper-find-active')).toHaveCount(1);
  await expect(page.getByText('1/2', { exact: true })).toBeVisible();

  // Click Next match button (moves focus out of input), then press Escape -> closes Find bar, stays in doc!
  await page.getByRole('button', { name: 'Next match' }).click();
  await expect(page.getByText('2/2', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(findInput).toBeHidden();
  await expect(page.getByRole('button', { name: 'Ask Vesper about this source' })).toBeVisible();

  // Click Ask Vesper about this source -> jumps to Chat with pre-filled prompt, focus, and caret at end
  await page.getByRole('button', { name: 'Ask Vesper about this source' }).click();
  const chatInput = page.locator('#chat-input');
  await expect(chatInput).toBeVisible({ timeout: 8000 });
  await expect(chatInput).toHaveValue(/Regarding "electrolytes"/);
  await expect(chatInput).toBeFocused();
  const docCaret = await chatInput.evaluate((el: HTMLTextAreaElement) => ({
    start: el.selectionStart,
    end: el.selectionEnd,
    len: el.value.length,
  }));
  expect(docCaret.start).toBe(docCaret.len);
  expect(docCaret.end).toBe(docCaret.len);

  // 4. Send question, verify Export button + Save Note saves answer straight into workspace sources!
  await chatInput.fill('Summarize sulfide conductivity');
  await chatInput.press('Enter');
  await expect(page.getByText(/Sulfide Key Finding/i)).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole('button', { name: 'Export conversation as Markdown' })).toBeVisible();
  // Verify zero horizontal overflow at 400px sidepanel width
  const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflowPx).toBeLessThanOrEqual(0);

  const saveNoteBtn = page.getByRole('button', { name: 'Save answer as workspace note' }).last();
  await expect(saveNoteBtn).toBeVisible();
  await saveNoteBtn.click();
  await expect(saveNoteBtn).toContainText('Saved', { timeout: 10000 });

  // Verify the saved note appears in Sources library (now 3/3 active in chat!)
  await page.keyboard.press(`${MOD}+2`);
  await expect(page.getByText('Sulfide Key Finding').first()).toBeVisible({ timeout: 10000 });
  await expect(page.getByText('3/3 active in chat')).toBeVisible({ timeout: 8000 });

  // Verify Mod+3 -> Settings shows the new Inside Vesper shortcuts
  await page.keyboard.press(`${MOD}+3`);
  await expect(page.getByText(/Keyboard Shortcuts/i).first()).toBeVisible({ timeout: 8000 });

  await page.close();
});

test('cold-open pending ask-selection prefill focuses #chat-input with caret at end', async () => {
  const prompt = '> Argyrodite solid electrolytes reach 12.4 mS/cm.\n\nExplain and analyze this excerpt: ';
  const sw = context.serviceWorkers()[0];
  await sw.evaluate(async (text) => {
    const g = globalThis as unknown as {
      chrome: { storage: { session?: { set: (items: Record<string, unknown>) => Promise<void> }; local: { set: (items: Record<string, unknown>) => Promise<void> } } };
    };
    const store = g.chrome.storage.session ?? g.chrome.storage.local;
    await store.set({ 'vesper-pending-ask-prompt': { text, createdAt: Date.now() } });
  }, prompt);

  const coldPage = await context.newPage();
  await coldPage.setViewportSize({ width: 400, height: 720 });
  await coldPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);

  const chatInput = coldPage.locator('#chat-input');
  await expect(chatInput).toHaveValue(prompt, { timeout: 10000 });
  await expect(chatInput).toBeFocused();
  const caret = await chatInput.evaluate((el: HTMLTextAreaElement) => ({
    start: el.selectionStart,
    end: el.selectionEnd,
    len: el.value.length,
  }));
  expect(caret.start).toBe(prompt.length);
  expect(caret.end).toBe(prompt.length);

  await coldPage.close();
});
