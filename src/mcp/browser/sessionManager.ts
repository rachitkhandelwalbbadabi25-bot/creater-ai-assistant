// BrowserSessionManager – authoritative browser tab and session lifecycle manager
import { newContext, newPage, closeBrowser, isCDPConnected } from './browserClient.js';
import { Page, BrowserContext } from 'playwright';
import { v4 as uuidv4 } from 'uuid';
import { resourceLanes } from '../../runtime/resourceLanes.js';

export interface MultiTabExtractItem {
  tabId: string;
  requestedUrl: string;
  finalUrl: string;
  title: string;
  textSnippet: string;
  headings: string[];
  ok: boolean;
  error?: string;
}

export interface MultiTabExtractResult {
  tabsOpened: number;
  results: MultiTabExtractItem[];
}

class BrowserSessionManager {
  private tabs: Map<string, { context: BrowserContext; page: Page; isCDP?: boolean; keepOpen?: boolean }> = new Map();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly IDLE_TIMEOUT_MS = Number(process.env.PLAYWRIGHT_IDLE_TIMEOUT_MS) || 5 * 60 * 1000;

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      console.log('[BROWSER_SESSION_IDLE_AUTO_CLEANUP]');
      this.cleanupAll().catch(() => {});
    }, this.IDLE_TIMEOUT_MS);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  async openTab(options?: { preferCDP?: boolean; keepOpen?: boolean }): Promise<string> {
    console.log('[OPEN_TAB_START]');
    this.resetIdleTimer();
    const context = await newContext(options);
    const page = await newPage(context);
    const isCDP = isCDPConnected();
    const keepOpen = options?.keepOpen ?? isCDP;
    if (isCDP) {
      await page.bringToFront().catch(() => {});
    }
    const tabId = uuidv4();
    this.tabs.set(tabId, { context, page, isCDP, keepOpen });
    console.log('[OPEN_TAB_RETURN]', { tabId, isCDP, keepOpen });
    return tabId;
  }

  async openPage(): Promise<string> {
    return this.openTab();
  }

  async navigate(tabId: string, url: string, timeoutMs: number = 8000): Promise<void> {
    this.resetIdleTimer();
    await resourceLanes.browser.run(tabId, async () => {
      const page = this.getPage(tabId);
      if (!page) throw new Error(`No active browser page for tab: ${tabId}`);
      console.log(`[PAGE_GOTO] ${url}`);
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`[PAGE_GOTO_WARNING] domcontentloaded timed out or redirected: ${msg}. Proceeding to DOM evaluation.`);
      }
    });
  }

  async search(tabId: string, query: string): Promise<void> {
    this.resetIdleTimer();
    await resourceLanes.browser.run(tabId, async () => {
      const page = this.getPage(tabId);
      if (!page) throw new Error(`No active browser page for tab: ${tabId}`);
      const inputSelector = 'textarea[name="q"], input[name="q"]';
      await page.waitForSelector(inputSelector, { timeout: 10000 });
      await page.fill(inputSelector, query);
      await page.keyboard.press('Enter');
      console.log(`[SEARCH_EXECUTED] ${query}`);
      await page.waitForTimeout(3000);
    });
  }

  async extractText(tabId: string): Promise<string> {
    this.resetIdleTimer();
    const res = await resourceLanes.browser.run(tabId, async () => {
      const page = this.getPage(tabId);
      if (!page) throw new Error(`No active browser page for tab: ${tabId}`);
      const text = await page.evaluate(() => document.body.innerText);
      console.log('[SUMMARY_EXTRACTED]');
      return text;
    });
    return res ?? '';
  }

  async takeScreenshot(tabId: string, savePath: string, fullPage: boolean = false): Promise<string> {
    this.resetIdleTimer();
    const res = await resourceLanes.browser.run(tabId, async () => {
      const page = this.getPage(tabId);
      if (!page) throw new Error(`No active browser page for tab: ${tabId}`);
      await page.screenshot({ path: savePath, fullPage });
      console.log(`[SCREENSHOT_SAVED] ${savePath}`);
      return savePath;
    });
    return res ?? savePath;
  }

  async executeOnPage<T>(fn: (page: Page) => Promise<T>, tabId?: string): Promise<T> {
    let activeTabId = tabId;
    let autoClose = false;

    if (!activeTabId || !this.tabs.has(activeTabId)) {
      activeTabId = await this.openTab();
      autoClose = true;
    }

    try {
      const result = await resourceLanes.browser.run(activeTabId, async () => {
        const page = this.getPage(activeTabId!)!;
        return await fn(page);
      });
      return result as T;
    } finally {
      if (autoClose && activeTabId) {
        await this.closeTab(activeTabId).catch(() => {});
      }
    }
  }

  /**
   * Opens N isolated Playwright tabs (preferCDP: false, keepOpen: false), navigates and extracts
   * title, headings, and clean text concurrently via per-tab BrowserLanes, and closes temporary tabs cleanly.
   */
  async openAndExtractTabs(
    urls: string[],
    options?: { concurrency?: number; timeoutMs?: number }
  ): Promise<MultiTabExtractResult> {
    const cleanedUrls: string[] = [];
    const seen = new Set<string>();
    for (const raw of urls || []) {
      const trimmed = String(raw || '').trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleanedUrls.push(trimmed);
    }

    if (cleanedUrls.length === 0) {
      return { tabsOpened: 0, results: [] };
    }

    const concurrency = Math.max(1, Math.min(6, options?.concurrency ?? 3));
    const timeoutMs = Math.max(3000, options?.timeoutMs ?? 15000);
    const results: MultiTabExtractItem[] = new Array(cleanedUrls.length);
    let tabsOpened = 0;
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= cleanedUrls.length) break;
        const requestedUrl = cleanedUrls[idx]!;
        let tabId = '';

        try {
          tabId = await this.openTab({ preferCDP: false, keepOpen: false });
          tabsOpened++;

          const extracted = await resourceLanes.browser.run(tabId, async () => {
            const page = this.getPage(tabId);
            if (!page) {
              throw new Error(`No active browser page for tab: ${tabId}`);
            }

            await page.goto(requestedUrl, {
              waitUntil: 'domcontentloaded',
              timeout: timeoutMs,
            });

            const domData = await page.evaluate(() => {
              const title = (document.title || '').trim();
              const headingNodes = Array.from(document.querySelectorAll('h1, h2, h3'));
              const headingSet = new Set<string>();
              const headings: string[] = [];
              for (const node of headingNodes) {
                const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
                if (!text || text.length > 140) continue;
                const key = text.toLowerCase();
                if (headingSet.has(key)) continue;
                headingSet.add(key);
                headings.push(text);
                if (headings.length >= 12) break;
              }

              const mainEl =
                document.querySelector('main') ||
                document.querySelector('article') ||
                document.querySelector('[role="main"]') ||
                document.body;
              const rawText = (mainEl as HTMLElement | null)?.innerText || document.body?.innerText || '';
              const textSnippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 3500);

              return { title, headings, textSnippet };
            });

            const finalUrl = page.url() || requestedUrl;
            return {
              tabId,
              requestedUrl,
              finalUrl,
              title: domData.title,
              textSnippet: domData.textSnippet,
              headings: domData.headings,
              ok: true,
            } satisfies MultiTabExtractItem;
          });

          results[idx] = extracted ?? {
            tabId,
            requestedUrl,
            finalUrl: requestedUrl,
            title: '',
            textSnippet: '',
            headings: [],
            ok: false,
            error: 'Tab lane execution returned null',
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          results[idx] = {
            tabId,
            requestedUrl,
            finalUrl: requestedUrl,
            title: '',
            textSnippet: '',
            headings: [],
            ok: false,
            error: msg,
          };
        } finally {
          if (tabId) {
            await this.closeTab(tabId, true).catch(() => {});
          }
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, cleanedUrls.length) }, () => worker());
    await Promise.all(workers);

    return { tabsOpened, results };
  }

  getPage(tabId: string): Page | undefined {
    const entry = this.tabs.get(tabId);
    return entry?.page;
  }

  async closeTab(tabId: string, force = false): Promise<void> {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    if (entry.keepOpen && !force) {
      this.tabs.delete(tabId);
      return;
    }
    try {
      await entry.page.close();
      if (!entry.isCDP) {
        await entry.context.close();
      }
    } catch {
      // ignore cleanup errors
    }
    this.tabs.delete(tabId);

    if (this.tabs.size === 0 && this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  async cleanupAll(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    for (const tabId of Array.from(this.tabs.keys())) {
      await this.closeTab(tabId);
    }
    await closeBrowser();
  }
}

export const browserSessionManager = new BrowserSessionManager();


