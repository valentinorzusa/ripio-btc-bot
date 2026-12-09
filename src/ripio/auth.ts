import { createHmac } from "node:crypto";

export interface SignRipioRequestInput {
  method: string;
  pathWithQuery: string;
  body?: unknown;
  timestampMs: number;
  secret: string;
}

export function buildRipioSignaturePayload(
  input: Omit<SignRipioRequestInput, "secret">,
): { message: string; bodyString: string; pathname: string } {
  const method = input.method.toUpperCase();
  const pathname = new URL(input.pathWithQuery, "https://api.ripio.com").pathname;
  const bodyString = input.body !== undefined ? JSON.stringify(input.body) : "";
  const message = `${input.timestampMs}${method}${pathname}${bodyString}`;
  return { message, bodyString, pathname };
}

export function signRipioRequest(input: SignRipioRequestInput): {
  signature: string;
  bodyString: string;
  timestamp: string;
} {
  const { message, bodyString } = buildRipioSignaturePayload(input);
  const signature = createHmac("sha256", input.secret).update(message).digest("base64");
  return {
    signature,
    bodyString,
    timestamp: String(input.timestampMs),
  };
}

export function buildRipioHeaders(params: {
  apiKey: string;
  secret: string;
  method: string;
  pathWithQuery: string;
  body?: unknown;
  timestampMs: number;
}): { headers: Record<string, string>; bodyString: string } {
  const signed = signRipioRequest({
    method: params.method,
    pathWithQuery: params.pathWithQuery,
    body: params.body,
    timestampMs: params.timestampMs,
    secret: params.secret,
  });

  const headers: Record<string, string> = {
    Authorization: params.apiKey,
    Timestamp: signed.timestamp,
    Signature: signed.signature,
  };
  if (params.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  return {
    headers,
    bodyString: signed.bodyString,
  };
}
