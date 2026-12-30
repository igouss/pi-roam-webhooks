import { arr, bool, int, method, nul, obj, str, ThingId, union } from "@earendil-works/pi-roam/v1";
import { VaultTokenRef } from "@igouss/pi-roam-kit/contract";
import { SecretEntryMeta } from "igouss-secrets/contract";
import {
  SubscriberOutcome,
  WebhookDeliveryDetail,
  WebhookDeliverySummary,
  WebhookSourceSettingsChange,
} from "./contract.ts";
import { webhooksPlugin } from "./plugin.ts";

/** Persisted per-source configuration record stored in the singleton storage contract. */
export const StoredSourceRecord = obj({
  configured: bool(),
  publicSlug: str(),
  title: str(),
  enabled: bool(),
  maxDeliveries: int(),
  bearerTokenRef: union([VaultTokenRef, nul()]),
  signingSecretRef: union([VaultTokenRef, nul()]),
});

/** Persisted snapshot of all sources' configs and delivery lists (keyed by runtimeKey). */
export const StorageSnapshot = obj({
  configs: arr(obj({ key: str(), config: StoredSourceRecord })),
  deliveries: arr(obj({ key: str(), entries: arr(WebhookDeliverySummary) })),
  customSlugs: arr(obj({ thing: str(), slug: str() })),
});

/**
 * Singleton persistent storage contract backing all `WebhookSourceRuntime` instances
 * (Chord persisted documents live on singleton local contracts).
 */
export const WebhooksStorage = webhooksPlugin.local("storage", {
  version: 1,
  params: {},
  members: {
    snapshot: StorageSnapshot,
    secretStoreEntries: arr(SecretEntryMeta),
    isAdapterSlug: method(obj({ slug: str() }), bool()),
    registerCustomSlug: method(obj({ thing: ThingId, slug: str({ min: 2, max: 48 }) }), nul()),
    removeCustomSlug: method(obj({ thing: ThingId }), nul()),
    customThingForSlug: method(obj({ slug: str() }), str()),
    configure: method(
      obj({
        key: str(),
        thing: ThingId,
        title: str(),
        settings: WebhookSourceSettingsChange,
      }),
      nul(),
    ),
    applyPolicy: method(obj({ key: str(), enabled: bool(), maxDeliveries: int() }), nul()),
    setTitle: method(obj({ key: str(), title: str() }), nul()),
    secret: method(obj({ key: str(), slot: str() }), str()),
    recordDelivery: method(
      obj({
        key: str(),
        summary: WebhookDeliverySummary,
        payloadJson: str(),
        rawPayloadJson: str(),
      }),
      obj({ duplicate: bool(), summary: WebhookDeliverySummary }),
    ),
    setOutcomes: method(obj({ key: str(), id: str(), outcomes: arr(SubscriberOutcome) }), nul()),
    getDelivery: method(obj({ key: str(), id: str() }), union([WebhookDeliveryDetail, nul()])),
  },
});
