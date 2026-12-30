import { createHmac, timingSafeEqual } from "node:crypto";
import {
  arr,
  bool,
  type Ctx,
  checkValue,
  event,
  int,
  method,
  nul,
  obj,
  opt,
  type PiRoamPrincipal,
  str,
  type TableItem,
  ThingId,
  union,
} from "@earendil-works/pi-roam/v1";
import {
  ReplayResult,
  SubscriberOutcome,
  WebhookDeliveryDetail,
  WebhookDeliverySummary,
  type WebhookEventType,
  WebhookSourceSettings,
  WebhookSourceSettingsChange,
} from "./contract.ts";
import { webhooksPlugin } from "./plugin.ts";

/** Constant-time UTF-8 string comparison. */
export function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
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

/** Metadata accompanying every strongly-typed webhook event delivered to subscribers. */
export interface WebhookEventMeta {
  readonly id: string;
  readonly deliveryId: string;
  readonly source: string;
  readonly eventId: string;
  readonly eventLabel: string;
  readonly receivedAt: number;
  readonly replayed: boolean;
}

/** Verified, schema-validated webhook event with a strongly-typed payload. */
export interface TypedWebhookEvent<TSource extends string = string, TPayload = unknown>
  extends WebhookEventMeta {
  readonly source: TSource;
  readonly payload: TPayload;
}

/** Outcome of a source adapter parsing raw verified HTTP bytes + headers. */
export type ParseWebhookResult =
  | {
      readonly kind: "event";
      readonly eventId: string;
      readonly eventLabel: string;
      readonly deliveryId: string;
      readonly payload: unknown;
      readonly rawPayloadJson: string;
      readonly validate: () => string | undefined;
      readonly describe: () => {
        readonly subject: string;
        readonly action?: string | null;
        readonly actor?: string | null;
      };
    }
  | {
      readonly kind: "ignored";
      readonly reason: string;
    }
  | {
      readonly kind: "invalid";
      readonly reason: string;
    };

/**
 * Builds a schema-checked `ParseWebhookResult` for a strongly-typed `WebhookEventType` token.
 * Source adapters call this so typed payloads are validated at the boundary with zero casts.
 */
export function parsedWebhookEvent<TSource extends string, TPayload>(
  eventType: WebhookEventType<TSource, TPayload>,
  spec: {
    readonly deliveryId: string;
    readonly payload: TPayload;
    readonly rawPayloadJson: string;
  },
): ParseWebhookResult {
  return {
    kind: "event",
    eventId: eventType.id,
    eventLabel: eventType.label,
    deliveryId: spec.deliveryId,
    payload: spec.payload,
    rawPayloadJson: spec.rawPayloadJson,
    validate: () => checkValue(eventType.schema, spec.payload),
    describe: () => eventType.describe(spec.payload),
  };
}

/**
 * Pluggable source adapter contributed to `WebhookSources` by source plugins
 * (e.g. `igouss.github`, future `igouss.linear`, `igouss.stripe`).
 */
export interface WebhookSourceAdapter {
  /** Source slug mounted at `/x/igouss.webhooks/ingest/:source` (e.g. `"github"`). */
  readonly source: string;
  /** Human-readable source title shown in Settings UI (e.g. `"GitHub"`). */
  readonly title: string;
  /**
   * Optional source-specific cryptographic signature verifier (e.g. GitHub `X-Hub-Signature-256`).
   * Checked when a signing secret is configured; Bearer auth also works for edge-proxy forwarding.
   */
  verify?(params: {
    readonly rawBody: Uint8Array;
    readonly headers: Headers;
    readonly secret: string;
  }): boolean;
  /** Parses verified raw bytes + headers into a strongly-typed, schema-validated event. */
  parse(params: { readonly rawBody: Uint8Array; readonly headers: Headers }): ParseWebhookResult;
  /**
   * Optional callback invoked on accepted events (and replays) so source plugins can emit
   * strongly-typed native Chord `events` on their own `WebhookSource` Thing kind.
   */
  onAccepted?(event: TypedWebhookEvent<string, unknown>, ctx: Ctx<PiRoamPrincipal>): Promise<void>;
}

/**
 * Chord Registry of pluggable webhook source adapters.
 * Source plugins contribute their adapter here to mount `/x/igouss.webhooks/ingest/<source>`.
 */
export const WebhookSources = webhooksPlugin.registry<
  readonly WebhookSourceAdapter[],
  ReadonlyMap<string, TableItem<WebhookSourceAdapter>>
>("sources", { version: 1 });

/**
 * Compiled subscription entry contributed to `WebhookSubscribers`.
 * Prefer constructing via `onWebhookEvent(EventToken, ...)` rather than manually.
 */
export interface WebhookSubscription {
  /** Stable unique subscriber ID (typically `<plugin>Plugin.id("...")`). */
  readonly name: string;
  /** Source slug this subscription listens to, or `null` for all sources. */
  readonly source: string | null;
  /** Event token ID this subscription listens to, or `null` for all events. */
  readonly eventId: string | null;
  /** Human-readable event label shown in Settings UI. */
  readonly eventLabel: string;
  /** Returns whether this subscriber should handle the validated event. */
  matches(event: TypedWebhookEvent<string, unknown>): boolean;
  /** Invoked asynchronously with fault isolation for every matching verified event. */
  handle(event: TypedWebhookEvent<string, unknown>, ctx: Ctx<PiRoamPrincipal>): Promise<void>;
}

/**
 * Chord Registry of strongly-typed webhook event subscribers.
 * Hot-reload safe: Chord recomposes this registry whenever subscribing plugins apply changes.
 */
export const WebhookSubscribers = webhooksPlugin.registry<
  readonly WebhookSubscription[],
  ReadonlyMap<string, TableItem<WebhookSubscription>>
>("subscribers", { version: 1 });

/**
 * Creates a strongly-typed `WebhookSubscription` for a specific `WebhookEventType` token.
 * Consumers never deal with raw event strings or untyped JSON payloads — both `match` and
 * `handle` receive the exact schema-validated `TPayload`.
 */
export function onWebhookEvent<TSource extends string, TPayload>(
  eventType: WebhookEventType<TSource, TPayload>,
  spec: {
    readonly name: string;
    readonly match?: (payload: TPayload, meta: WebhookEventMeta) => boolean;
    readonly handle: (
      event: TypedWebhookEvent<TSource, TPayload>,
      ctx: Ctx<PiRoamPrincipal>,
    ) => Promise<void>;
  },
): WebhookSubscription {
  return {
    name: spec.name,
    source: eventType.source,
    eventId: eventType.id,
    eventLabel: eventType.label,
    matches: (incoming) => {
      if (incoming.eventId !== eventType.id) {
        return false;
      }
      if (checkValue(eventType.schema, incoming.payload) !== undefined) {
        return false;
      }
      if (spec.match === undefined) {
        return true;
      }
      return spec.match(incoming.payload as TPayload, incoming);
    },
    handle: (incoming, ctx) => {
      const reason = checkValue(eventType.schema, incoming.payload);
      if (reason !== undefined) {
        return Promise.reject(new Error(`invalid payload for ${eventType.id}: ${reason}`));
      }
      return spec.handle(incoming as TypedWebhookEvent<TSource, TPayload>, ctx);
    },
  };
}

/**
 * Creates an audit/catch-all `WebhookSubscription` receiving every verified event
 * (optionally scoped to a single source slug).
 */
export function onAnyWebhookEvent(spec: {
  readonly name: string;
  readonly source?: string;
  readonly handle: (
    event: TypedWebhookEvent<string, unknown>,
    ctx: Ctx<PiRoamPrincipal>,
  ) => Promise<void>;
}): WebhookSubscription {
  return {
    name: spec.name,
    source: spec.source ?? null,
    eventId: null,
    eventLabel: "All events",
    matches: (incoming) => spec.source === undefined || incoming.source === spec.source,
    handle: spec.handle,
  };
}

/** Secret slot names managed per-source through Pi Roam's Secrets vault (with env fallback). */
export type WebhookSecretSlot = "bearerToken" | "signingSecret";

/**
 * Shared server-local runtime for one webhook source (`params: { source }`).
 * External source plugins (e.g. `igouss.github`) delegate their `WebhookSource` interface
 * members directly to this contract — zero duplicated config, vault, storage, or replay code.
 */
export const WebhookSourceRuntime = webhooksPlugin.local("source-runtime", {
  version: 1,
  params: {
    source: str({ min: 1, max: 64 }),
  },
  members: {
    settings: WebhookSourceSettings,
    deliveries: arr(WebhookDeliverySummary),
    lastDeliveryAt: union([int({ min: 0 }), nul()]),
    received: event(WebhookDeliverySummary),
    configure: method(
      obj({ thing: ThingId, title: str(), settings: WebhookSourceSettingsChange }),
      nul(),
    ),
    applyPolicy: method(obj({ enabled: bool(), maxDeliveries: int({ min: 10, max: 500 }) }), nul()),
    setTitle: method(obj({ title: str({ min: 1, max: 128 }) }), nul()),
    secret: method(obj({ slot: str() }), str()),
    recordDelivery: method(
      obj({
        summary: WebhookDeliverySummary,
        payloadJson: str(),
        rawPayloadJson: str(),
      }),
      obj({ duplicate: bool(), summary: WebhookDeliverySummary }),
    ),
    setOutcomes: method(obj({ id: str(), outcomes: arr(SubscriberOutcome) }), nul()),
    listDeliveries: method(
      obj({
        eventId: opt(str({ min: 1, max: 200 })),
        subject: opt(str({ min: 1, max: 256 })),
        since: opt(int({ min: 0 })),
        first: opt(int({ min: 1, max: 200 })),
      }),
      arr(WebhookDeliverySummary),
    ),
    getDelivery: method(
      obj({ id: str({ min: 1, max: 128 }) }),
      union([WebhookDeliveryDetail, nul()]),
    ),
    replay: method(obj({ id: str({ min: 1, max: 128 }) }), ReplayResult),
  },
});
