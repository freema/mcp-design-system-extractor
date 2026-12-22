import { StorybookClient } from './storybook-client.js';

let sharedClient: StorybookClient | null = null;

/**
 * The one StorybookClient of this process.
 *
 * Every tool used to construct its own client per call. Each client owns a
 * lazily started browser and a five-minute cache, so a per-call client threw
 * the cache away every time and, for the tools that render a story, left one
 * Chrome process behind per call with nothing holding a reference to close it.
 */
export function getSharedStorybookClient(): StorybookClient {
  if (!sharedClient) {
    sharedClient = new StorybookClient();
  }
  return sharedClient;
}

/** Close the shared client's browser, if one was started. Safe to call twice. */
export async function closeSharedStorybookClient(): Promise<void> {
  const client = sharedClient;
  sharedClient = null;
  await client?.close();
}
