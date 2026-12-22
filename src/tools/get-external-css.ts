import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { getSharedStorybookClient } from '../utils/shared-client.js';
import { formatSuccessResponse, handleErrorWithContext } from '../utils/error-handler.js';
import { extractDesignTokens } from '../utils/html-css-parser.js';
import { DesignToken } from '../types/storybook.js';
import {
  createSecurityError,
  createConnectionError,
  createTimeoutError,
} from '../utils/error-formatter.js';
import { OPERATION_TIMEOUTS, getEnvironmentTimeout } from '../utils/timeout-constants.js';

interface GetExternalCSSInput {
  cssUrl: string;
  extractTokens?: boolean;
  includeFullCSS?: boolean;
  maxContentSize?: number;
}

interface OrganizedTokens {
  colors: Record<string, string>;
  spacing: Record<string, string>;
  typography: Record<string, string>;
  breakpoints: Record<string, string>;
  shadows: Record<string, string>;
  radii: Record<string, string>;
  other: Record<string, string>;
}

interface CSSAnalysis {
  totalRules: number;
  customProperties: number;
  mediaQueries: number;
  selectors: number;
  declarations: number;
}

export const getExternalCSSTool: Tool = {
  name: 'get_external_css',
  description:
    'Extract design tokens from CSS files. DEFAULT BEHAVIOR: Returns ONLY tokens and file statistics (small response ~1-3K tokens). Does NOT return CSS content by default to avoid token limits. For full CSS content, explicitly set includeFullCSS=true and maxContentSize. Perfect for analyzing design system tokens without hitting response size limits.',
  inputSchema: {
    type: 'object',
    properties: {
      cssUrl: {
        type: 'string',
        description:
          'URL of CSS file to analyze. IMPORTANT: Tool returns only design tokens by default (not CSS content) to avoid response size limits.',
      },
      extractTokens: {
        type: 'boolean',
        description:
          'Extract design tokens (colors, spacing, typography, etc.). Default: true. This is the main purpose of this tool.',
      },
      includeFullCSS: {
        type: 'boolean',
        description:
          'OPTIONAL: Set to true ONLY if you need the actual CSS content. WARNING: Large CSS files may hit token limits. Default: false (recommended).',
      },
      maxContentSize: {
        type: 'number',
        description:
          'OPTIONAL: Max CSS content characters when includeFullCSS=true. Default: 10000. Larger files will be truncated.',
      },
    },
    required: ['cssUrl'],
  },
};

function validateGetExternalCSSInput(input: any): GetExternalCSSInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Input must be an object');
  }

  if (!input.cssUrl || typeof input.cssUrl !== 'string') {
    throw new Error('cssUrl must be a non-empty string');
  }

  return {
    cssUrl: input.cssUrl,
    extractTokens: input.extractTokens !== false, // Default to true
    includeFullCSS: input.includeFullCSS === true, // Default to false
    maxContentSize: input.maxContentSize || 10000, // Default to 10000 chars
  };
}

function organizeTokens(tokens: DesignToken[]): OrganizedTokens {
  const organized: OrganizedTokens = {
    colors: {},
    spacing: {},
    typography: {},
    breakpoints: {},
    shadows: {},
    radii: {},
    other: {},
  };

  tokens.forEach(token => {
    const category = getTokenCategory(token);
    organized[category][token.name] = token.value;
  });

  return organized;
}

function getTokenCategory(token: DesignToken): keyof OrganizedTokens {
  switch (token.type) {
    case 'color':
      return 'colors';
    case 'spacing':
      return 'spacing';
    case 'typography':
      return 'typography';
    case 'shadow':
      return 'shadows';
    case 'border':
      return 'radii'; // border styles can include radius info
    case 'other':
    default: {
      // Check token name to categorize 'other' types
      const lowerName = token.name.toLowerCase();
      if (lowerName.includes('breakpoint')) {
        return 'breakpoints';
      }
      if (lowerName.includes('radius') || lowerName.includes('border-radius')) {
        return 'radii';
      }
      return 'other';
    }
  }
}

/** Upper bound on a stylesheet this tool will download. */
const MAX_CSS_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/**
 * Whether a URL is on the Storybook's own origin: scheme, host and port.
 *
 * Comparing hostnames alone let `http://localhost:9000/...` through for a
 * Storybook on `http://localhost:6006`, so the tool could be pointed at any
 * other service on the same machine.
 */
function isOriginAllowed(cssUrl: string, storybookUrl: string): boolean {
  try {
    const css = new URL(cssUrl);
    return (
      (css.protocol === 'http:' || css.protocol === 'https:') &&
      css.origin === new URL(storybookUrl).origin
    );
  } catch {
    // If URL parsing fails, it's not allowed
    return false;
  }
}

function securityError(url: string, reason: string): Error {
  return new Error(createSecurityError('fetch external CSS', url, reason).message);
}

/**
 * Fetch a stylesheet, following redirects by hand so each hop is checked.
 * `fetch` on its own follows a redirect to any host without telling anyone.
 */
async function fetchSameOrigin(
  url: string,
  storybookUrl: string,
  signal: AbortSignal
): Promise<Response> {
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(current, {
      signal,
      redirect: 'manual',
      headers: {
        Accept: 'text/css,*/*;q=0.1',
        'User-Agent': 'MCP-Design-System-Extractor/1.0',
      },
    });

    if (response.status < 300 || response.status >= 400) {
      return response;
    }

    const location = response.headers?.get('location');
    if (!location) {
      return response;
    }

    const next = new URL(location, current).toString();
    if (!isOriginAllowed(next, storybookUrl)) {
      throw securityError(
        next,
        'CSS URL redirects to a different origin. Only URLs on the Storybook origin are permitted for security reasons.'
      );
    }
    current = next;
  }

  throw securityError(current, `CSS URL redirects more than ${MAX_REDIRECTS} times.`);
}

/** Read a response body as text, refusing anything over MAX_CSS_BYTES. */
async function readLimitedText(response: Response, url: string): Promise<string> {
  const tooLarge = () =>
    securityError(url, `CSS file is larger than the ${formatBytes(MAX_CSS_BYTES)} limit.`);

  const declared = Number(response.headers?.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_CSS_BYTES) {
    throw tooLarge();
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_CSS_BYTES) {
      throw tooLarge();
    }
    return text;
  }

  // Content-Length can be absent or wrong, so the limit is enforced while
  // reading rather than trusted from the header.
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    if (received > MAX_CSS_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function makeAbsoluteUrl(url: string, baseUrl: string): Promise<string> {
  try {
    // If it's already an absolute URL, return it as is
    new URL(url);
    return url;
  } catch {
    // It's a relative URL, make it absolute
    // Remove trailing slash from base URL
    const cleanBase = baseUrl.replace(/\/$/, '');
    // Remove leading slash from relative URL
    const cleanUrl = url.replace(/^\//, '');
    return `${cleanBase}/${cleanUrl}`;
  }
}

export async function handleGetExternalCSS(input: any) {
  let validatedInput: any;
  try {
    validatedInput = validateGetExternalCSSInput(input);
    const client = getSharedStorybookClient();
    const baseUrl = client.getStorybookUrl();

    // Make URL absolute if it's relative
    const absoluteUrl = await makeAbsoluteUrl(validatedInput.cssUrl, baseUrl);

    // Security check: only the Storybook's own origin, on every hop.
    if (!isOriginAllowed(absoluteUrl, baseUrl)) {
      throw securityError(
        absoluteUrl,
        'CSS URL origin is not allowed. Only URLs on the Storybook origin (same scheme, host and port) are permitted for security reasons.'
      );
    }

    // Fetch CSS content with timeout
    const timeout = getEnvironmentTimeout(OPERATION_TIMEOUTS.fetchExternalCSS);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    let cssContent: string;
    try {
      const response = await fetchSameOrigin(absoluteUrl, baseUrl, controller.signal);

      if (!response.ok) {
        const connectionError = createConnectionError(
          'fetch external CSS',
          absoluteUrl,
          `HTTP ${response.status}: ${response.statusText}`,
          response.status
        );
        throw new Error(connectionError.message);
      }

      // Anything that is not a stylesheet is refused before it is read, so
      // the tool cannot be used to read other resources of the origin.
      const contentType = response.headers?.get('content-type') ?? '';
      if (!/^text\/css\b/i.test(contentType.trim())) {
        throw securityError(
          absoluteUrl,
          `Response is not a stylesheet (content-type: ${contentType || 'none'}).`
        );
      }

      cssContent = await readLimitedText(response, absoluteUrl);
    } catch (error: any) {
      if (error.name === 'AbortError') {
        const timeoutError = createTimeoutError(
          'fetch external CSS',
          timeout,
          absoluteUrl,
          'CSS file'
        );
        throw new Error(timeoutError.message, { cause: error });
      }
      if (/^\[[A-Z_]+\]/.test(error.message ?? '')) {
        throw error;
      }
      const connectionError = createConnectionError('fetch external CSS', absoluteUrl, error);
      throw new Error(connectionError.message, { cause: error });
    } finally {
      clearTimeout(timeoutId);
    }

    const contentLength = cssContent.length;

    // Always perform CSS analysis
    const analysis = analyzeCSSContent(cssContent);

    // Extract design tokens if requested
    let tokens: DesignToken[] = [];
    let organizedTokens: OrganizedTokens | null = null;

    if (validatedInput.extractTokens) {
      tokens = extractDesignTokens(cssContent);
      organizedTokens = organizeTokens(tokens);
    }

    // Build optimized response (tokens-first approach)
    const result: any = {
      url: absoluteUrl,
      originalUrl: validatedInput.cssUrl,
      fileSize: contentLength,
      fileSizeFormatted: formatBytes(contentLength),
      analysis,
      tokensExtracted: validatedInput.extractTokens,
      tokenCount: tokens.length,
      tokens: organizedTokens,
    };

    // Only include CSS content if explicitly requested
    if (validatedInput.includeFullCSS) {
      const maxSize = validatedInput.maxContentSize || 10000;

      if (contentLength <= maxSize) {
        result.content = cssContent;
        result.truncated = false;
        result.displayedSize = contentLength;
      } else {
        result.content =
          cssContent.substring(0, maxSize) +
          '\n\n/* ... Content truncated due to size limit ... */';
        result.truncated = true;
        result.displayedSize = maxSize;
        result.truncationWarning = `Content truncated from ${formatBytes(contentLength)} to ${formatBytes(maxSize)}. Use maxContentSize parameter to adjust limit.`;
      }
    }

    const message = validatedInput.includeFullCSS
      ? `CSS content included from ${validatedInput.cssUrl} (${formatBytes(contentLength)})${
          result.truncated ? ' - TRUNCATED due to size' : ''
        }${validatedInput.extractTokens ? `, ${tokens.length} design tokens extracted` : ''}`
      : `SUCCESS: Extracted ${tokens.length} design tokens from ${validatedInput.cssUrl} (${formatBytes(contentLength)} file). CSS content NOT included (use includeFullCSS=true if needed).`;

    return formatSuccessResponse(result, message);
  } catch (error) {
    return handleErrorWithContext(error, 'get external CSS', {
      url: validatedInput?.cssUrl || 'unknown',
      resource: 'external CSS file',
    });
  }
}

function analyzeCSSContent(cssContent: string): CSSAnalysis {
  // Count CSS rules (approximate)
  const ruleMatches = cssContent.match(/\{[^}]*\}/g) || [];
  const totalRules = ruleMatches.length;

  // Count custom properties (CSS variables)
  const customPropertyMatches = cssContent.match(/--[\w-]+\s*:/g) || [];
  const customProperties = customPropertyMatches.length;

  // Count media queries
  const mediaQueryMatches = cssContent.match(/@media[^{]*\{/g) || [];
  const mediaQueries = mediaQueryMatches.length;

  // Count selectors (approximate)
  const selectorMatches = cssContent.match(/[^{}]+\{/g) || [];
  const selectors = selectorMatches.length;

  // Count declarations (approximate)
  const declarationMatches = cssContent.match(/[\w-]+\s*:[^;]+;/g) || [];
  const declarations = declarationMatches.length;

  return {
    totalRules,
    customProperties,
    mediaQueries,
    selectors,
    declarations,
  };
}

function formatBytes(bytes: number): string {
  if (bytes === 0) {
    return '0 Bytes';
  }
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
