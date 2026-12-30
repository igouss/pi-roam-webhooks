import {
  admin,
  arr,
  bool,
  editor,
  type IdOf,
  int,
  method,
  nul,
  obj,
  opt,
  type Schema,
  type Static,
  str,
  union,
  viewer,
} from "@earendil-works/pi-roam/v1";
import { SecretUpdate } from "@igouss/pi-roam-kit/contract";
import { messages } from "./messages.ts";
import { INGEST_BASE, INGEST_ROUTE, webhooksPlugin } from "./plugin.ts";

export { INGEST_BASE, INGEST_ROUTE, SecretUpdate };

/** Builds the concrete ingress path for a given source slug (e.g. `/x/igouss.webhooks/ingest/github`). */
export function ingestPathFor(source: string): string {
  return `${INGEST_BASE}/${source}`;
}

/** Compact human summary produced by a typed event token for audit logs and Settings UI. */
export interface EventSummaryFields {
  readonly subject: string;
  readonly action?: string | null;
  readonly actor?: string | null;
}

/**
 * Strongly-typed, Chord-schema-backed webhook event token.
 * Consumers pass this token directly to `onWebhookEvent(...)` — never raw event strings.
 * Matched across plugin bundle copies by its nominal `id`.
 */
export interface WebhookEventType<TSource extends string = string, TPayload = unknown> {
  readonly id: string;
  readonly source: TSource;
  readonly label: string;
  readonly schema: Schema<TPayload>;
  readonly describe: (payload: TPayload) => EventSummaryFields;
}

/** Declares a strongly-typed, schema-validated webhook event token for a source plugin. */
export function defineWebhookEvent<const TSource extends string, TPayload>(spec: {
  readonly id: string;
  readonly source: TSource;
  readonly label: string;
  readonly schema: Schema<TPayload>;
  readonly describe: (payload: TPayload) => EventSummaryFields;
}): WebhookEventType<TSource, TPayload> {
  return spec;
}

/** Non-secret persisted and effective configuration for one webhook source. */
export const WebhookSourceSettings = obj({
  source: str({ min: 1, max: 64 }),
  title: str({ min: 1, max: 128 }),
  enabled: bool(),
  ingestPath: str({ max: 256 }),
  maxDeliveries: int({ min: 10, max: 500 }),
  hasBearerToken: bool(),
  hasSigningSecret: bool(),
});
export type WebhookSourceSettings = Static<typeof WebhookSourceSettings>;

/** Configuration update payload accepted by `WebhookSource.configure` (owner-only). */
export const WebhookSourceSettingsChange = obj({
  enabled: bool(),
  maxDeliveries: int({ min: 10, max: 500 }),
  bearerToken: opt(SecretUpdate),
  signingSecret: opt(SecretUpdate),
});
export type WebhookSourceSettingsChange = Static<typeof WebhookSourceSettingsChange>;

/** Metadata describing one server plugin subscribed to events from this source. */
export const RegisteredSubscriberInfo = obj({
  name: str({ max: 200 }),
  plugin: str({ max: 200 }),
  eventId: union([str({ max: 200 }), nul()]),
  eventLabel: str({ max: 200 }),
});
export type RegisteredSubscriberInfo = Static<typeof RegisteredSubscriberInfo>;

/** Execution outcome of one subscribed plugin handler for a single delivery. */
export const SubscriberOutcome = obj({
  subscriber: str({ max: 200 }),
  ok: bool(),
  durationMs: int({ min: 0 }),
  error: union([str({ max: 512 }), nul()]),
});
export type SubscriberOutcome = Static<typeof SubscriberOutcome>;

/** Compact summary of a verified webhook delivery (safe for reactive lists and Chord events). */
export const WebhookDeliverySummary = obj({
  id: str({ min: 1, max: 128 }),
  source: str({ min: 1, max: 64 }),
  eventId: str({ min: 1, max: 200 }),
  eventLabel: str({ min: 1, max: 200 }),
  deliveryId: str({ min: 1, max: 256 }),
  subject: str({ max: 256 }),
  action: union([str({ max: 128 }), nul()]),
  actor: union([str({ max: 128 }), nul()]),
  receivedAt: int({ min: 0 }),
  outcomes: arr(SubscriberOutcome),
});
export type WebhookDeliverySummary = Static<typeof WebhookDeliverySummary>;

/** Full stored delivery including normalized typed payload JSON and raw wire payload JSON. */
export const WebhookDeliveryDetail = obj({
  summary: WebhookDeliverySummary,
  payloadJson: str(),
  rawPayloadJson: str(),
});
export type WebhookDeliveryDetail = Static<typeof WebhookDeliveryDetail>;

/** Result of replaying a stored delivery to currently subscribed plugins. */
export const ReplayResult = obj({
  id: str({ min: 1, max: 128 }),
  matchedSubscribers: int({ min: 0 }),
  outcomes: arr(SubscriberOutcome),
});
export type ReplayResult = Static<typeof ReplayResult>;

/**
 * Pi Roam Thing Interface implemented by every webhook source kind
 * (`CustomWebhookSource`, `GitHubWebhookSource`, future Linear/Stripe/Sentry sources).
 */
export const WebhookSource = webhooksPlugin.interface("source", {
  version: 1,
  state: {
    settings: WebhookSourceSettings,
    subscribers: arr(RegisteredSubscriberInfo),
    deliveries: arr(WebhookDeliverySummary),
    lastDeliveryAt: union([int({ min: 0 }), nul()]),
  },
  methods: {
    configure: method(obj({ settings: WebhookSourceSettingsChange }), nul()),
    listDeliveries: method(
      obj({
        eventId: opt(str({ min: 1, max: 200 })),
        subject: opt(str({ min: 1, max: 256 })),
        since: opt(int({ min: 0 })),
        first: opt(int({ min: 1, max: 200 })),
      }),
      arr(WebhookDeliverySummary),
    ),
    getDelivery: method(obj({ id: str({ min: 1, max: 128 }) }), WebhookDeliveryDetail),
    replay: method(obj({ id: str({ min: 1, max: 128 }) }), ReplayResult),
  },
  events: {
    received: WebhookDeliverySummary,
  },
  ticks: {
    read: {
      label: messages.message("tickRead"),
      for: "people",
      gives: [
        "settings",
        "subscribers",
        "deliveries",
        "lastDeliveryAt",
        "listDeliveries",
        "getDelivery",
        "received",
      ],
      atLeast: viewer,
    },
    manage: {
      label: messages.message("tickManage"),
      for: "people",
      gives: ["read", "configure", "replay"],
      atLeast: admin,
    },
    agentTools: {
      label: messages.message("tickAgentTools"),
      for: "agents",
      gives: [
        "settings",
        "subscribers",
        "deliveries",
        "lastDeliveryAt",
        "listDeliveries",
        "getDelivery",
      ],
      atLeast: editor,
    },
  },
});

export type WebhookSourceId = IdOf<typeof WebhookSource>;
export const WebhookSourceId = str<WebhookSourceId>({ min: 1, max: 200 });

/** Payload schema for generic ad-hoc `CustomWebhookSource` deliveries. */
export const CustomWebhookPayload = obj({
  source: str({ min: 1, max: 64 }),
  eventType: str({ max: 128 }),
  bodyJson: str(),
});
export type CustomWebhookPayload = Static<typeof CustomWebhookPayload>;

/** Typed event token for ad-hoc `CustomWebhookSource` deliveries. */
export const CustomWebhookEvent = defineWebhookEvent({
  id: "igouss.webhooks.custom.event",
  source: "custom",
  label: "Custom Event",
  schema: CustomWebhookPayload,
  describe: (payload) => ({
    subject: payload.source,
    action: payload.eventType || null,
  }),
});

/** Input for creating a new ad-hoc `CustomWebhookSource` Thing in Settings. */
export const CustomWebhookSourceInput = obj({
  slug: str({ min: 2, max: 48 }),
});
export type CustomWebhookSourceInput = Static<typeof CustomWebhookSourceInput>;

/**
 * Built-in ad-hoc webhook source kind implementing `WebhookSource`.
 * Admins can create named custom sources (e.g. `alerts`, `stripe`) at `/x/igouss.webhooks/ingest/<slug>`.
 */
export const CustomWebhookSource = webhooksPlugin.thing("custom", {
  implements: WebhookSource,
  version: 1,
  make: { atLeast: admin, for: "people" },
  input: CustomWebhookSourceInput,
  ticks: {},
});

export type CustomWebhookSourceId = IdOf<typeof CustomWebhookSource>;
export const CustomWebhookSourceId = str<CustomWebhookSourceId>({ min: 1, max: 200 });
