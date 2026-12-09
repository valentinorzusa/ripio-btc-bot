import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildRipioHeaders, buildRipioSignaturePayload, signRipioRequest } from "../src/ripio/auth.js";

describe("Ripio HMAC-SHA256 Auth", () => {
  const secret = "test-secret-key";

  it("strips query string from pathname for GET requests and uses empty body", () => {
    const payload = buildRipioSignaturePayload({
      method: "GET",
      pathWithQuery: "/trade/orders/open?pair=BTC_USDC&page_size=100",
      timestampMs: 1700000000000,
    });

    expect(payload.pathname).toBe("/trade/orders/open");
    expect(payload.bodyString).toBe("");
    expect(payload.message).toBe("1700000000000GET/trade/orders/open");
  });

  it("produces Base64 HMAC-SHA256 matching Ripio spec for POST", () => {
    const body = { amount: 0.01, pair: "BTC_USDC", price: 45000, side: "buy", type: "limit" };
    const signed = signRipioRequest({
      method: "POST",
      pathWithQuery: "/trade/orders",
      body,
      timestampMs: 1700000001234,
      secret,
    });

    const expectedMsg = `1700000001234POST/trade/orders${JSON.stringify(body)}`;
    const expectedSig = createHmac("sha256", secret).update(expectedMsg).digest("base64");
    expect(signed.signature).toBe(expectedSig);
    expect(signed.timestamp).toBe("1700000001234");
  });

  it("includes JSON body in DELETE signature", () => {
    const built = buildRipioHeaders({
      apiKey: "my-key",
      secret,
      method: "DELETE",
      pathWithQuery: "/trade/orders",
      body: { id: "ABC-123" },
      timestampMs: 1700000009999,
    });

    expect(built.headers.Authorization).toBe("my-key");
    expect(built.headers.Timestamp).toBe("1700000009999");
    expect(built.headers["Content-Type"]).toBe("application/json");
    expect(built.bodyString).toBe('{"id":"ABC-123"}');
    expect(built.headers.Signature.length).toBeGreaterThan(10);
  });

  it("omits Content-Type header when body is undefined (e.g. GET or empty POST /trade/ticket)", () => {
    const built = buildRipioHeaders({
      apiKey: "my-key",
      secret,
      method: "POST",
      pathWithQuery: "/trade/ticket",
      timestampMs: 1700000009999,
    });

    expect(built.headers["Content-Type"]).toBeUndefined();
    expect(built.bodyString).toBe("");
  });
});
