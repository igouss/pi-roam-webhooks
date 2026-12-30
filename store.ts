import {
  arr,
  type Ctx,
  type FacetHost,
  invalid,
  obj,
  type PiRoamPrincipal,
  reportError,
  type Static,
  str,
  type TableItem,
  untilAborted,
} from "@earendil-works/pi-roam/v1";
import { ThingKinds } from "@earendil-works/pi-roam/v1/server";
import { applySecretUpdate, readVaultSecret } from "@igouss/pi-roam-kit/server/config";
import { SecretEntryMeta } from "igouss-secrets/contract";
import {
  type TypedWebhookEvent,
  type WebhookSourceAdapter,
  WebhookSourceRuntime,
  WebhookSources,
  WebhookSubscribers,
  type WebhookSubscription,
} from "./contract.server.ts";
import {
  ingestPathFor,
  type SubscriberOutcome,
  type WebhookDeliverySummary,
  type WebhookSourceSettings,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { StorageSnapshot, type StoredSourceRecord, WebhooksStorage } from "./own.server.ts";
import { webhooksPlugin } from "./plugin.ts";
import {
  envSourceDefaults,
  hasStoreSecret,
  readEnvSourceSecret,
  readSecretFromStore,
  SecretStore,
  SecretStoreThing,
} from "./secret-bridge.ts";

type StoredSourceConfig = Static<typeof StoredSourceRecord>;
type Snapshot = Static<typeof StorageSnapshot>;

const DEFAULT_STORED_CONFIG: StoredSourceConfig = {
  configured: false,
  publicSlug: "",
  title: "",
  enabled: true,
  maxDeliveries: 100,
  bearerTokenRef: null,
  signingSecretRef: null,
};

const StorageDoc = webhooksPlugin.document("storage-state", {
  schema: StorageSnapshot,
  version: 1,
  persist: true,
  checkpointWhen: () => true,
  initial: (): Snapshot => ({
    configs: [],
    deliveries: [],
    customSlugs: [],
  }),
});

const DeliveryPayloadDoc = webhooksPlugin.document("source-payloads", {
  schema: obj({
    payloadJson: str(),
    rawPayloadJson: str(),
  }),
  version: 1,
  keyed: true,
  persist: true,
  checkpointWhen: () => true,
  initial: () => ({ payloadJson: "{}", rawPayloadJson: "{}" }),
});

const SecretStoreMirrorDoc = webhooksPlugin.document("secret-store-mirror", {
  schema: obj({ entries: arr(SecretEntryMeta) }),
  version: 1,
  persist: false,
  initial: () => ({ entries: [] as SecretEntryMeta[] }),
});

function configFor(snapshot: Snapshot, key: string): StoredSourceConfig {
  return snapshot.configs.find((entry) => entry.key === key)?.config ?? DEFAULT_STORED_CONFIG;
}

function deliveriesFor(snapshot: Snapshot, key: string): readonly WebhookDeliverySummary[] {
  return snapshot.deliveries.find((entry) => entry.key === key)?.entries ?? [];
}

function resolveSourceSettings(
  runtimeKey: string,
  adapterTitle: string | undefined,
  stored: StoredSourceConfig,
  storeEntries: readonly SecretEntryMeta[] = [],
): WebhookSourceSettings {
  const publicSource = stored.publicSlug.length > 0 ? stored.publicSlug : runtimeKey;
  const defaults = envSourceDefaults(publicSource);
  return {
    source: publicSource,
    title: stored.title.length > 0 ? stored.title : (adapterTitle ?? publicSource),
    enabled: stored.configured ? stored.enabled : defaults.enabled,
    ingestPath: ingestPathFor(publicSource),
    maxDeliveries: stored.configured ? stored.maxDeliveries : defaults.maxDeliveries,
    hasBearerToken:
      stored.bearerTokenRef !== null ||
      hasStoreSecret(storeEntries, publicSource, "bearerToken") ||
      readEnvSourceSecret(publicSource, "bearerToken") !== undefined,
    hasSigningSecret:
      stored.signingSecretRef !== null ||
      hasStoreSecret(storeEntries, publicSource, "signingSecret") ||
      readEnvSourceSecret(publicSource, "signingSecret") !== undefined,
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
    readonly eventId?: string;
    readonly subject?: string;
    readonly since?: number;
  },
): boolean {
  if (filter.eventId !== undefined && entry.eventId !== filter.eventId) {
    return false;
  }
  if (filter.subject !== undefined && entry.subject !== filter.subject) {
    return false;
  }
  return filter.since === undefined || entry.receivedAt >= filter.since;
}

/** Runs all matching `WebhookSubscribers` with isolated error handling and timing telemetry. */
export function runSubscribers(
  subscribers: readonly WebhookSubscription[],
  event: TypedWebhookEvent<string, unknown>,
  ctx: Ctx<PiRoamPrincipal>,
): Promise<SubscriberOutcome[]> {
  if (subscribers.length === 0) {
    return Promise.resolve([]);
  }
  return Promise.all(
    subscribers.map(async (sub): Promise<SubscriberOutcome> => {
      const started = Date.now();
      try {
        await sub.handle(event, ctx);
        return {
          subscriber: sub.name,
          ok: true,
          durationMs: Math.max(0, Date.now() - started),
          error: null,
        };
      } catch (error) {
        reportError(`igouss.webhooks: subscriber ${sub.name} failed`, error, ctx);
        const raw = error instanceof Error ? error.message : String(error);
        return {
          subscriber: sub.name,
          ok: false,
          durationMs: Math.max(0, Date.now() - started),
          error: raw.slice(0, 500),
        };
      }
    }),
  );
}

/** Returns all registered subscribers matching `event`. */
export function matchingSubscribers(
  table: ReadonlyMap<string, TableItem<WebhookSubscription>>,
  event: TypedWebhookEvent<string, unknown>,
): readonly WebhookSubscription[] {
  const matched: WebhookSubscription[] = [];
  for (const item of table.values()) {
    if (item.value.matches(event)) {
      matched.push(item.value);
    }
  }
  return matched;
}

function adapterOf(
  table: ReadonlyMap<string, TableItem<WebhookSourceAdapter>>,
  source: string,
): WebhookSourceAdapter | undefined {
  return table.get(source)?.value;
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

function upsertConfigDraft(
  draft: Snapshot,
  key: string,
  mutate: (cfg: StoredSourceConfig) => void,
): void {
  const existing = draft.configs.find((entry) => entry.key === key);
  if (existing !== undefined) {
    mutate(existing.config);
    return;
  }
  const fresh: StoredSourceConfig = { ...DEFAULT_STORED_CONFIG };
  mutate(fresh);
  draft.configs.push({ key, config: fresh });
}

/** Serves singleton `WebhooksStorage` and per-source `WebhookSourceRuntime` on `host`. */
export function serveWebhookStorage(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(WebhooksStorage, (_params, self) => {
    const doc = self.document(StorageDoc);
    const payloadDoc = self.document(DeliveryPayloadDoc);
    const mirrorDoc = self.document(SecretStoreMirrorDoc);
    const sourcesReg = self.registry(WebhookSources);
    const kindsReg = self.registry(ThingKinds);
    const snapshot = self.derive([doc], ([value]) => value);
    const secretStoreEntries = self.derive([mirrorDoc], ([value]) => value.entries);

    self.onLive(async (liveCtx) => {
      let storeHandle: { stop: () => Promise<unknown> } | undefined;
      const syncStoreEntries = async (next: readonly SecretEntryMeta[]) => {
        await mirrorDoc
          .change((draft) => {
            draft.entries = next.map((e) => ({ ...e }));
          }, liveCtx)
          .catch(() => {
            // Shutdown or context cancelled.
          });
      };
      const attach = async () => {
        const prev = storeHandle;
        storeHandle = undefined;
        await prev?.stop().catch(() => undefined);
        if (!kindsReg.value.has(SecretStoreThing.name)) {
          await syncStoreEntries([]);
          return;
        }
        try {
          const store = await liveCtx.get(SecretStore, {});
          await syncStoreEntries(store.entries.value);
          const nextHandle = await store.entries.watch(liveCtx);
          storeHandle = nextHandle;
          nextHandle.start(async (call) => {
            if (call.kind === "value") {
              await syncStoreEntries(call.value);
            }
          });
        } catch {
          await syncStoreEntries([]);
        }
      };
      await attach();
      const kindsHandle = await kindsReg.watch(liveCtx);
      kindsHandle.start(async (call) => {
        if (call.kind === "value") {
          await attach();
        }
      });
      try {
        await untilAborted(liveCtx);
      } finally {
        await kindsHandle.stop().catch(() => undefined);
        await storeHandle?.stop().catch(() => undefined);
      }
    });

    return {
      snapshot,
      secretStoreEntries,
      isAdapterSlug: ({ slug }) => Promise.resolve(sourcesReg.value.has(slug)),
      registerCustomSlug: async ({ thing, slug }, ctx) => {
        await doc.change((draft) => {
          const existing = draft.customSlugs.find((entry) => entry.thing === thing);
          if (existing === undefined) {
            draft.customSlugs.push({ thing, slug });
          } else {
            existing.slug = slug;
          }
        }, ctx);
        return null;
      },
      removeCustomSlug: async ({ thing }, ctx) => {
        await doc.change((draft) => {
          draft.customSlugs = draft.customSlugs.filter((entry) => entry.thing !== thing);
        }, ctx);
        return null;
      },
      customThingForSlug: ({ slug }) => {
        const found = doc.value.customSlugs.find((entry) => entry.slug === slug);
        return Promise.resolve(found?.thing ?? "");
      },
      configure: async ({ key, thing, title, settings: change }, ctx) => {
        assertValidMaxDeliveries(change.maxDeliveries);
        const current = configFor(doc.value, key);
        const nextBearer = await applySecretUpdate(
          thing,
          current.bearerTokenRef,
          change.bearerToken,
          ctx,
        );
        const nextSigning = await applySecretUpdate(
          thing,
          current.signingSecretRef,
          change.signingSecret,
          ctx,
        );
        await doc.change((draft) => {
          upsertConfigDraft(draft, key, (cfg) => {
            cfg.configured = true;
            if (title.length > 0) {
              cfg.title = title;
            }
            cfg.enabled = change.enabled;
            cfg.maxDeliveries = change.maxDeliveries;
            if (nextBearer !== undefined) {
              cfg.bearerTokenRef = nextBearer;
            }
            if (nextSigning !== undefined) {
              cfg.signingSecretRef = nextSigning;
            }
          });
        }, ctx);
        return null;
      },
      applyPolicy: async ({ key, enabled, maxDeliveries }, ctx) => {
        assertValidMaxDeliveries(maxDeliveries);
        await doc.change((draft) => {
          upsertConfigDraft(draft, key, (cfg) => {
            cfg.configured = true;
            cfg.enabled = enabled;
            cfg.maxDeliveries = maxDeliveries;
          });
        }, ctx);
        return null;
      },
      setTitle: async ({ key, title }, ctx) => {
        await doc.change((draft) => {
          upsertConfigDraft(draft, key, (cfg) => {
            cfg.title = title;
            if (cfg.publicSlug.length === 0) {
              cfg.publicSlug = title;
            }
          });
        }, ctx);
        return null;
      },
      secret: async ({ key, slot }, ctx) => {
        if (slot !== "bearerToken" && slot !== "signingSecret") {
          return "";
        }
        const cfg = configFor(doc.value, key);
        const ref = slot === "bearerToken" ? cfg.bearerTokenRef : cfg.signingSecretRef;
        if (ref !== null) {
          return await readVaultSecret(ref, ctx);
        }
        const publicSource = cfg.publicSlug.length > 0 ? cfg.publicSlug : key;
        const fromStore = await readSecretFromStore(
          kindsReg.value.has(SecretStoreThing.name),
          publicSource,
          slot,
          ctx,
        );
        return fromStore ?? readEnvSourceSecret(publicSource, slot) ?? "";
      },
      recordDelivery: async ({ key, summary, payloadJson, rawPayloadJson }, ctx) => {
        const existingList = deliveriesFor(doc.value, key);
        const existing = existingList.find((entry) => entry.deliveryId === summary.deliveryId);
        if (existing !== undefined) {
          return { duplicate: true, summary: existing };
        }
        await payloadDoc.change(
          summary.id,
          (draft) => {
            draft.payloadJson = payloadJson;
            draft.rawPayloadJson = rawPayloadJson;
          },
          ctx,
        );
        const cfg = configFor(doc.value, key);
        const cap = resolveSourceSettings(
          key,
          adapterOf(sourcesReg.value, key)?.title,
          cfg,
        ).maxDeliveries;
        const pruned: string[] = [];
        await doc.change((draft) => {
          const bucket = draft.deliveries.find((entry) => entry.key === key);
          if (bucket === undefined) {
            draft.deliveries.push({ key, entries: [summary] });
            return;
          }
          bucket.entries.unshift(summary);
          while (bucket.entries.length > cap) {
            const dropped = bucket.entries.pop();
            if (dropped !== undefined) {
              pruned.push(dropped.id);
            }
          }
        }, ctx);
        for (const droppedId of pruned) {
          await payloadDoc.retire(droppedId, ctx);
        }
        return { duplicate: false, summary };
      },
      setOutcomes: async ({ key, id, outcomes }, ctx) => {
        await doc.change((draft) => {
          const bucket = draft.deliveries.find((entry) => entry.key === key);
          const target = bucket?.entries.find((entry) => entry.id === id);
          if (target !== undefined) {
            target.outcomes = [...outcomes];
          }
        }, ctx);
        return null;
      },
      getDelivery: async ({ key, id }, ctx) => {
        const summary = deliveriesFor(doc.value, key).find((entry) => entry.id === id);
        if (summary === undefined) {
          return null;
        }
        const payload = await payloadDoc.get(id, ctx);
        return {
          summary,
          payloadJson: payload?.payloadJson ?? "{}",
          rawPayloadJson: payload?.rawPayloadJson ?? "{}",
        };
      },
    };
  });

  host.serve(WebhookSourceRuntime, ({ source: key }, self) => {
    const storage = self.get(WebhooksStorage, {});
    const sourcesReg = self.registry(WebhookSources);
    const subsReg = self.registry(WebhookSubscribers);
    const received = self.events<WebhookDeliverySummary>();

    const settings = self.derive(
      [storage.snapshot, storage.secretStoreEntries, sourcesReg],
      ([snap, storeEntries, sources]) =>
        resolveSourceSettings(
          key,
          adapterOf(sources, key)?.title,
          configFor(snap, key),
          storeEntries,
        ),
    );
    const deliveries = self.derive([storage.snapshot], ([snap]) => [...deliveriesFor(snap, key)]);
    const lastDeliveryAt = self.derive([deliveries], ([entries]) => {
      const first = entries[0];
      return first === undefined ? null : first.receivedAt;
    });

    return {
      settings,
      deliveries,
      lastDeliveryAt,
      received,
      configure: ({ thing, title, settings: change }, ctx) =>
        storage.configure({ key, thing, title, settings: change }, ctx),
      applyPolicy: ({ enabled, maxDeliveries }, ctx) =>
        storage.applyPolicy({ key, enabled, maxDeliveries }, ctx),
      setTitle: ({ title }, ctx) => storage.setTitle({ key, title }, ctx),
      secret: ({ slot }, ctx) => storage.secret({ key, slot }, ctx),
      recordDelivery: async ({ summary, payloadJson, rawPayloadJson }, ctx) => {
        const result = await storage.recordDelivery(
          { key, summary, payloadJson, rawPayloadJson },
          ctx,
        );
        if (!result.duplicate) {
          received.emit(result.summary);
        }
        return result;
      },
      setOutcomes: ({ id, outcomes }, ctx) => storage.setOutcomes({ key, id, outcomes }, ctx),
      listDeliveries: ({ eventId, subject, since, first }) => {
        const limit = first ?? 50;
        const filter = { eventId, subject, since };
        return Promise.resolve(
          deliveriesFor(storage.snapshot.value, key)
            .filter((entry) => matchesDeliveryFilter(entry, filter))
            .slice(0, limit),
        );
      },
      getDelivery: ({ id }, ctx) => storage.getDelivery({ key, id }, ctx),
      replay: async ({ id }, ctx) => {
        const detail = await storage.getDelivery({ key, id }, ctx);
        if (detail === null) {
          throw invalid("args", `igouss.webhooks: delivery ${id} not found`, {
            message: messages.message("deliveryNotFound", id),
          });
        }
        const { summary } = detail;
        const eventObj: TypedWebhookEvent<string, unknown> = {
          id: summary.id,
          deliveryId: summary.deliveryId,
          source: summary.source,
          eventId: summary.eventId,
          eventLabel: summary.eventLabel,
          receivedAt: summary.receivedAt,
          replayed: true,
          payload: parseJsonSafe(detail.payloadJson),
        };
        const adapter = adapterOf(sourcesReg.value, summary.source);
        if (adapter?.onAccepted !== undefined) {
          await adapter.onAccepted(eventObj, ctx);
        }
        const matched = matchingSubscribers(subsReg.value, eventObj);
        const outcomes = await runSubscribers(matched, eventObj, ctx);
        await storage.setOutcomes({ key, id, outcomes }, ctx);
        return {
          id: summary.id,
          matchedSubscribers: matched.length,
          outcomes,
        };
      },
    };
  });
}
