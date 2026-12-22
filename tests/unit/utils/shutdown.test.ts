import { EventEmitter } from 'node:events';

import { describe, it, expect, vi, afterEach } from 'vitest';

import { installShutdownHandlers } from '../../../src/utils/shutdown.js';

const setup = (cleanup: () => Promise<void> = async () => {}) => {
  const stdin = new EventEmitter();
  const signals = new EventEmitter();
  const exit = vi.fn();
  const cleanupSpy = vi.fn(cleanup);
  const shutdown = installShutdownHandlers({
    stdin,
    signals,
    cleanup: cleanupSpy,
    exit,
    timeoutMs: 1000,
  });
  return { stdin, signals, exit, cleanup: cleanupSpy, shutdown };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('installShutdownHandlers', () => {
  it('cleans up and exits when the client closes stdin', async () => {
    // Nothing used to listen for this: the server outlived its client, and
    // so did the browser it had started.
    const { stdin, exit, cleanup, shutdown } = setup();

    stdin.emit('end');
    await shutdown();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'])('cleans up and exits on %s', async signal => {
    const { signals, exit, cleanup, shutdown } = setup();

    signals.emit(signal);
    await shutdown();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('runs cleanup once however many events arrive', async () => {
    const { stdin, signals, exit, cleanup, shutdown } = setup();

    stdin.emit('end');
    stdin.emit('close');
    signals.emit('SIGTERM');
    await shutdown();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits before cleanup has finished, not earlier', async () => {
    let finish!: () => void;
    const { stdin, exit, shutdown } = setup(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );

    stdin.emit('end');
    await Promise.resolve();
    expect(exit).not.toHaveBeenCalled();

    finish();
    await shutdown();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('still exits when cleanup fails', async () => {
    const { stdin, exit, shutdown } = setup(async () => {
      throw new Error('browser already gone');
    });

    stdin.emit('end');
    await shutdown();

    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits after the timeout when cleanup hangs', async () => {
    vi.useFakeTimers();
    const { stdin, exit, shutdown } = setup(() => new Promise<void>(() => {}));

    stdin.emit('end');
    await vi.advanceTimersByTimeAsync(1001);
    await shutdown();

    expect(exit).toHaveBeenCalledWith(0);
  });
});
