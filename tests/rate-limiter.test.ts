import { describe, expect, it } from "vitest";
import { RateLimiter, RateLimitError, withRateLimitRetry } from "../src/ripio/rate-limiter.js";

describe("RateLimiter", () => {
  it("retries 429 RateLimitError and succeeds", async () => {
    const limiter = new RateLimiter(20);
    let attempts = 0;
    const result = await withRateLimitRetry(
      limiter,
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new RateLimitError("429", 429, 10);
        }
        return "ok";
      },
      { maxRetries: 2, baseDelayMs: 10 },
    );

    expect(result).toBe("ok");
    expect(attempts).toBe(2);
  });
});
