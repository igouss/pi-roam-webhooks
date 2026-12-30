import { createHmac, timingSafeEqual } from "node:crypto";

/** Hard ceiling for incoming webhook payloads (1 MiB). */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

const SLUG_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;

/** Validates a webhook source slug (`^[a-z][a-z0-9-]{1,47}$`). */
export function isValidSourceSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/** Constant-time UTF-8 string comparison. */
export function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

/** Verifies an `Authorization: Bearer <token>` header in constant time. */
export function verifyBearerHeader(authHeader: string | null, expectedToken: string): boolean {
  if (authHeader === null || expectedToken.length === 0) {
    return false;
  }
  if (!authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice("Bearer ".length).trim();
  return provided.length > 0 && safeEqualText(provided, expectedToken);
}

/** Verifies an HMAC-SHA256 hex signature header (`<prefix><64-hex>`) over raw bytes in constant time. */
export function verifyHmacSha256(
  rawBody: Uint8Array,
  signatureHeader: string | null,
  secret: string,
  prefix = "sha256=",
): boolean {
  if (signatureHeader === null || secret.length === 0) {
    return false;
  }
  let providedHex = signatureHeader.trim();
  if (prefix.length > 0) {
    if (!providedHex.startsWith(prefix)) {
      return false;
    }
    providedHex = providedHex.slice(prefix.length).trim();
  }
  const normalized = providedHex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    return false;
  }
  const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqualText(expectedHex, normalized);
}

/** Result of authenticating an incoming webhook HTTP request. */
export type AuthOutcome =
  | { readonly kind: "ok"; readonly via: "bearer" | "signature" }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "unauthorized" };

/**
 * Authenticates an incoming webhook request against per-source credentials.
 * Succeeds if either the Bearer token or the source adapter's signing verifier passes.
 * Fails closed (`unconfigured` -> 503) when neither credential is configured.
 */
export function authenticateSourceRequest(params: {
  readonly rawBody: Uint8Array;
  readonly headers: Headers;
  readonly bearerToken: string | undefined;
  readonly signingSecret: string | undefined;
  readonly verifySignature?: (args: {
    readonly rawBody: Uint8Array;
    readonly headers: Headers;
    readonly secret: string;
  }) => boolean;
}): AuthOutcome {
  const hasBearer = params.bearerToken !== undefined && params.bearerToken.length > 0;
  const hasSigning = params.signingSecret !== undefined && params.signingSecret.length > 0;
  if (!(hasBearer || hasSigning)) {
    return { kind: "unconfigured" };
  }
  if (hasBearer && verifyBearerHeader(params.headers.get("authorization"), params.bearerToken)) {
    return { kind: "ok", via: "bearer" };
  }
  if (hasSigning) {
    const verifier =
      params.verifySignature ??
      (({ rawBody, headers, secret }) =>
        verifyHmacSha256(
          rawBody,
          headers.get("x-signature-256") ?? headers.get("x-hub-signature-256"),
          secret,
          "sha256=",
        ));
    if (
      verifier({
        rawBody: params.rawBody,
        headers: params.headers,
        secret: params.signingSecret,
      })
    ) {
      return { kind: "ok", via: "signature" };
    }
  }
  return { kind: "unauthorized" };
}

/** Raised when an incoming webhook body exceeds `MAX_WEBHOOK_BODY_BYTES`. */
export class BodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`webhook payload exceeded ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/** Reads an async byte iterable into a single `Uint8Array`, enforcing `maxBytes`. */
export async function readBoundedBody(
  stream: AsyncIterable<Uint8Array>,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(chunk);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
