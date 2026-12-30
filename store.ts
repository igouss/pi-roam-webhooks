import {
  arr,
  bool,
  type FacetHost,
  int,
  invalid,
  nul,
  obj,
  type PiRoamPrincipal,
  type Static,
  str,
  union,
} from "@earendil-works/pi-roam/v1";
import { VaultTokenRef } from "@igouss/pi-roam-kit/contract";
import {
  applySecretUpdate,
  parseEnvBool,
  parseEnvIntRange,
  readEnvSecret as readKitEnvSecret,
  readVaultSecret,
} from "@igouss/pi-roam-kit/server/config";
import { type WebhookSecretSlot, WebhooksStore } from "./contract.server.ts";
import {
  DEFAULT_WEBHOOK_SETTINGS,
  INGEST_PATH,
  WebhookDeliverySummary,
  type WebhookSettings,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { webhooksPlugin } from "./plugin.ts";

const StoredConfigData = obj({
  configured: bool(),
  enabled: bool(),
  maxDeliveries: int(),
  bearerTokenRef: union([VaultTokenRef, nul()]),
  webhookSecretRef: union([VaultTokenRef, nul()]),
});

const StoredConfigDoc = webhooksPlugin.document("config", {
  schema: StoredConfigData,
  version: 1,
  persist: true,
  checkpointWhen: () => true,
  initial: () => ({
    configured: false,
    enabled: DEFAULT_WEBHOOK_SETTINGS.enabled,
    maxDeliveries: DEFAULT_WEBHOOK_SETTINGS.maxDeliveries,
    bearerTokenRef: null,
    webhookSecretRef: null,
  }),
});

const DeliveryIndexDoc = webhooksPlugin.document("deliveries", {
  schema: obj({
    entries: arr(WebhookDeliverySummary),
  }),
  version: 1,
  persist: true,
  checkpointWhen: () => true,
  initial: () => ({ entries: [] }),
});

const DeliveryPayloadDoc = webhooksPlugin.document("payloads", {
  schema: obj({ payloadJson: str() }),
  version: 1,
  keyed: true,
  persist: true,
  checkpointWhen: () => true,
  initial: () => ({ payloadJson: "{}" }),
});

const SECRET_ENV_VARS: Readonly<Record<WebhookSecretSlot, { fileVar: string; inlineVar: string }>> =
  {
    bearerToken: {
      fileVar: "PI_ROAM_GITHUB_WEBHOOKS_TOKEN_FILE",
      inlineVar: "PI_ROAM_GITHUB_WEBHOOKS_TOKEN",
    },
    webhookSecret: {
      fileVar: "PI_ROAM_GITHUB_WEBHOOKS_SECRET_FILE",
      inlineVar: "PI_ROAM_GITHUB_WEBHOOKS_SECRET",
    },
  };

/** Reads a declarative secret from env (`*_FILE` preferred, inline fallback). */
export function readEnvWebhookSecret(slot: WebhookSecretSlot): string | undefined {
  return readKitEnvSecret(SECRET_ENV_VARS[slot]);
}

function envDefaults(): { readonly enabled: boolean; readonly maxDeliveries: number } {
  return {
    enabled: parseEnvBool("PI_ROAM_GITHUB_WEBHOOKS_ENABLED", DEFAULT_WEBHOOK_SETTINGS.enabled),
    maxDeliveries: parseEnvIntRange(
      "PI_ROAM_GITHUB_WEBHOOKS_MAX_DELIVERIES",
      10,
      500,
      DEFAULT_WEBHOOK_SETTINGS.maxDeliveries,
    ),
  };
}

type StoredConfig = Static<typeof StoredConfigData>;

function resolveSettings(stored: StoredConfig): WebhookSettings {
  const defaults = envDefaults();
  return {
    enabled: stored.configured ? stored.enabled : defaults.enabled,
    ingestPath: INGEST_PATH,
    maxDeliveries: stored.configured ? stored.maxDeliveries : defaults.maxDeliveries,
    hasBearerToken:
      stored.bearerTokenRef !== null || readEnvWebhookSecret("bearerToken") !== undefined,
    hasWebhookSecret:
      stored.webhookSecretRef !== null || readEnvWebhookSecret("webhookSecret") !== undefined,
  };
}

function assertValidMaxDeliveries(value: number): void {
  if (!Number.isInteger(value) || value < 10 || value > 500) {
    throw invalid("args", `igouss.webhooks: invalid maxDeliveries ${String(value)}`, {
      message: messages.message("invalidMaxDeliveries"),
    });
  }
}

function matchesDeliveryFilter(
  entry: WebhookDeliverySummary,
  filter: {
    readonly event?: string;
    readonly repository?: string;
    readonly since?: number;
  },
): boolean {
  if (filter.event !== undefined && entry.event !== filter.event) {
    return false;
  }
  if (filter.repository !== undefined && entry.repository !== filter.repository) {
    return false;
  }
  return filter.since === undefined || entry.receivedAt >= filter.since;
}

/** Serves `WebhooksStore` on `host`. */
export function serveWebhooksStore(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(WebhooksStore, (_params, self) => {
    const configDoc = self.document(StoredConfigDoc);
    const indexDoc = self.document(DeliveryIndexDoc);
    const payloadDoc = self.document(DeliveryPayloadDoc);
    const received = self.events<WebhookDeliverySummary>();

    const settings = self.derive([configDoc], ([stored]) => resolveSettings(stored));
    const deliveries = self.derive([indexDoc], ([index]) => index.entries);
    const lastDeliveryAt = self.derive([indexDoc], ([index]) => {
      const first = index.entries[0];
      return first === undefined ? null : first.receivedAt;
    });

    return {
      settings,
      deliveries,
      lastDeliveryAt,
      received,
      configure: async ({ thing, settings: change }, ctx) => {
        assertValidMaxDeliveries(change.maxDeliveries);
        const current = configDoc.value;
        const nextBearer = await applySecretUpdate(
          thing,
          current.bearerTokenRef,
          change.bearerToken,
          ctx,
        );
        const nextSecret = await applySecretUpdate(
          thing,
          current.webhookSecretRef,
          change.webhookSecret,
          ctx,
        );
        await configDoc.change((draft) => {
          draft.configured = true;
          draft.enabled = change.enabled;
          draft.maxDeliveries = change.maxDeliveries;
          if (nextBearer !== undefined) {
            draft.bearerTokenRef = nextBearer;
          }
          if (nextSecret !== undefined) {
            draft.webhookSecretRef = nextSecret;
          }
        }, ctx);
        return null;
      },
      applyPolicy: async ({ enabled, maxDeliveries }, ctx) => {
        assertValidMaxDeliveries(maxDeliveries);
        await configDoc.change((draft) => {
          draft.configured = true;
          draft.enabled = enabled;
          draft.maxDeliveries = maxDeliveries;
        }, ctx);
        return null;
      },
      secret: async ({ slot }, ctx) => {
        if (slot !== "bearerToken" && slot !== "webhookSecret") {
          return "";
        }
        const ref =
          slot === "bearerToken"
            ? configDoc.value.bearerTokenRef
            : configDoc.value.webhookSecretRef;
        if (ref !== null) {
          return await readVaultSecret(ref, ctx);
        }
        return readEnvWebhookSecret(slot) ?? "";
      },
      recordDelivery: async ({ summary, payloadJson }, ctx) => {
        const existing = indexDoc.value.entries.find(
          (entry) => entry.deliveryId === summary.deliveryId,
        );
        if (existing !== undefined) {
          return { duplicate: true, summary: existing };
        }
        await payloadDoc.change(
          summary.id,
          (draft) => {
            draft.payloadJson = payloadJson;
          },
          ctx,
        );
        const cap = resolveSettings(configDoc.value).maxDeliveries;
        const pruned: string[] = [];
        await indexDoc.change((draft) => {
          draft.entries.unshift(summary);
          while (draft.entries.length > cap) {
            const dropped = draft.entries.pop();
            if (dropped !== undefined) {
              pruned.push(dropped.id);
            }
          }
        }, ctx);
        for (const droppedId of pruned) {
          await payloadDoc.retire(droppedId, ctx);
        }
        received.emit(summary);
        return { duplicate: false, summary };
      },
      setOutcomes: async ({ id, outcomes }, ctx) => {
        await indexDoc.change((draft) => {
          const target = draft.entries.find((entry) => entry.id === id);
          if (target !== undefined) {
            target.outcomes = [...outcomes];
          }
        }, ctx);
        return null;
      },
      listDeliveries: ({ event, repository, since, first }) => {
        const limit = first ?? 50;
        const filter = { event, repository, since };
        return Promise.resolve(
          indexDoc.value.entries
            .filter((entry) => matchesDeliveryFilter(entry, filter))
            .slice(0, limit),
        );
      },
      getDelivery: async ({ id }, ctx) => {
        const summary = indexDoc.value.entries.find((entry) => entry.id === id);
        if (summary === undefined) {
          return null;
        }
        const payload = await payloadDoc.get(id, ctx);
        return {
          summary,
          payloadJson: payload?.payloadJson ?? "{}",
        };
      },
    };
  });
}
