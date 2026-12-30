import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { JsonObject } from "@earendil-works/pi-roam/v1/server";
import type { GitHubWebhookHandler } from "./contract.server.ts";

/** Hard ceiling for incoming GitHub webhook payloads (1 MiB). */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** Constant-time string comparison (UTF-8). */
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

/** Verifies GitHub's `X-Hub-Signature-256: sha256=<hex>` HMAC over raw request bytes. */
export function verifyGitHubSignature(
  rawBody: Uint8Array,
  signatureHeader: string | null,
  webhookSecret: string,
): boolean {
  if (signatureHeader === null || webhookSecret.length === 0) {
    return false;
  }
  if (!signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const providedHex = signatureHeader.slice("sha256=".length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) {
    return false;
  }
  const expectedHex = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  return safeEqualText(expectedHex, providedHex);
}

/** Result of authenticating an incoming webhook HTTP request. */
export type AuthOutcome =
  | { readonly kind: "ok"; readonly via: "bearer" | "hmac" }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "unauthorized" };

/**
 * Authenticates an incoming webhook request against configured credentials.
 * Succeeds if either the Bearer token (e.g. from `hook-gate`) or GitHub's HMAC signature matches.
 * Fails closed (`unconfigured` -> 503) when neither credential is set.
 */
export function authenticateWebhookRequest(params: {
  readonly rawBody: Uint8Array;
  readonly authorization: string | null;
  readonly signature256: string | null;
  readonly bearerToken: string | undefined;
  readonly webhookSecret: string | undefined;
}): AuthOutcome {
  const hasBearer = params.bearerToken !== undefined && params.bearerToken.length > 0;
  const hasHmac = params.webhookSecret !== undefined && params.webhookSecret.length > 0;
  if (!(hasBearer || hasHmac)) {
    return { kind: "unconfigured" };
  }
  if (hasBearer && verifyBearerHeader(params.authorization, params.bearerToken)) {
    return { kind: "ok", via: "bearer" };
  }
  if (hasHmac && verifyGitHubSignature(params.rawBody, params.signature256, params.webhookSecret)) {
    return { kind: "ok", via: "hmac" };
  }
  return { kind: "unauthorized" };
}

/** Normalized metadata extracted from headers and a parsed GitHub webhook payload. */
export interface ParsedWebhookMeta {
  readonly deliveryId: string;
  readonly event: string;
  readonly action: string | null;
  readonly repository: string;
  readonly ref: string | null;
  readonly sender: string | null;
}

/** Extracts normalized delivery metadata from HTTP headers and a parsed JSON object payload. */
export function extractWebhookMeta(
  headers: Headers,
  rawBody: Uint8Array,
  payload: JsonObject,
): ParsedWebhookMeta {
  const deliveryId =
    headers.get("x-github-delivery")?.trim() ||
    headers.get("idempotency-key")?.trim() ||
    headers.get("x-delivery-id")?.trim() ||
    createHash("sha256").update(rawBody).digest("hex");

  const event =
    headers.get("x-github-event")?.trim() || headers.get("x-hook-gate-event")?.trim() || "unknown";

  const action =
    typeof payload.action === "string" && payload.action.length > 0 ? payload.action : null;

  let repository = "";
  const repoObj = payload.repository;
  if (repoObj !== null && typeof repoObj === "object" && !Array.isArray(repoObj)) {
    const fullName = (repoObj as Record<string, unknown>).full_name;
    if (typeof fullName === "string") {
      repository = fullName;
    }
  }

  const ref = typeof payload.ref === "string" && payload.ref.length > 0 ? payload.ref : null;

  let sender: string | null = null;
  const senderObj = payload.sender;
  if (senderObj !== null && typeof senderObj === "object" && !Array.isArray(senderObj)) {
    const login = (senderObj as Record<string, unknown>).login;
    if (typeof login === "string" && login.length > 0) {
      sender = login;
    }
  }

  return { deliveryId, event, action, repository, ref, sender };
}

/** Checks whether a repository pattern (exact `"owner/repo"` or `"owner/*"`) matches `repository`. */
export function repositoryMatchesPattern(repository: string, pattern: string): boolean {
  const cleanPattern = pattern.trim().toLowerCase();
  const cleanRepo = repository.trim().toLowerCase();
  if (cleanPattern === "*" || cleanPattern.length === 0) {
    return true;
  }
  if (cleanPattern.endsWith("/*")) {
    const prefix = cleanPattern.slice(0, -1); // includes trailing "/"
    return cleanRepo.startsWith(prefix);
  }
  return cleanRepo === cleanPattern;
}

/** Returns whether a subscribed handler should receive the given event and repository. */
export function handlerMatchesEvent(
  handler: Pick<GitHubWebhookHandler, "events" | "repositories">,
  event: string,
  repository: string,
): boolean {
  const events = handler.events;
  if (
    events !== undefined &&
    events.length > 0 &&
    !events.includes(event) &&
    !events.includes("*")
  ) {
    return false;
  }
  const repos = handler.repositories;
  if (repos !== undefined && repos.length > 0) {
    return repos.some((pattern) => repositoryMatchesPattern(repository, pattern));
  }
  return true;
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

/** Raised when an incoming webhook body exceeds `MAX_WEBHOOK_BODY_BYTES`. */
export class BodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`webhook payload exceeded ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}
