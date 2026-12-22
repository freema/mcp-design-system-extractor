export interface ShutdownSource {
  on(event: string, listener: () => void): unknown;
}

export interface ShutdownOptions {
  /** The stream the MCP client writes to; its end means the client is gone. */
  stdin: ShutdownSource;
  /** Usually `process`: the source of termination signals. */
  signals: ShutdownSource;
  /** Releases everything that would outlive the process, the browser above all. */
  cleanup: () => Promise<void>;
  exit: (code: number) => void;
  /** How long cleanup may take before the process exits anyway. */
  timeoutMs?: number;
}

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * Exit when the MCP client goes away.
 *
 * A stdio server has no other way to learn that its client is gone than stdin
 * ending. Without this the process kept running after the client closed the
 * pipe, held alive by the job queue's timers, and any Chrome it had started
 * stayed with it.
 */
export function installShutdownHandlers(options: ShutdownOptions): () => Promise<void> {
  const { stdin, signals, cleanup, exit, timeoutMs = 3000 } = options;
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
        });
        try {
          await Promise.race([cleanup().catch(() => {}), deadline]);
        } finally {
          clearTimeout(timer);
          exit(0);
        }
      })();
    }
    return shutdownPromise;
  };

  stdin.on('end', () => void shutdown());
  stdin.on('close', () => void shutdown());
  for (const signal of SIGNALS) {
    signals.on(signal, () => void shutdown());
  }

  return shutdown;
}
