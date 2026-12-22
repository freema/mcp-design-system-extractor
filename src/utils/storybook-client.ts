import { parse } from 'node-html-parser';
import { StorybookIndex, ComponentHTML } from '../types/storybook.js';
import { Cache } from './cache.js';
import { PuppeteerClient } from './puppeteer-client.js';
import { extractStyles, extractClasses } from './html-css-parser.js';
import {
  createConnectionError,
  createNotFoundError,
  createTimeoutError,
} from './error-formatter.js';
import { OPERATION_TIMEOUTS, getEnvironmentTimeout } from './timeout-constants.js';
import { isDocsEntry } from './story-mapper.js';

export interface FetchComponentHTMLOptions {
  /** Time allowed for the whole fetch, rendering included. */
  timeoutMs?: number;
}

/** Kept back from the caller's timeout so the render error is reported first. */
const RENDER_MARGIN_MS = 1000;

export class StorybookClient {
  private baseUrl: string;
  private cache: Cache;
  private puppeteerClientPromise: Promise<PuppeteerClient> | null = null;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl || process.env.STORYBOOK_URL || 'http://localhost:6006';

    // Validate URL
    try {
      new URL(this.baseUrl);
    } catch (error) {
      throw new Error('STORYBOOK_URL must be a valid URL starting with http:// or https://', {
        cause: error,
      });
    }

    if (!this.baseUrl.startsWith('http')) {
      throw new Error('STORYBOOK_URL must start with http:// or https://');
    }

    // Remove trailing slash
    this.baseUrl = this.baseUrl.replace(/\/$/, '');

    // Initialize cache
    this.cache = new Cache(300000); // 5 minutes
  }

  getStorybookUrl(): string {
    return this.baseUrl;
  }

  /**
   * Lazily start the browser, at most once.
   *
   * Caches the in-flight promise rather than the resolved client. Two
   * concurrent callers used to both see a null field, both construct a
   * PuppeteerClient and both launch a browser; the second assignment won the
   * field and the first browser was orphaned mid-request, which surfaced as a
   * spurious connection error on one of any two parallel jobs.
   */
  private getPuppeteerClient(): Promise<PuppeteerClient> {
    if (!this.puppeteerClientPromise) {
      // If the browser dies, forget it so the next call launches a new one.
      const client = new PuppeteerClient(() => {
        if (this.puppeteerClientPromise === promise) {
          this.puppeteerClientPromise = null;
        }
      });
      const promise: Promise<PuppeteerClient> = client
        .launch()
        .then(() => client)
        .catch((error: unknown) => {
          // Don't cache a failed launch — the next call should retry.
          this.puppeteerClientPromise = null;
          throw error;
        });
      this.puppeteerClientPromise = promise;
    }
    return this.puppeteerClientPromise;
  }

  async close(): Promise<void> {
    const pending = this.puppeteerClientPromise;
    this.puppeteerClientPromise = null;
    if (pending) {
      const client = await pending.catch(() => null);
      await client?.close();
    }
  }

  async fetchStoriesIndex(): Promise<StorybookIndex> {
    const cacheKey = 'stories-index';
    const cached = this.cache.get<StorybookIndex>(cacheKey);
    if (cached) {
      return cached;
    }

    const urls = [`${this.baseUrl}/index.json`, `${this.baseUrl}/stories.json`];
    let lastError: Error | null = null;

    for (const url of urls) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);

        const response = await fetch(url, {
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const data = (await response.json()) as StorybookIndex;
          this.cache.set(cacheKey, data);
          return data;
        }

        lastError = new Error(`HTTP ${response.status}: ${response.statusText}`);
      } catch (error: any) {
        if (error.name === 'AbortError') {
          lastError = new Error(`Request timeout while fetching ${url}`);
        } else {
          lastError = error;
        }
      }
    }

    throw new Error(
      `Failed to fetch Storybook index from ${this.baseUrl}. ${lastError?.message || 'Unknown error'}\n` +
        `Troubleshooting:\n` +
        `1. Make sure Storybook is running\n` +
        `2. Verify the URL is correct: ${this.baseUrl}\n` +
        `3. Check if CORS is properly configured\n` +
        `4. Try accessing ${this.baseUrl}/index.json directly in your browser`
    );
  }

  async fetchComponentHTML(
    storyId: string,
    options: FetchComponentHTMLOptions = {}
  ): Promise<ComponentHTML> {
    const cacheKey = `component-html-${storyId}`;
    const cached = this.cache.get<ComponentHTML>(cacheKey);
    if (cached) {
      return cached;
    }

    const timeoutMs =
      options.timeoutMs ?? getEnvironmentTimeout(OPERATION_TIMEOUTS.fetchComponentHTML);
    const startedAt = Date.now();

    try {
      // First, validate that the story ID exists in the stories index
      const storiesIndex = await this.fetchStoriesIndex();
      const stories = storiesIndex.stories || storiesIndex.entries || {};

      if (!stories[storyId]) {
        const notFoundError = createNotFoundError(
          'fetch component HTML',
          'story',
          'Use list_components or get_component_html with variantsOnly=true to find available stories',
          storyId
        );
        throw new Error(notFoundError.message);
      }

      if (isDocsEntry(stories[storyId])) {
        const docsError = createNotFoundError(
          'fetch component HTML',
          'story',
          `"${storyId}" is a documentation page, not a story, so it has no component HTML. Use get_component_html with variantsOnly=true to list the stories of this component`,
          storyId
        );
        throw new Error(docsError.message);
      }

      const url = `${this.baseUrl}/iframe.html?id=${encodeURIComponent(storyId)}`;

      // Try static HTML parsing first (faster)
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      const response = await fetch(url, {
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const connectionError = createConnectionError(
          'fetch component HTML',
          url,
          `HTTP ${response.status}: ${response.statusText}`,
          response.status
        );
        throw new Error(connectionError.message);
      }

      const html = await response.text();

      // Parse with node-html-parser first to check for static content
      const root = parse(html);
      const storyRoot = root.querySelector('#storybook-root');

      if (
        storyRoot?.innerHTML.trim() &&
        !storyRoot.innerHTML.includes('sb-nopreview') &&
        !storyRoot.innerHTML.includes('No Preview')
      ) {
        // Static content found, use it
        const componentHTML = storyRoot.innerHTML;
        const styles = extractStyles(root);
        const classes = extractClasses(componentHTML);

        const result = {
          storyId,
          html: componentHTML,
          styles,
          classes,
        };
        this.cache.set(cacheKey, result);
        return result;
      }

      // Static content not available, use a browser for dynamic rendering.
      // It gets what is left of the caller's timeout, minus a margin so its
      // own error ("could not load story content") arrives before the caller
      // gives up with a bare timeout. This used to be a fixed 8s whatever
      // timeout the caller asked for.
      const puppeteerClient = await this.getPuppeteerClient();
      const budgetMs = Math.max(1000, timeoutMs - (Date.now() - startedAt) - RENDER_MARGIN_MS);
      const result = await puppeteerClient.fetchComponentHTML(url, storyId, budgetMs);

      this.cache.set(cacheKey, result);
      return result;
    } catch (error: any) {
      if (error.name === 'AbortError') {
        const timeoutError = createTimeoutError(
          'fetch component HTML',
          timeoutMs,
          `${this.baseUrl}/iframe.html?id=${encodeURIComponent(storyId)}`,
          `story ${storyId}`
        );
        throw new Error(timeoutError.message, { cause: error });
      }
      // Re-throw formatted errors, wrap others
      if (
        error.message.includes('[CONNECTION_ERROR]') ||
        error.message.includes('[NOT_FOUND_ERROR]') ||
        error.message.includes('[TIMEOUT_ERROR]')
      ) {
        throw error;
      }
      const connectionError = createConnectionError(
        'fetch component HTML',
        `${this.baseUrl}/iframe.html?id=${encodeURIComponent(storyId)}`,
        error
      );
      throw new Error(connectionError.message, { cause: error });
    }
  }
}
