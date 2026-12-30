import {
  bool,
  type Ctx,
  contribute,
  defineFacet,
  int,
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
  type JsonObject,
  thingServer,
  uuidv7,
} from "@earendil-works/pi-roam/v1/server";
import { createPolicyValue, requireOwner } from "@igouss/pi-roam-kit/server/config";
import {
  type GitHubWebhookEvent,
  type GitHubWebhookHandler,
  GitHubWebhookHandlers,
  WebhooksStore,
} from "./contract.server.ts";
import {
  GitHubWebhooksInbox,
  type HandlerOutcome,
  INGEST_PATH,
  type RegisteredHandlerInfo,
  type WebhookDeliverySummary,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { webhooksPlugin } from "./plugin.ts";
import { serveWebhooksStore } from "./store.ts";
import {
  authenticateWebhookRequest,
  BodyTooLargeError,
  extractWebhookMeta,
  handlerMatchesEvent,
  MAX_WEBHOOK_BODY_BYTES,
  readBoundedBody,
} from "./verify.ts";

const NO_STORE = { "cache-control": "no-store" } as const;

const POLICY_FIELDS = {
  enabled: bool(),
  maxDeliveries: int({ min: 10, max: 500 }),
};

function registeredHandlerInfos(
  table: ReadonlyMap<string, TableItem<GitHubWebhookHandler>>,
): RegisteredHandlerInfo[] {
  const infos: RegisteredHandlerInfo[] = [];
  for (const item of table.values()) {
    infos.push({
      name: item.value.name,
      plugin: item.plugin,
      events: [...(item.value.events ?? [])],
      repositories: [...(item.value.repositories ?? [])],
    });
  }
  infos.sort((a, b) => a.name.localeCompare(b.name));
  return infos;
}

function matchingHandlers(
  table: ReadonlyMap<string, TableItem<GitHubWebhookHandler>>,
  event: string,
  repository: string,
): readonly GitHubWebhookHandler[] {
  const matched: GitHubWebhookHandler[] = [];
  for (const item of table.values()) {
    if (handlerMatchesEvent(item.value, event, repository)) {
      matched.push(item.value);
    }
  }
  return matched;
}

async function runHandlers(
  handlers: readonly GitHubWebhookHandler[],
  event: GitHubWebhookEvent,
  ctx: Ctx<PiRoamPrincipal>,
): Promise<HandlerOutcome[]> {
  if (handlers.length === 0) {
    return [];
  }
  const settled = await Promise.all(
    handlers.map(async (handler): Promise<HandlerOutcome> => {
      const started = Date.now();
      try {
        await handler.handle(event, ctx);
        return {
          handler: handler.name,
          ok: true,
          durationMs: Math.max(0, Date.now() - started),
          error: null,
        };
      } catch (error) {
        reportError(`igouss.webhooks: handler ${handler.name} failed`, error, ctx);
        const raw = error instanceof Error ? error.message : String(error);
        return {
          handler: handler.name,
          ok: false,
          durationMs: Math.max(0, Date.now() - started),
          error: raw.slice(0, 500),
        };
      }
    }),
  );
  return settled;
}

function parseJsonObject(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
    return null;
  } catch {
    return null;
  }
}

type JsonResponseBody = Extract<HttpResponse, { readonly kind: "json" }>["value"];

function jsonResponse(status: number, value: JsonResponseBody): HttpResponse {
  return { kind: "json", status, headers: NO_STORE, value };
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

function decodePayloadObject(
  rawBody: Uint8Array,
):
  | { readonly ok: true; readonly payloadText: string; readonly payload: JsonObject }
  | { readonly ok: false; readonly response: HttpResponse } {
  let payloadText: string;
  try {
    payloadText = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
  } catch {
    return { ok: false, response: jsonResponse(400, { ok: false, error: "invalid utf-8" }) };
  }
  const payload = parseJsonObject(payloadText);
  if (payload === null) {
    return {
      ok: false,
      response: jsonResponse(400, { ok: false, error: "expected json object payload" }),
    };
  }
  return { ok: true, payloadText, payload };
}

function dispatchInBackground(
  liveCtx: Promise<Ctx<PiRoamPrincipal>>,
  handlers: readonly GitHubWebhookHandler[],
  event: GitHubWebhookEvent,
  recordOutcomes: (outcomes: HandlerOutcome[], bgCtx: Ctx<PiRoamPrincipal>) => Promise<null>,
): void {
  const pending = liveCtx
    .then(async (bgCtx) => {
      if (bgCtx.abortSignal?.aborted) {
        return;
      }
      const outcomes = await runHandlers(handlers, event, bgCtx);
      await recordOutcomes(outcomes, bgCtx);
    })
    .catch((error: unknown) => reportError("igouss.webhooks: failed to record outcomes", error));
  pending.finally(() => undefined);
}

async function checkIngestAuth(
  rawBody: Uint8Array,
  headers: Headers,
  readSecret: (slot: "bearerToken" | "webhookSecret") => Promise<string>,
): Promise<HttpResponse | null> {
  const [bearerToken, webhookSecret] = await Promise.all([
    readSecret("bearerToken"),
    readSecret("webhookSecret"),
  ]);
  const auth = authenticateWebhookRequest({
    rawBody,
    authorization: headers.get("authorization"),
    signature256: headers.get("x-hub-signature-256"),
    bearerToken: bearerToken.length > 0 ? bearerToken : undefined,
    webhookSecret: webhookSecret.length > 0 ? webhookSecret : undefined,
  });
  if (auth.kind === "unconfigured") {
    return jsonResponse(503, { ok: false, error: "webhooks authentication not configured" });
  }
  if (auth.kind === "unauthorized") {
    return jsonResponse(401, { ok: false, error: "unauthorized" });
  }
  return null;
}

function isPingEvent(headers: Headers): boolean {
  const eventHeader =
    headers.get("x-github-event")?.trim() || headers.get("x-hook-gate-event")?.trim() || "";
  return eventHeader === "ping";
}

async function handleIngest(params: {
  readonly liveCtx: Promise<Ctx<PiRoamPrincipal>>;
  readonly request: {
    readonly headers: Headers;
    body(limit?: number): AsyncIterable<Uint8Array>;
  };
  readonly enabled: boolean;
  readonly readSecret: (slot: "bearerToken" | "webhookSecret") => Promise<string>;
  readonly recordDelivery: (
    summary: WebhookDeliverySummary,
    payloadJson: string,
  ) => Promise<{ readonly duplicate: boolean; readonly summary: WebhookDeliverySummary }>;
  readonly setOutcomes: (
    id: string,
    outcomes: HandlerOutcome[],
    bgCtx: Ctx<PiRoamPrincipal>,
  ) => Promise<null>;
  readonly handlersTable: ReadonlyMap<string, TableItem<GitHubWebhookHandler>>;
}): Promise<HttpResponse> {
  if (!params.enabled) {
    return jsonResponse(503, { ok: false, error: "disabled" });
  }
  const bodyResult = await readIngestBody(params.request);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }
  const authError = await checkIngestAuth(
    bodyResult.rawBody,
    params.request.headers,
    params.readSecret,
  );
  if (authError !== null) {
    return authError;
  }
  if (isPingEvent(params.request.headers)) {
    return jsonResponse(200, { ok: true, pong: true });
  }
  const decoded = decodePayloadObject(bodyResult.rawBody);
  if (!decoded.ok) {
    return decoded.response;
  }

  const meta = extractWebhookMeta(params.request.headers, bodyResult.rawBody, decoded.payload);
  const id = uuidv7();
  const receivedAt = Date.now();
  const summary: WebhookDeliverySummary = {
    id,
    deliveryId: meta.deliveryId,
    event: meta.event,
    action: meta.action,
    repository: meta.repository,
    ref: meta.ref,
    sender: meta.sender,
    receivedAt,
    outcomes: [],
  };

  const recorded = await params.recordDelivery(summary, decoded.payloadText);
  if (recorded.duplicate) {
    return jsonResponse(200, {
      ok: true,
      duplicate: true,
      id: recorded.summary.id,
      deliveryId: recorded.summary.deliveryId,
    });
  }

  const matched = matchingHandlers(params.handlersTable, meta.event, meta.repository);
  if (matched.length > 0) {
    dispatchInBackground(
      params.liveCtx,
      matched,
      {
        id,
        deliveryId: meta.deliveryId,
        event: meta.event,
        action: meta.action,
        repository: meta.repository,
        ref: meta.ref,
        sender: meta.sender,
        receivedAt,
        replayed: false,
        payload: decoded.payload,
      },
      (outcomes, bgCtx) => params.setOutcomes(id, outcomes, bgCtx),
    );
  }

  return jsonResponse(202, {
    ok: true,
    id,
    deliveryId: meta.deliveryId,
    event: meta.event,
    repository: meta.repository,
    matchedHandlers: matched.length,
  });
}

export default defineFacet((host) => {
  host.serve(GitHubWebhookHandlers, {
    compose: (table, { report }) =>
      keyedEntries(
        table,
        (handlers) => Object.fromEntries(handlers.map((one) => [one.name, one])),
        report,
      ),
  });

  serveWebhooksStore(host);

  thingServer(host, GitHubWebhooksInbox, {
    implement: ({ thing, caller, self }) => {
      const store = self.get(WebhooksStore, {});
      const registry = self.registry(GitHubWebhookHandlers);
      const handlers = self.derive([registry], ([table]) => registeredHandlerInfos(table));
      const person = caller.kind === "person" ? caller.person : undefined;

      return {
        settings: () => store.settings,
        handlers: () => handlers,
        deliveries: () => store.deliveries,
        lastDeliveryAt: () => store.lastDeliveryAt,
        received: () => store.received,
        configure: async ({ settings }, ctx) => {
          await requireOwner(person, "igouss.webhooks", messages.message("ownerOnly"), ctx);
          return store.configure({ thing, settings }, ctx);
        },
        listDeliveries: async (args, ctx) => store.listDeliveries(args, ctx),
        getDelivery: async ({ id }, ctx) => {
          const detail = await store.getDelivery({ id }, ctx);
          if (detail === null) {
            throw invalid("args", `igouss.webhooks: delivery ${id} not found`, {
              message: messages.message("deliveryNotFound", id),
            });
          }
          return detail;
        },
        replay: async ({ id }, ctx) => {
          const detail = await store.getDelivery({ id }, ctx);
          if (detail === null) {
            throw invalid("args", `igouss.webhooks: delivery ${id} not found`, {
              message: messages.message("deliveryNotFound", id),
            });
          }
          const payload = parseJsonObject(detail.payloadJson) ?? {};
          const matched = matchingHandlers(
            registry.value,
            detail.summary.event,
            detail.summary.repository,
          );
          const event: GitHubWebhookEvent = {
            id: detail.summary.id,
            deliveryId: detail.summary.deliveryId,
            event: detail.summary.event,
            action: detail.summary.action,
            repository: detail.summary.repository,
            ref: detail.summary.ref,
            sender: detail.summary.sender,
            receivedAt: detail.summary.receivedAt,
            replayed: true,
            payload,
          };
          const outcomes = await runHandlers(matched, event, ctx);
          await store.setOutcomes({ id: detail.summary.id, outcomes }, ctx);
          return {
            id: detail.summary.id,
            matchedHandlers: matched.length,
            outcomes,
          };
        },
      };
    },
    policy: {
      value: createPolicyValue({
        fields: POLICY_FIELDS,
        read: async (_thing, ctx) => {
          const current = (await ctx.get(WebhooksStore, {})).settings.value;
          return {
            enabled: current.enabled,
            maxDeliveries: current.maxDeliveries,
          };
        },
        apply: async (_thing, values, ctx) => {
          const store = await ctx.get(WebhooksStore, {});
          const current = store.settings.value;
          await store.applyPolicy(
            {
              enabled: values.enabled ?? current.enabled,
              maxDeliveries: values.maxDeliveries ?? current.maxDeliveries,
            },
            ctx,
          );
        },
      }),
      lock: { withholds: [] },
    },
  });

  contribute(host, webhooksPlugin.id("http-ingest"), (self) => {
    const store = self.get(WebhooksStore, {});
    const registry = self.registry(GitHubWebhookHandlers);
    const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
    self.onLive(async (liveCtx) => {
      live.resolve(liveCtx);
      await untilAborted(liveCtx);
    });

    self.contribute(Http, {
      routes: {
        [`POST ${INGEST_PATH}`]: {
          crossSite: true,
          handler: (request, ctx): Promise<HttpResponse> =>
            handleIngest({
              liveCtx: live.promise,
              request,
              enabled: store.settings.value.enabled,
              readSecret: (slot) => store.secret({ slot }, ctx),
              recordDelivery: (summary, payloadJson) =>
                store.recordDelivery({ summary, payloadJson }, ctx),
              setOutcomes: (id, outcomes, bgCtx) => store.setOutcomes({ id, outcomes }, bgCtx),
              handlersTable: registry.value,
            }),
        },
      },
    });
  });
});
