import { EventEmitter } from 'node:events';

import { describe, it, expect, vi, beforeEach } from 'vitest';

class FakeBrowser extends EventEmitter {
  close = vi.fn(async () => {
    // A real browser reports its own shutdown the same way as a crash.
    this.emit('disconnected');
  });
  newPage = vi.fn();
}

const browsers: FakeBrowser[] = [];

vi.mock('puppeteer', () => ({
  default: {
    launch: vi.fn(async () => {
      const browser = new FakeBrowser();
      browsers.push(browser);
      return browser;
    }),
  },
}));

const { PuppeteerClient } = await import('../../../src/utils/puppeteer-client.js');

beforeEach(() => {
  browsers.length = 0;
});

describe('PuppeteerClient lifecycle', () => {
  it('tells its owner when the browser dies and stops using it', async () => {
    const onDisconnected = vi.fn();
    const client = new PuppeteerClient(onDisconnected);
    await client.launch();

    browsers[0]!.emit('disconnected');

    expect(onDisconnected).toHaveBeenCalledTimes(1);
    await expect(client.fetchComponentHTML('http://x/iframe.html', 'a--b')).rejects.toThrow(
      'PuppeteerClient not launched'
    );
  });

  it('can be launched again after a crash', async () => {
    const client = new PuppeteerClient();
    await client.launch();
    browsers[0]!.emit('disconnected');

    await client.launch();

    expect(browsers).toHaveLength(2);
  });

  it('does not report its own close() as a crash', async () => {
    const onDisconnected = vi.fn();
    const client = new PuppeteerClient(onDisconnected);
    await client.launch();

    await client.close();

    expect(browsers[0]!.close).toHaveBeenCalledTimes(1);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('ignores a late disconnect from a browser it already replaced', async () => {
    const onDisconnected = vi.fn();
    const client = new PuppeteerClient(onDisconnected);
    await client.launch();
    const old = browsers[0]!;
    old.emit('disconnected');
    await client.launch();
    onDisconnected.mockClear();

    old.emit('disconnected');

    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('spends one budget on navigation and rendering together', async () => {
    const client = new PuppeteerClient();
    await client.launch();
    const page = {
      setDefaultTimeout: vi.fn(),
      goto: vi.fn().mockResolvedValue(undefined),
      $eval: vi.fn().mockResolvedValue('<button>ok</button>'),
      $$eval: vi.fn().mockResolvedValue([]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    browsers[0]!.newPage.mockResolvedValue(page);

    await client.fetchComponentHTML('http://x/iframe.html?id=a--b', 'a--b', 42000);

    expect(page.goto.mock.calls[0]![1].timeout).toBe(42000);
    expect(page.close).toHaveBeenCalled();
  });

  it('still returns a story that rendered although the network never went idle', async () => {
    const client = new PuppeteerClient();
    await client.launch();
    const page = {
      setDefaultTimeout: vi.fn(),
      goto: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Navigation timeout of 50 ms exceeded'), { name: 'TimeoutError' })
        ),
      $eval: vi.fn().mockResolvedValue('<button>ok</button>'),
      $$eval: vi.fn().mockResolvedValue([]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    browsers[0]!.newPage.mockResolvedValue(page);

    const result = await client.fetchComponentHTML('http://x/iframe.html?id=a--b', 'a--b', 50);

    expect(result.html).toBe('<button>ok</button>');
  });

  it('fails on a navigation error that is not a timeout', async () => {
    const client = new PuppeteerClient();
    await client.launch();
    const page = {
      setDefaultTimeout: vi.fn(),
      goto: vi.fn().mockRejectedValue(new Error('net::ERR_CONNECTION_REFUSED')),
      $eval: vi.fn(),
      $$eval: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    browsers[0]!.newPage.mockResolvedValue(page);

    await expect(
      client.fetchComponentHTML('http://x/iframe.html?id=a--b', 'a--b', 50)
    ).rejects.toThrow('net::ERR_CONNECTION_REFUSED');
    expect(page.close).toHaveBeenCalled();
  });

  it('names the budget when the story never renders', async () => {
    const client = new PuppeteerClient();
    await client.launch();
    const page = {
      setDefaultTimeout: vi.fn(),
      goto: vi.fn().mockResolvedValue(undefined),
      $eval: vi.fn().mockResolvedValue(''),
      $$eval: vi.fn().mockResolvedValue([]),
      close: vi.fn().mockResolvedValue(undefined),
    };
    browsers[0]!.newPage.mockResolvedValue(page);

    await expect(
      client.fetchComponentHTML('http://x/iframe.html?id=a--b', 'a--b', 250)
    ).rejects.toThrow(/Could not load story content for a--b .* within 250ms/);
    expect(page.close).toHaveBeenCalled();
  });
});
