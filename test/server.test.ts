import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  contribute,
  BACKGROUND_CONTEXT as ctx,
  defineFacet,
  plugin,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { Http, OneThing } from "@earendil-works/pi-roam/v1/server";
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
import { type GitHubWebhookEvent, GitHubWebhookHandlers } from "../contract.server.ts";
import { GitHubWebhooksInbox, INGEST_PATH } from "../contract.ts";
import { webhooksPlugin } from "../plugin.ts";
import webhooksServer from "../server.ts";
import {
  authenticateWebhookRequest,
  handlerMatchesEvent,
  repositoryMatchesPattern,
} from "../verify.ts";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CLEARED_ENV = {
  PI_ROAM_GITHUB_WEBHOOKS_ENABLED: "",
  PI_ROAM_GITHUB_WEBHOOKS_MAX_DELIVERIES: "",
  PI_ROAM_GITHUB_WEBHOOKS_TOKEN: "",
  PI_ROAM_GITHUB_WEBHOOKS_TOKEN_FILE: "",
  PI_ROAM_GITHUB_WEBHOOKS_SECRET: "",
  PI_ROAM_GITHUB_WEBHOOKS_SECRET_FILE: "",
} as const;

function signGitHub(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

describe("verify helpers", () => {
  it("matches exact and wildcard repository patterns", () => {
    assert.equal(
      repositoryMatchesPattern("igouss/pi-roam-arbiter", "igouss/pi-roam-arbiter"),
      true,
    );
    assert.equal(repositoryMatchesPattern("igouss/pi-roam-arbiter", "igouss/*"), true);
    assert.equal(repositoryMatchesPattern("IGOUSS/PI-ROAM-ARBITER", "igouss/*"), true);
    assert.equal(repositoryMatchesPattern("other/repo", "igouss/*"), false);
    assert.equal(repositoryMatchesPattern("other/repo", "*"), true);
  });

  it("filters handlers by event and repository", () => {
    assert.equal(
      handlerMatchesEvent(
        { events: ["pull_request"], repositories: ["igouss/*"] },
        "pull_request",
        "igouss/demo",
      ),
      true,
    );
    assert.equal(
      handlerMatchesEvent(
        { events: ["pull_request"], repositories: ["igouss/*"] },
        "push",
        "igouss/demo",
      ),
      false,
    );
    assert.equal(
      handlerMatchesEvent({ events: [], repositories: [] }, "issues", "anyone/repo"),
      true,
    );
  });

  it("authenticates Bearer and GitHub HMAC and fails closed when unconfigured", () => {
    const raw = Buffer.from('{"ok":true}', "utf8");
    assert.deepEqual(
      authenticateWebhookRequest({
        rawBody: raw,
        authorization: null,
        signature256: null,
        bearerToken: undefined,
        webhookSecret: undefined,
      }),
      { kind: "unconfigured" },
    );
    assert.deepEqual(
      authenticateWebhookRequest({
        rawBody: raw,
        authorization: "Bearer secret-tok",
        signature256: null,
        bearerToken: "secret-tok",
        webhookSecret: undefined,
      }),
      { kind: "ok", via: "bearer" },
    );
    assert.deepEqual(
      authenticateWebhookRequest({
        rawBody: raw,
        authorization: null,
        signature256: signGitHub("gh-sec", '{"ok":true}'),
        bearerToken: undefined,
        webhookSecret: "gh-sec",
      }),
      { kind: "ok", via: "hmac" },
    );
    assert.deepEqual(
      authenticateWebhookRequest({
        rawBody: raw,
        authorization: "Bearer wrong",
        signature256: signGitHub("wrong", '{"ok":true}'),
        bearerToken: "secret-tok",
        webhookSecret: "gh-sec",
      }),
      { kind: "unauthorized" },
    );
  });
});

describe("GitHub Webhooks capability (kindServer)", () => {
  it("fans out to subscribed plugins, isolates failures, dedupes, and replays", async () => {
    await withKitEnv(
      {
        ...CLEARED_ENV,
        PI_ROAM_GITHUB_WEBHOOKS_TOKEN: "hook-gate-bearer-123",
        PI_ROAM_GITHUB_WEBHOOKS_SECRET: "direct-gh-secret-456",
      },
      async () => {
        const receivedByPrHandler: GitHubWebhookEvent[] = [];
        const receivedByAllHandler: GitHubWebhookEvent[] = [];
        let shouldThrow = true;

        const consumerPlugin = plugin("test.webhook-consumer");
        const consumerFacet = defineFacet((host) => {
          contribute(host, consumerPlugin.id("subs"), (self) => {
            self.contribute(GitHubWebhookHandlers, [
              {
                name: consumerPlugin.id("pr-only"),
                events: ["pull_request"],
                repositories: ["igouss/*"],
                handle: (event) => {
                  receivedByPrHandler.push(event);
                  return Promise.resolve();
                },
              },
              {
                name: consumerPlugin.id("all-events"),
                handle: (event) => {
                  receivedByAllHandler.push(event);
                  return Promise.resolve();
                },
              },
              {
                name: consumerPlugin.id("flaky"),
                events: ["pull_request"],
                handle: () =>
                  shouldThrow
                    ? Promise.reject(new Error("boom in flaky plugin"))
                    : Promise.resolve(),
              },
            ]);
          });
        });

        const server = await kindServer(
          { name: webhooksPlugin.name, root: PLUGIN_ROOT, server: webhooksServer },
          GitHubWebhooksInbox,
          ctx,
          [{ name: consumerPlugin.name, facet: consumerFacet }],
        );

        try {
          const seeded = await server.host.get(OneThing, { kind: GitHubWebhooksInbox.name }, ctx);
          const thingId = await until(seeded.thing, (v) => v.length > 0, ctx);
          const ownerPrincipal = await machineOwner(server, ctx);

          await server.holding(ownerPrincipal, server.pi, thingId, async (rawInbox, ownerCtx) => {
            const inbox = withTicks(rawInbox, "manage");
            assert.ok(inbox !== undefined, "owner must have manage tick");

            await until(inbox.handlers, (list) => list.length === 3, ownerCtx);
            assert.deepEqual(
              inbox.handlers.value.map((h) => h.name),
              [
                consumerPlugin.id("all-events"),
                consumerPlugin.id("flaky"),
                consumerPlugin.id("pr-only"),
              ],
            );

            const httpReg = await server.host.registry(Http, ownerCtx);
            const routeMatch = httpReg.value.route("POST", INGEST_PATH);
            assert.ok(routeMatch !== undefined && routeMatch !== "bad_path");
            assert.equal(routeMatch.crossSite, true);

            const postIngest = (headers: Record<string, string>, body: unknown) =>
              server.host.root(
                (callCtx) =>
                  routeMatch.handler(
                    makeTestHttpRequest({ method: "POST", path: INGEST_PATH, headers, body }),
                    callCtx,
                  ),
                ownerCtx,
              );

            // 1. Reject unauthorized request
            const unauth = await postIngest(
              { authorization: "Bearer wrong", "x-github-event": "push" },
              { repository: { full_name: "igouss/demo" } },
            );
            assert.equal(unauth.kind, "json");
            assert.equal(unauth.status, 401);

            // 2. Ping returns 200 without storing
            const ping = await postIngest(
              { authorization: "Bearer hook-gate-bearer-123", "x-github-event": "ping" },
              { zen: "keep it simple" },
            );
            assert.equal(ping.kind, "json");
            assert.equal(ping.status, 200);
            assert.equal(inbox.deliveries.value.length, 0);

            // 3. Deliver pull_request via Bearer auth
            const prPayload = {
              action: "opened",
              number: 42,
              repository: { full_name: "igouss/pi-roam-arbiter" },
              sender: { login: "igouss" },
            };
            const prRes = await postIngest(
              {
                authorization: "Bearer hook-gate-bearer-123",
                "x-github-event": "pull_request",
                "x-github-delivery": "gh-pr-42",
              },
              prPayload,
            );
            assert.equal(prRes.kind, "json");
            assert.equal(prRes.status, 202);
            const prJson = prRes.value as { ok: boolean; id: string; matchedHandlers: number };
            assert.equal(prJson.matchedHandlers, 3);

            await until(
              inbox.deliveries,
              (list) => list.length === 1 && (list[0]?.outcomes.length ?? 0) === 3,
              ownerCtx,
            );
            assert.equal(receivedByPrHandler.length, 1);
            assert.equal(receivedByPrHandler[0]?.repository, "igouss/pi-roam-arbiter");
            assert.equal(receivedByPrHandler[0]?.replayed, false);
            assert.equal(receivedByAllHandler.length, 1);

            const flakyOutcome = inbox.deliveries.value[0]?.outcomes.find(
              (o) => o.handler === consumerPlugin.id("flaky"),
            );
            assert.equal(flakyOutcome?.ok, false);
            assert.match(flakyOutcome?.error ?? "", /boom in flaky plugin/);

            // 4. Duplicate delivery ID returns 200 without re-firing handlers
            const dup = await postIngest(
              {
                authorization: "Bearer hook-gate-bearer-123",
                "x-github-event": "pull_request",
                "x-github-delivery": "gh-pr-42",
              },
              prPayload,
            );
            assert.equal(dup.kind, "json");
            assert.equal(dup.status, 200);
            assert.equal((dup.value as { duplicate?: boolean }).duplicate, true);
            assert.equal(receivedByPrHandler.length, 1);

            // 5. Deliver push via direct GitHub HMAC signature (only all-events matches)
            const pushPayload = {
              ref: "refs/heads/main",
              after: "deadbeef",
              repository: { full_name: "igouss/pi-roam-elephants" },
              sender: { login: "igouss" },
            };
            const pushRaw = JSON.stringify(pushPayload);
            const pushRes = await postIngest(
              {
                "x-hub-signature-256": signGitHub("direct-gh-secret-456", pushRaw),
                "x-github-event": "push",
                "x-github-delivery": "gh-push-1",
              },
              pushPayload,
            );
            assert.equal(pushRes.kind, "json");
            assert.equal(pushRes.status, 202);
            await until(
              inbox.deliveries,
              (list) => list.length === 2 && (list[0]?.outcomes.length ?? 0) === 1,
              ownerCtx,
            );
            assert.equal(receivedByPrHandler.length, 1);
            assert.equal(receivedByAllHandler.length, 2);

            // 6. Query listDeliveries & getDelivery
            const prOnlyList = await inbox.listDeliveries({ event: "pull_request" }, ownerCtx);
            assert.equal(prOnlyList.length, 1);
            const detail = await inbox.getDelivery({ id: prJson.id }, ownerCtx);
            assert.equal(detail.summary.deliveryId, "gh-pr-42");
            assert.equal(JSON.parse(detail.payloadJson).number, 42);

            // 7. Replay once flaky handler is fixed
            shouldThrow = false;
            const replayResult = await inbox.replay({ id: prJson.id }, ownerCtx);
            assert.equal(replayResult.matchedHandlers, 3);
            assert.equal(
              replayResult.outcomes.every((o) => o.ok),
              true,
            );
            assert.equal(receivedByPrHandler.length, 2);
            assert.equal(receivedByPrHandler[1]?.replayed, true);
          });
        } finally {
          await server.close();
        }
      },
    );
  });
});

describe("GitHub Webhooks live HTTP ingress and Pi Secrets vault (testServer)", () => {
  it("fails closed when unconfigured, stores Bearer token in vault, and accepts cross-site POST", async () => {
    await withKitEnv(CLEARED_ENV, async () => {
      const staged = await stagePlugin({
        root: PLUGIN_ROOT,
        prefix: "pi-roam-webhooks-",
      });
      const realServer = await testServer({ plugins: [staged.dir] }, ctx);
      try {
        const url = `http://127.0.0.1:${realServer.port}${INGEST_PATH}`;

        // 1. Fail-closed before any credential is configured
        const unconfiguredRes = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://github.com",
            "x-github-event": "push",
          },
          body: JSON.stringify({ repository: { full_name: "igouss/demo" } }),
        });
        assert.equal(unconfiguredRes.status, 503);

        // 2. Store Bearer token in Pi Secrets vault via owner configure()
        const store = await thingsStore(realServer.host, ctx);
        const inboxOne = await realServer.host.get(
          OneThing,
          { kind: GitHubWebhooksInbox.name },
          ctx,
        );
        const inboxId = await until(inboxOne.thing, (id) => id.length > 0, ctx);
        const vaultOne = await realServer.host.get(OneThing, { kind: FileVaultKind.name }, ctx);
        await until(vaultOne.thing, (id) => id.length > 0, ctx);
        const ownerPrincipal = await machineOwner(realServer, ctx);

        await realServer.host.root(
          async (ownerCtx) => {
            const rawInbox = await ownerCtx.get(GitHubWebhooksInbox.contract, {
              workspace: store.pi,
              thing: inboxId,
            });
            const inbox = withTicks(rawInbox, "manage");
            assert.ok(inbox !== undefined);
            await inbox.configure(
              {
                settings: {
                  enabled: true,
                  maxDeliveries: 50,
                  bearerToken: { kind: "set", value: "vault-bearer-token-xyz" },
                },
              },
              ownerCtx,
            );
            await until(inbox.settings, (s) => s.hasBearerToken, ownerCtx);
          },
          ctx,
          { principal: ownerPrincipal },
        );

        // 3. Cross-site POST authenticated against vault Bearer token succeeds
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://github.com",
            authorization: "Bearer vault-bearer-token-xyz",
            "x-github-event": "push",
            "x-github-delivery": "live-vault-1",
          },
          body: JSON.stringify({
            ref: "refs/heads/main",
            repository: { full_name: "igouss/demo" },
          }),
        });
        assert.equal(res.status, 202);
        const body = (await res.json()) as { ok: boolean; deliveryId: string };
        assert.equal(body.ok, true);
        assert.equal(body.deliveryId, "live-vault-1");
      } finally {
        await realServer.close(ctx);
        await staged.cleanup();
      }
    });
  });
});
