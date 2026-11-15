// Exponential backoff between reconnect attempts, with jitter so many
// clients dropped at once (a server restart) do not all come back in the
// same instant.

export interface BackoffOptions {
  /** First wait, in ms (default 250). */
  initialDelayMs?: number;
  /** Longest wait, in ms (default 5000). */
  maxDelayMs?: number;
}

export class Backoff {
  private readonly initial: number;
  private readonly max: number;
  private current: number;

  constructor(options: BackoffOptions = {}) {
    this.initial = options.initialDelayMs ?? 250;
    this.max = options.maxDelayMs ?? 5000;
    this.current = this.initial;
  }

  /** The next wait: the current delay with up to 20% jitter; then the delay doubles. */
  next(): number {
    const delay = this.current * (0.8 + Math.random() * 0.2);
    this.current = Math.min(this.current * 2, this.max);
    return delay;
  }

  /** After a successful connection, start again from the first delay. */
  reset(): void {
    this.current = this.initial;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
