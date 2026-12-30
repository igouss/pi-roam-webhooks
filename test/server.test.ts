import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  contribute,
  BACKGROUND_CONTEXT as ctx,
  defineFacet,
  int,
  obj,
  plugin,
  type Static,
  str,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { Http, makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
  kindServer,
  owner as machineOwner,
  testServer,
  thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import {
  makeTestHttpRequest,
  stagePlugin,
  withEnv as withKitEnv,
} from "@igouss/pi-roam-kit/testing";
import {
  onAnyWebhookEvent,
  onWebhookEvent,
  parsedWebhookEvent,
  type TypedWebhookEvent,
  verifyHmacSha256,
  WebhookSourceRuntime,
  WebhookSources,
  WebhookSubscribers,
} from "../contract.server.ts";
import { CustomWebhookSource, defineWebhookEvent, ingestPathFor } from "../contract.ts";
import { webhooksPlugin } from "../plugin.ts";
import webhooksServer from "../server.ts";
import { authenticateSourceRequest, isValidSourceSlug } from "../verify.ts";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CLEARED_ENV = {
  PI_ROAM_WEBHOOKS_ALPHA_TOKEN: "",
  PI_ROAM_WEBHOOKS_ALPHA_SECRET: "",
  PI_ROAM_WEBHOOKS_BETA_TOKEN: "",
  PI_ROAM_WEBHOOKS_BETA_SECRET: "",
  PI_ROAM_WEBHOOKS_ALERTS_TOKEN: "",
  PI_ROAM_WEBHOOKS_ALERTS_SECRET: "",
} as const;

const InvoicePaidPayload = obj({
  invoiceId: str({ min: 1 }),
  amountCents: int({ min: 1 }),
  customer: str({ min: 1 }),
});
type InvoicePaidPayload = Static<typeof InvoicePaidPayload>;

const InvoicePaidEvent = defineWebhookEvent({
  id: "test.alpha.invoice_paid",
  source: "alpha",
  label: "Invoice Paid",
  schema: InvoicePaidPayload,
  describe: (p) => ({ subject: p.invoiceId, action: "paid", actor: p.customer }),
});

const DeployFinishedPayload = obj({
  environment: str({ min: 1 }),
  commit: str({ min: 1 }),
});
type DeployFinishedPayload = Static<typeof DeployFinishedPayload>;

const DeployFinishedEvent = defineWebhookEvent({
  id: "test.beta.deploy_finished",
  source: "beta",
  label: "Deploy Finished",
  schema: DeployFinishedPayload,
  describe: (p) => ({ subject: p.environment, action: "finished" }),
});

function signHmac(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

describe("verify helpers", () => {
  it("validates source slugs", () => {
    assert.equal(isValidSourceSlug("github"), true);
    assert.equal(isValidSourceSlug("my-source-1"), true);
    assert.equal(isValidSourceSlug("GitHub"), false);
    assert.equal(isValidSourceSlug("a"), false);
    assert.equal(isValidSourceSlug("../bad"), false);
  });

  it("authenticates Bearer and HMAC and fails closed when unconfigured", () => {
    const raw = Buffer.from('{"ok":true}', "utf8");
    assert.deepEqual(
      authenticateSourceRequest({
        rawBody: raw,
        headers: new Headers(),
        bearerToken: undefined,
        signingSecret: undefined,
      }),
      { kind: "unconfigured" },
    );
    assert.deepEqual(
      authenticateSourceRequest({
        rawBody: raw,
        headers: new Headers({ authorization: "Bearer tok-1" }),
        bearerToken: "tok-1",
        signingSecret: undefined,
      }),
      { kind: "ok", via: "bearer" },
    );
    assert.deepEqual(
      authenticateSourceRequest({
        rawBody: raw,
        headers: new Headers({ "x-signature-256": signHmac("sec-1", '{"ok":true}') }),
        bearerToken: undefined,
        signingSecret: "sec-1",
      }),
      { kind: "ok", via: "signature" },
    );
  });
});

describe("Multi-source typed webhook bus (kindServer)", () => {
  it("routes multiple sources independently, enforces schemas, isolates faults, and replays", async () => {
    await withKitEnv(
      {
        ...CLEARED_ENV,
        PI_ROAM_WEBHOOKS_ALPHA_TOKEN: "alpha-bearer",
        PI_ROAM_WEBHOOKS_BETA_SECRET: "beta-hmac-secret",
      },
      async () => {
        const paidEvents: TypedWebhookEvent<"alpha", InvoicePaidPayload>[] = [];
        const deployEvents: TypedWebhookEvent<"beta", DeployFinishedPayload>[] = [];
        const allAuditEvents: TypedWebhookEvent<string, unknown>[] = [];
        const acceptedByAdapter: string[] = [];
        let flakyFails = true;

        const sourcesPlugin = plugin("test.sources");
        const sourcesFacet = defineFacet((host) => {
          contribute(host, sourcesPlugin.id("adapters"), (self) => {
            self.contribute(WebhookSources, [
              {
                source: "alpha",
                title: "Alpha Billing",
                parse: ({ rawBody, headers }) => {
                  const text = new TextDecoder().decode(rawBody);
                  const parsed = JSON.parse(text) as InvoicePaidPayload;
                  if (headers.get("x-event") === "ping") {
                    return { kind: "ignored", reason: "ping" };
                  }
                  return parsedWebhookEvent(InvoicePaidEvent, {
                    deliveryId: headers.get("x-delivery") ?? "alpha-default",
                    payload: parsed,
                    rawPayloadJson: text,
                  });
                },
                onAccepted: (ev) => {
                  acceptedByAdapter.push(`${ev.source}:${ev.deliveryId}:${String(ev.replayed)}`);
                  return Promise.resolve();
                },
              },
              {
                source: "beta",
                title: "Beta Deploys",
                verify: ({ rawBody, headers, secret }) =>
                  verifyHmacSha256(rawBody, headers.get("x-beta-sig"), secret, "sha256="),
                parse: ({ rawBody, headers }) => {
                  const text = new TextDecoder().decode(rawBody);
                  return parsedWebhookEvent(DeployFinishedEvent, {
                    deliveryId: headers.get("x-delivery") ?? "beta-default",
                    payload: JSON.parse(text) as DeployFinishedPayload,
                    rawPayloadJson: text,
                  });
                },
              },
            ]);
          });
        });

        const consumerPlugin = plugin("test.consumers");
        const consumerFacet = defineFacet((host) => {
          contribute(host, consumerPlugin.id("subs"), (self) => {
            self.contribute(WebhookSubscribers, [
              onWebhookEvent(InvoicePaidEvent, {
                name: consumerPlugin.id("big-invoice"),
                match: (inv) => inv.amountCents >= 5000,
                handle: (ev) => {
                  paidEvents.push(ev);
                  return Promise.resolve();
                },
              }),
              onWebhookEvent(InvoicePaidEvent, {
                name: consumerPlugin.id("flaky-invoice"),
                handle: () =>
                  flakyFails ? Promise.reject(new Error("flaky failure")) : Promise.resolve(),
              }),
              onWebhookEvent(DeployFinishedEvent, {
                name: consumerPlugin.id("prod-deploy"),
                match: (d) => d.environment === "prod",
                handle: (ev) => {
                  deployEvents.push(ev);
                  return Promise.resolve();
                },
              }),
              onAnyWebhookEvent({
                name: consumerPlugin.id("audit-all"),
                handle: (ev) => {
                  allAuditEvents.push(ev);
                  return Promise.resolve();
                },
              }),
            ]);
          });
        });

        const server = await kindServer(
          { name: webhooksPlugin.name, root: PLUGIN_ROOT, server: webhooksServer },
          CustomWebhookSource,
          ctx,
          [
            { name: sourcesPlugin.name, facet: sourcesFacet },
            { name: consumerPlugin.name, facet: consumerFacet },
          ],
        );

        try {
          const sourcesReg = await server.host.registry(WebhookSources, ctx);
          await until(sourcesReg, (m) => m.has("alpha") && m.has("beta"), ctx);
          const httpReg = await server.host.registry(Http, ctx);

          const postSource = (source: string, headers: Record<string, string>, body: unknown) => {
            const path = ingestPathFor(source);
            const match = httpReg.value.route("POST", path);
            assert.ok(match !== undefined && match !== "bad_path");
            return server.host.root((callCtx) => {
              const req = makeTestHttpRequest({ method: "POST", path, headers, body });
              return match.handler(
                {
                  ...req,
                  params: { source },
                  headers: req.headers,
                  query: req.query,
                  json: (limit) => req.json(limit),
                  body: (limit) => req.body(limit),
                },
                callCtx,
              );
            }, ctx);
          };

          // Unknown source -> 404
          const missing = await postSource("unknown", {}, {});
          assert.equal(missing.kind, "json");
          assert.equal(missing.status, 404);

          // Schema validation failure -> 400 (typed consumers never see bad data)
          const badSchema = await postSource(
            "alpha",
            { authorization: "Bearer alpha-bearer", "x-delivery": "bad-1" },
            { invoiceId: "inv_bad", amountCents: -10, customer: "alice" },
          );
          assert.equal(badSchema.kind, "json");
          assert.equal(badSchema.status, 400);

          // Valid alpha event -> hits big-invoice, flaky-invoice, audit-all (NOT prod-deploy)
          const alphaRes = await postSource(
            "alpha",
            { authorization: "Bearer alpha-bearer", "x-delivery": "inv-1" },
            { invoiceId: "inv_99", amountCents: 9900, customer: "acme" },
          );
          assert.equal(alphaRes.kind, "json");
          assert.equal(alphaRes.status, 202);
          const alphaBody = alphaRes.value as { id: string; matchedSubscribers: number };
          assert.equal(alphaBody.matchedSubscribers, 3);

          const alphaRuntime = await server.host.get(
            WebhookSourceRuntime,
            { source: "alpha" },
            ctx,
          );
          await until(
            alphaRuntime.deliveries,
            (list) => list.length === 1 && (list[0]?.outcomes.length ?? 0) === 3,
            ctx,
          );
          assert.equal(paidEvents.length, 1);
          assert.equal(paidEvents[0]?.payload.invoiceId, "inv_99");
          assert.equal(paidEvents[0]?.payload.amountCents, 9900);
          assert.equal(deployEvents.length, 0);
          assert.deepEqual(acceptedByAdapter, ["alpha:inv-1:false"]);

          // Valid beta event via custom HMAC header -> hits prod-deploy + audit-all only
          const betaPayload = { environment: "prod", commit: "abc123" };
          const betaRes = await postSource(
            "beta",
            {
              "x-beta-sig": signHmac("beta-hmac-secret", JSON.stringify(betaPayload)),
              "x-delivery": "dep-1",
            },
            betaPayload,
          );
          assert.equal(betaRes.kind, "json");
          assert.equal(betaRes.status, 202);

          const betaRuntime = await server.host.get(WebhookSourceRuntime, { source: "beta" }, ctx);
          await until(
            betaRuntime.deliveries,
            (list) => list.length === 1 && (list[0]?.outcomes.length ?? 0) === 2,
            ctx,
          );
          assert.equal(deployEvents.length, 1);
          assert.equal(deployEvents[0]?.payload.commit, "abc123");
          assert.equal(allAuditEvents.length, 2);

          // Replay alpha event once flaky subscriber recovers
          flakyFails = false;
          const replayed = await alphaRuntime.replay({ id: alphaBody.id }, ctx);
          assert.equal(replayed.matchedSubscribers, 3);
          assert.equal(
            replayed.outcomes.every((o) => o.ok),
            true,
          );
          assert.deepEqual(acceptedByAdapter, ["alpha:inv-1:false", "alpha:inv-1:true"]);
        } finally {
          await server.close();
        }
      },
    );
  });
});

describe("CustomWebhookSource live HTTP and Pi Secrets vault (testServer)", () => {
  it("creates an ad-hoc source, stores vault Bearer token, and accepts cross-site POST", async () => {
    await withKitEnv(CLEARED_ENV, async () => {
      const staged = await stagePlugin({
        root: PLUGIN_ROOT,
        prefix: "pi-roam-webhooks-",
      });
      const realServer = await testServer({ plugins: [staged.dir] }, ctx);
      try {
        const store = await thingsStore(realServer.host, ctx);
        const vaultOne = await realServer.host.get(OneThing, { kind: FileVaultKind.name }, ctx);
        await until(vaultOne.thing, (id) => id.length > 0, ctx);
        const ownerPrincipal = await machineOwner(realServer, ctx);

        await realServer.host.root(
          async (ownerCtx) => {
            const things = await ownerCtx.get(Things, {});
            const created = await makeThing(
              things,
              CustomWebhookSource,
              {
                workspace: store.pi,
                name: "Alerts",
                input: { slug: "alerts" },
                by: { kind: "person", person: ownerPrincipal.person },
              },
              ownerCtx,
            );
            const rawSource = await ownerCtx.get(CustomWebhookSource.contract, {
              workspace: store.pi,
              thing: created.thing,
            });
            const source = withTicks(rawSource, "manage");
            assert.ok(source !== undefined);
            await source.configure(
              {
                settings: {
                  enabled: true,
                  maxDeliveries: 50,
                  bearerToken: { kind: "set", value: "alerts-vault-tok" },
                },
              },
              ownerCtx,
            );
            await until(
              source.settings,
              (s) => s.hasBearerToken && s.source === "alerts",
              ownerCtx,
            );
          },
          ctx,
          { principal: ownerPrincipal },
        );

        const url = `http://127.0.0.1:${realServer.port}${ingestPathFor("alerts")}`;
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://alertmanager.example",
            authorization: "Bearer alerts-vault-tok",
            "x-event-type": "firing",
            "x-delivery-id": "alert-1",
          },
          body: JSON.stringify({ status: "firing", alert: "HighCPU" }),
        });
        assert.equal(res.status, 202);
        const json = (await res.json()) as { ok: boolean; source: string; deliveryId: string };
        assert.equal(json.ok, true);
        assert.equal(json.source, "alerts");
        assert.equal(json.deliveryId, "alert-1");
      } finally {
        await realServer.close(ctx);
        await staged.cleanup();
      }
    });
  });
});
