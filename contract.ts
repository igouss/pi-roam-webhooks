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
  type Static,
  str,
  union,
  viewer,
} from "@earendil-works/pi-roam/v1";
import { SecretUpdate } from "@igouss/pi-roam-kit/contract";
import { messages } from "./messages.ts";
import { INGEST_PATH, webhooksPlugin } from "./plugin.ts";

export { INGEST_PATH, SecretUpdate };

/** Non-secret persisted and effective configuration for `igouss.github-webhooks`. */
export const WebhookSettings = obj({
  enabled: bool(),
  ingestPath: str({ max: 256 }),
  maxDeliveries: int({ min: 10, max: 500 }),
  hasBearerToken: bool(),
  hasWebhookSecret: bool(),
});
export type WebhookSettings = Static<typeof WebhookSettings>;

/** Configuration update payload accepted by `configure` (owner-only). */
export const WebhookSettingsChange = obj({
  enabled: bool(),
  maxDeliveries: int({ min: 10, max: 500 }),
  bearerToken: opt(SecretUpdate),
  webhookSecret: opt(SecretUpdate),
});
export type WebhookSettingsChange = Static<typeof WebhookSettingsChange>;

/** Metadata describing one server plugin currently subscribed via `GitHubWebhookHandlers`. */
export const RegisteredHandlerInfo = obj({
  name: str({ max: 200 }),
  plugin: str({ max: 200 }),
  events: arr(str({ max: 128 })),
  repositories: arr(str({ max: 256 })),
});
export type RegisteredHandlerInfo = Static<typeof RegisteredHandlerInfo>;

/** Execution outcome of one subscribed plugin handler for a single delivery. */
export const HandlerOutcome = obj({
  handler: str({ max: 200 }),
  ok: bool(),
  durationMs: int({ min: 0 }),
  error: union([str({ max: 512 }), nul()]),
});
export type HandlerOutcome = Static<typeof HandlerOutcome>;

/** Compact summary of a received GitHub webhook delivery (safe for reactive lists and events). */
export const WebhookDeliverySummary = obj({
  id: str({ min: 1, max: 128 }),
  deliveryId: str({ min: 1, max: 256 }),
  event: str({ max: 128 }),
  action: union([str({ max: 128 }), nul()]),
  repository: str({ max: 256 }),
  ref: union([str({ max: 256 }), nul()]),
  sender: union([str({ max: 128 }), nul()]),
  receivedAt: int({ min: 0 }),
  outcomes: arr(HandlerOutcome),
});
export type WebhookDeliverySummary = Static<typeof WebhookDeliverySummary>;

/** Full stored delivery including raw GitHub JSON payload. */
export const WebhookDeliveryDetail = obj({
  summary: WebhookDeliverySummary,
  payloadJson: str(),
});
export type WebhookDeliveryDetail = Static<typeof WebhookDeliveryDetail>;

/** Result of replaying a stored delivery to currently registered handlers. */
export const ReplayResult = obj({
  id: str({ min: 1, max: 128 }),
  matchedHandlers: int({ min: 0 }),
  outcomes: arr(HandlerOutcome),
});
export type ReplayResult = Static<typeof ReplayResult>;

/** Default configuration before any Settings save or environment variables. */
export const DEFAULT_WEBHOOK_SETTINGS: WebhookSettings = {
  enabled: true,
  ingestPath: INGEST_PATH,
  maxDeliveries: 100,
  hasBearerToken: false,
  hasWebhookSecret: false,
};

/**
 * Global singleton Thing exposing GitHub webhook configuration, subscribed plugin visibility,
 * bounded delivery history, live `received` events, and replay.
 */
export const GitHubWebhooksInbox = webhooksPlugin.thing("inbox", {
  version: 1,
  seed: { name: "GitHub Webhooks", input: {} },
  input: obj({}),
  state: {
    settings: WebhookSettings,
    handlers: arr(RegisteredHandlerInfo),
    deliveries: arr(WebhookDeliverySummary),
    lastDeliveryAt: union([int({ min: 0 }), nul()]),
  },
  methods: {
    configure: method(obj({ settings: WebhookSettingsChange }), nul()),
    listDeliveries: method(
      obj({
        event: opt(str({ min: 1, max: 128 })),
        repository: opt(str({ min: 1, max: 256 })),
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
        "handlers",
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
        "handlers",
        "deliveries",
        "lastDeliveryAt",
        "listDeliveries",
        "getDelivery",
      ],
      atLeast: editor,
    },
  },
});

export type GitHubWebhooksInboxId = IdOf<typeof GitHubWebhooksInbox>;
export const GitHubWebhooksInboxId = str<GitHubWebhooksInboxId>({ min: 1, max: 200 });
