export class RateLimitError extends Error {
  readonly statusCode: number;
  readonly retryAfterMs: number | null;

  constructor(message: string, statusCode: number, retryAfterMs: number | null = null) {
    super(message);
    this.name = "RateLimitError";
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class RateLimiter {
  private readonly minIntervalMs: number;
  private queue: Promise<void> = Promise.resolve();
  private lastRequestAtMs = 0;

  constructor(requestsPerSecond: number) {
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
      throw new Error(`Invalid requestsPerSecond: ${requestsPerSecond}`);
    }
    this.minIntervalMs = Math.ceil(1000 / requestsPerSecond);
  }

  schedule<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      const now = Date.now();
      const waitMs = Math.max(0, this.lastRequestAtMs + this.minIntervalMs - now);
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      this.lastRequestAtMs = Date.now();
      return fn();
    });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}

export async function withRateLimitRetry<T>(
  limiter: RateLimiter,
  fn: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 1200;

  let attempt = 0;
  while (true) {
    try {
      return await limiter.schedule(fn);
    } catch (err) {
      const is429 = err instanceof RateLimitError && err.statusCode === 429;
      if (!is429 || attempt >= maxRetries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = err.retryAfterMs ?? baseDelayMs * 2 ** attempt + jitter;
      attempt += 1;
      await sleep(delayMs);
    }
  }
}
