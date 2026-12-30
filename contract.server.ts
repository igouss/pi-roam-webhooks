import {
  arr,
  bool,
  type Ctx,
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
import type { JsonObject } from "@earendil-works/pi-roam/v1/server";
import {
  HandlerOutcome,
  WebhookDeliveryDetail,
  WebhookDeliverySummary,
  WebhookSettings,
  WebhookSettingsChange,
} from "./contract.ts";
import { webhooksPlugin } from "./plugin.ts";

/** Normalized verified GitHub webhook event delivered to subscribed server plugins. */
export interface GitHubWebhookEvent {
  /** Internal Pi Roam delivery record ID. */
  readonly id: string;
  /** External delivery / idempotency ID (`X-GitHub-Delivery` or `idempotency-key`). */
  readonly deliveryId: string;
  /** GitHub event type (`push`, `pull_request`, `issues`, `workflow_run`, ...). */
  readonly event: string;
  /** Optional GitHub payload `action` (`opened`, `closed`, `synchronize`, ...). */
  readonly action: string | null;
  /** Full repository name (`owner/repo`), or empty string for org/account-level events. */
  readonly repository: string;
  /** Optional git ref (`refs/heads/main`, etc.). */
  readonly ref: string | null;
  /** Optional GitHub actor login (`sender.login`). */
  readonly sender: string | null;
  /** Epoch milliseconds when Pi Roam accepted the webhook. */
  readonly receivedAt: number;
  /** Whether this invocation is a manual replay of a previously recorded delivery. */
  readonly replayed: boolean;
  /** Parsed GitHub JSON payload object. */
  readonly payload: JsonObject;
}

/**
 * Server-side subscriber contributed to `GitHubWebhookHandlers` by any Pi Roam plugin.
 * Hot-reload safe: Chord recomposes the registry whenever contributing plugins apply changes.
 */
export interface GitHubWebhookHandler {
  /** Stable unique handler ID (typically `<plugin>Plugin.id("...")`). */
  readonly name: string;
  /** Optional allowlist of GitHub event names (`["push", "pull_request"]`); omit or empty for all. */
  readonly events?: readonly string[];
  /** Optional allowlist of `owner/repo` names (or `"owner/*"` prefix); omit or empty for all. */
  readonly repositories?: readonly string[];
  /** Async handler invoked per matching verified event; errors are isolated and recorded. */
  handle(event: GitHubWebhookEvent, ctx: Ctx<PiRoamPrincipal>): Promise<void>;
}

/**
 * Chord Registry of server-side GitHub webhook subscribers.
 *
 * Consumer plugins import this registry from `igouss-github-webhooks/contract.server`
 * and contribute handlers inside their server facet:
 *
 * ```ts
 * self.contribute(GitHubWebhookHandlers, [{
 *   name: myPlugin.id("on-pr"),
 *   events: ["pull_request"],
 *   repositories: ["igouss/*"],
 *   handle: async (event, ctx) => { ... },
 * }]);
 * ```
 */
export const GitHubWebhookHandlers = webhooksPlugin.registry<
  readonly GitHubWebhookHandler[],
  ReadonlyMap<string, TableItem<GitHubWebhookHandler>>
>("handlers", { version: 1 });

/** Secret slot names managed through Pi Roam's Secrets vault (with env fallback). */
export type WebhookSecretSlot = "bearerToken" | "webhookSecret";

/** Internal server-local store backing configuration, vault secrets, and delivery history. */
export const WebhooksStore = webhooksPlugin.local("store", {
  version: 1,
  params: {},
  members: {
    settings: WebhookSettings,
    deliveries: arr(WebhookDeliverySummary),
    lastDeliveryAt: union([int({ min: 0 }), nul()]),
    received: event(WebhookDeliverySummary),
    configure: method(obj({ thing: ThingId, settings: WebhookSettingsChange }), nul()),
    applyPolicy: method(obj({ enabled: bool(), maxDeliveries: int({ min: 10, max: 500 }) }), nul()),
    secret: method(obj({ slot: str() }), str()),
    recordDelivery: method(
      obj({
        summary: WebhookDeliverySummary,
        payloadJson: str(),
      }),
      obj({ duplicate: bool(), summary: WebhookDeliverySummary }),
    ),
    setOutcomes: method(obj({ id: str(), outcomes: arr(HandlerOutcome) }), nul()),
    listDeliveries: method(
      obj({
        event: opt(str({ min: 1, max: 128 })),
        repository: opt(str({ min: 1, max: 256 })),
        since: opt(int({ min: 0 })),
        first: opt(int({ min: 1, max: 200 })),
      }),
      arr(WebhookDeliverySummary),
    ),
    getDelivery: method(
      obj({ id: str({ min: 1, max: 128 }) }),
      union([WebhookDeliveryDetail, nul()]),
    ),
  },
});
