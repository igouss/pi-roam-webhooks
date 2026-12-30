import { createHash } from "node:crypto";
import {
  type Ctx,
  contribute,
  defineFacet,
  invalid,
  keyedEntries,
  type PiRoamPrincipal,
  reportError,
  type TableItem,
  untilAborted,
} from "@earendil-works/pi-roam/v1";
import {
  Http,
  type HttpResponse,
  thingInterface,
  thingServer,
  uuidv7,
} from "@earendil-works/pi-roam/v1/server";
import { requireOwner } from "@igouss/pi-roam-kit/server/config";
import {
  type ParseWebhookResult,
  parsedWebhookEvent,
  type TypedWebhookEvent,
  type WebhookSourceAdapter,
  WebhookSourceRuntime,
  WebhookSources,
  WebhookSubscribers,
  type WebhookSubscription,
} from "./contract.server.ts";
import {
  CustomWebhookEvent,
  CustomWebhookSource,
  type RegisteredSubscriberInfo,
  type SubscriberOutcome,
  type WebhookDeliverySummary,
  WebhookSource,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { WebhooksStorage } from "./own.server.ts";
import { INGEST_ROUTE, webhooksPlugin } from "./plugin.ts";
import { matchingSubscribers, runSubscribers, serveWebhookStorage } from "./store.ts";
import {
  authenticateSourceRequest,
  BodyTooLargeError,
  isValidSourceSlug,
  MAX_WEBHOOK_BODY_BYTES,
  readBoundedBody,
} from "./verify.ts";

const NO_STORE = { "cache-control": "no-store" } as const;

type JsonResponseBody = Extract<HttpResponse, { readonly kind: "json" }>["value"];

function jsonResponse(status: number, value: JsonResponseBody): HttpResponse {
  return { kind: "json", status, headers: NO_STORE, value };
}

function subscribersForSource(
  table: ReadonlyMap<string, TableItem<WebhookSubscription>>,
  source: string,
): RegisteredSubscriberInfo[] {
  const infos: RegisteredSubscriberInfo[] = [];
  for (const item of table.values()) {
    if (item.value.source !== null && item.value.source !== source) {
      continue;
    }
    infos.push({
      name: item.value.name,
      plugin: item.plugin,
      eventId: item.value.eventId,
      eventLabel: item.value.eventLabel,
    });
  }
  infos.sort((a, b) => a.name.localeCompare(b.name));
  return infos;
}

function createCustomAdapter(slug: string): WebhookSourceAdapter {
  return {
    source: slug,
    title: slug,
    parse: ({ rawBody, headers }): ParseWebhookResult => {
      let rawText: string;
      try {
        rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
      } catch {
        return { kind: "invalid", reason: "invalid utf-8 body" };
      }
      const deliveryId =
        headers.get("idempotency-key")?.trim() ||
        headers.get("x-delivery-id")?.trim() ||
        headers.get("x-webhook-id")?.trim() ||
        createHash("sha256").update(rawBody).digest("hex");
      const eventType =
        headers.get("x-event-type")?.trim() || headers.get("x-hook-gate-event")?.trim() || "event";
      return parsedWebhookEvent(CustomWebhookEvent, {
        deliveryId,
        payload: { source: slug, eventType, bodyJson: rawText },
        rawPayloadJson: rawText,
      });
    },
  };
}

async function readIngestBody(request: {
  body(limit?: number): AsyncIterable<Uint8Array>;
}): Promise<
  | { readonly ok: true; readonly rawBody: Uint8Array }
  | { readonly ok: false; readonly response: HttpResponse }
> {
  try {
    const rawBody = await readBoundedBody(
      request.body(MAX_WEBHOOK_BODY_BYTES),
      MAX_WEBHOOK_BODY_BYTES,
    );
    return { ok: true, rawBody };
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return { ok: false, response: jsonResponse(413, { ok: false, error: "payload too large" }) };
    }
    return { ok: false, response: jsonResponse(400, { ok: false, error: "invalid body" }) };
  }
}

function dispatchInBackground(
  liveCtx: Promise<Ctx<PiRoamPrincipal>>,
  subscribers: readonly WebhookSubscription[],
  event: TypedWebhookEvent<string, unknown>,
  onAccepted: WebhookSourceAdapter["onAccepted"],
  recordOutcomes: (outcomes: SubscriberOutcome[], bgCtx: Ctx<PiRoamPrincipal>) => Promise<null>,
): void {
  const pending = liveCtx
    .then(async (bgCtx) => {
      if (bgCtx.abortSignal?.aborted) {
        return;
      }
      if (onAccepted !== undefined) {
        try {
          await onAccepted(event, bgCtx);
        } catch (error) {
          reportError(`igouss.webhooks: source ${event.source} onAccepted failed`, error, bgCtx);
        }
      }
      if (subscribers.length > 0) {
        const outcomes = await runSubscribers(subscribers, event, bgCtx);
        await recordOutcomes(outcomes, bgCtx);
      }
    })
    .catch((error: unknown) => reportError("igouss.webhooks: background dispatch failed", error));
  pending.finally(() => undefined);
}

async function verifySourceAccess(params: {
  readonly rawBody: Uint8Array;
  readonly headers: Headers;
  readonly adapter: WebhookSourceAdapter;
  readonly readSecret: (slot: "bearerToken" | "signingSecret") => Promise<string>;
}): Promise<HttpResponse | null> {
  const [bearerToken, signingSecret] = await Promise.all([
    params.readSecret("bearerToken"),
    params.readSecret("signingSecret"),
  ]);
  const auth = authenticateSourceRequest({
    rawBody: params.rawBody,
    headers: params.headers,
    bearerToken: bearerToken.length > 0 ? bearerToken : undefined,
    signingSecret: signingSecret.length > 0 ? signingSecret : undefined,
    verifySignature: params.adapter.verify,
  });
  if (auth.kind === "unconfigured") {
    return jsonResponse(503, {
      ok: false,
      error: `webhooks authentication not configured for source ${params.adapter.source}`,
    });
  }
  if (auth.kind === "unauthorized") {
    return jsonResponse(401, { ok: false, error: "unauthorized" });
  }
  return null;
}

async function handleSourceIngest(params: {
  readonly source: string;
  readonly runtimeKey: string;
  readonly adapter: WebhookSourceAdapter;
  readonly liveCtx: Promise<Ctx<PiRoamPrincipal>>;
  readonly request: {
    readonly headers: Headers;
    body(limit?: number): AsyncIterable<Uint8Array>;
  };
  readonly ctx: Ctx;
  readonly subscribersTable: ReadonlyMap<string, TableItem<WebhookSubscription>>;
}): Promise<HttpResponse> {
  const runtime = await params.ctx.get(WebhookSourceRuntime, { source: params.runtimeKey });
  if (!runtime.settings.value.enabled) {
    return jsonResponse(503, { ok: false, error: "source disabled" });
  }

  const bodyResult = await readIngestBody(params.request);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const authError = await verifySourceAccess({
    rawBody: bodyResult.rawBody,
    headers: params.request.headers,
    adapter: params.adapter,
    readSecret: (slot) => runtime.secret({ slot }, params.ctx),
  });
  if (authError !== null) {
    return authError;
  }

  const parsed = params.adapter.parse({
    rawBody: bodyResult.rawBody,
    headers: params.request.headers,
  });
  if (parsed.kind === "ignored") {
    return jsonResponse(200, { ok: true, ignored: parsed.reason });
  }
  if (parsed.kind === "invalid") {
    return jsonResponse(400, { ok: false, error: parsed.reason });
  }

  const schemaError = parsed.validate();
  if (schemaError !== undefined) {
    return jsonResponse(400, {
      ok: false,
      error: `schema validation failed for ${parsed.eventId}: ${schemaError}`,
    });
  }

  const id = uuidv7();
  const receivedAt = Date.now();
  const described = parsed.describe();
  const summary: WebhookDeliverySummary = {
    id,
    source: params.source,
    eventId: parsed.eventId,
    eventLabel: parsed.eventLabel,
    deliveryId: parsed.deliveryId,
    subject: described.subject,
    action: described.action ?? null,
    actor: described.actor ?? null,
    receivedAt,
    outcomes: [],
  };

  const recorded = await runtime.recordDelivery(
    {
      summary,
      payloadJson: JSON.stringify(parsed.payload),
      rawPayloadJson: parsed.rawPayloadJson,
    },
    params.ctx,
  );
  if (recorded.duplicate) {
    return jsonResponse(200, {
      ok: true,
      duplicate: true,
      id: recorded.summary.id,
      deliveryId: recorded.summary.deliveryId,
    });
  }

  const typedEvent: TypedWebhookEvent<string, unknown> = {
    id,
    deliveryId: parsed.deliveryId,
    source: params.source,
    eventId: parsed.eventId,
    eventLabel: parsed.eventLabel,
    receivedAt,
    replayed: false,
    payload: parsed.payload,
  };
  const matched = matchingSubscribers(params.subscribersTable, typedEvent);
  if (matched.length > 0 || params.adapter.onAccepted !== undefined) {
    dispatchInBackground(
      params.liveCtx,
      matched,
      typedEvent,
      params.adapter.onAccepted,
      async (outcomes, bgCtx) => {
        const bgRuntime = await bgCtx.get(WebhookSourceRuntime, { source: params.runtimeKey });
        return bgRuntime.setOutcomes({ id, outcomes }, bgCtx);
      },
    );
  }

  return jsonResponse(202, {
    ok: true,
    id,
    source: params.source,
    eventId: parsed.eventId,
    deliveryId: parsed.deliveryId,
    matchedSubscribers: matched.length,
  });
}

export default defineFacet((host) => {
  thingInterface(host, WebhookSource);

  host.serve(WebhookSources, {
    compose: (table, { report }) =>
      keyedEntries(
        table,
        (adapters) => Object.fromEntries(adapters.map((one) => [one.source, one])),
        report,
      ),
  });

  host.serve(WebhookSubscribers, {
    compose: (table, { report }) =>
      keyedEntries(table, (subs) => Object.fromEntries(subs.map((one) => [one.name, one])), report),
  });

  serveWebhookStorage(host);

  thingServer(host, CustomWebhookSource, {
    making: async ({ input, thing }, ctx) => {
      const slug = input.slug.trim().toLowerCase();
      if (!isValidSourceSlug(slug)) {
        throw invalid("args", `igouss.webhooks: invalid slug ${input.slug}`, {
          message: messages.message("invalidSlug", input.slug),
        });
      }
      const storage = await ctx.get(WebhooksStorage, {});
      const [isAdapter, existingThing] = await Promise.all([
        storage.isAdapterSlug({ slug }, ctx),
        storage.customThingForSlug({ slug }, ctx),
      ]);
      if (isAdapter || (existingThing.length > 0 && existingThing !== thing)) {
        throw invalid("args", `igouss.webhooks: source slug ${slug} already exists`, {
          message: messages.message("slugTaken", slug),
        });
      }
      await storage.registerCustomSlug({ thing, slug }, ctx);
      const runtime = await ctx.get(WebhookSourceRuntime, { source: thing });
      await runtime.setTitle({ title: slug }, ctx);
    },
    deleted: async (thing, ctx) => {
      const storage = await ctx.get(WebhooksStorage, {});
      await storage.removeCustomSlug({ thing }, ctx);
    },
    implement: ({ thing, caller, self }) => {
      const runtimeRef = self.get(WebhookSourceRuntime, { source: thing });
      const subsReg = self.registry(WebhookSubscribers);
      const person = caller.kind === "person" ? caller.person : undefined;
      const subscribers = self.derive([subsReg, runtimeRef.settings], ([table, settings]) =>
        subscribersForSource(table, settings.source),
      );

      return {
        settings: () => runtimeRef.settings,
        subscribers: () => subscribers,
        deliveries: () => runtimeRef.deliveries,
        lastDeliveryAt: () => runtimeRef.lastDeliveryAt,
        received: () => runtimeRef.received,
        configure: async ({ settings }, ctx) => {
          await requireOwner(person, "igouss.webhooks", messages.message("ownerOnly"), ctx);
          return runtimeRef.configure(
            { thing, title: runtimeRef.settings.value.title, settings },
            ctx,
          );
        },
        listDeliveries: async (args, ctx) => runtimeRef.listDeliveries(args, ctx),
        getDelivery: async ({ id }, ctx) => {
          const detail = await runtimeRef.getDelivery({ id }, ctx);
          if (detail === null) {
            throw invalid("args", `igouss.webhooks: delivery ${id} not found`, {
              message: messages.message("deliveryNotFound", id),
            });
          }
          return detail;
        },
        replay: async ({ id }, ctx) => runtimeRef.replay({ id }, ctx),
      };
    },
  });

  contribute(host, webhooksPlugin.id("http-ingest"), (self) => {
    const sourcesReg = self.registry(WebhookSources);
    const subsReg = self.registry(WebhookSubscribers);
    const storage = self.get(WebhooksStorage, {});
    const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
    self.onLive(async (liveCtx) => {
      live.resolve(liveCtx);
      await untilAborted(liveCtx);
    });

    self.contribute(Http, {
      routes: {
        [`POST ${INGEST_ROUTE}`]: {
          crossSite: true,
          handler: async (request, ctx): Promise<HttpResponse> => {
            const source = (request.params.source ?? "").trim().toLowerCase();
            if (!isValidSourceSlug(source)) {
              return jsonResponse(404, { ok: false, error: "unknown webhook source" });
            }
            const registeredAdapter = sourcesReg.value.get(source)?.value;
            let adapter: WebhookSourceAdapter | undefined = registeredAdapter;
            let runtimeKey = source;
            if (adapter === undefined) {
              const customThing = await storage.customThingForSlug({ slug: source }, ctx);
              if (customThing.length > 0) {
                adapter = createCustomAdapter(source);
                runtimeKey = customThing;
              }
            }
            if (adapter === undefined) {
              return jsonResponse(404, { ok: false, error: `unknown webhook source: ${source}` });
            }
            return handleSourceIngest({
              source,
              runtimeKey,
              adapter,
              liveCtx: live.promise,
              request,
              ctx,
              subscribersTable: subsReg.value,
            });
          },
        },
      },
    });
  });
});
