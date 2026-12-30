import {
  agentKind,
  agentTool,
  arr,
  defineFacet,
  described,
  int,
  nul,
  obj,
  opt,
  str,
  union,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import {
  answered,
  defineTool,
  getThingWith,
  thingTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
  GitHubWebhooksInbox,
  GitHubWebhooksInboxId,
  RegisteredHandlerInfo,
  WebhookDeliveryDetail,
  WebhookDeliverySummary,
  WebhookSettings,
} from "./contract.ts";

const INBOX_FROM =
  `\`inbox\` from ${agentTool(Workspace.name, "things")}({ kind: "${agentKind(GitHubWebhooksInbox.name)}" }) ` +
  "(the seeded Global GitHub Webhooks thing)";

const InboxParam = described(GitHubWebhooksInboxId, `The GitHub Webhooks inbox: ${INBOX_FROM}.`);

export default defineFacet((_host, self) => {
  thingTools(self, GitHubWebhooksInbox, {
    description:
      "GitHub Webhooks: inspect webhook ingress status, subscribed plugins, and received GitHub webhook deliveries (never exposes stored tokens or secrets).",
    tools: () => [statusTool(), listDeliveriesTool(), getDeliveryTool()],
  });
});

function statusTool() {
  return defineTool({
    name: "status",
    description: `Reads non-secret webhook ingress settings, subscribed plugin handlers, and last delivery timestamp (${INBOX_FROM}).`,
    parameters: obj({ inbox: InboxParam }),
    structuredOutputSchema: obj({
      settings: WebhookSettings,
      handlers: arr(RegisteredHandlerInfo),
      lastDeliveryAt: union([int({ min: 0 }), nul()]),
      deliveryCount: int({ min: 0 }),
    }),
    replay: "safe",
    execute: async ({ inbox }, _api, context) =>
      answered(
        await chord(async (ctx) => {
          const access = await getThingWith(GitHubWebhooksInbox, inbox, "agentTools", ctx);
          return {
            settings: access.settings.value,
            handlers: access.handlers.value,
            lastDeliveryAt: access.lastDeliveryAt.value,
            deliveryCount: access.deliveries.value.length,
          };
        }, context),
      ),
  });
}

function listDeliveriesTool() {
  return defineTool({
    name: "list-deliveries",
    description: `Lists recent received GitHub webhook deliveries with optional event/repository/timestamp filters (${INBOX_FROM}).`,
    parameters: obj({
      inbox: InboxParam,
      event: opt(
        described(
          str({ min: 1, max: 128 }),
          "Filter by GitHub event name (e.g. push, pull_request).",
        ),
      ),
      repository: opt(described(str({ min: 1, max: 256 }), "Filter by exact owner/repo name.")),
      since: opt(
        described(int({ min: 0 }), "Only include deliveries received at or after this epoch ms."),
      ),
      first: opt(
        described(
          int({ min: 1, max: 200 }),
          "Maximum number of deliveries to return (default 50).",
        ),
      ),
    }),
    structuredOutputSchema: obj({ deliveries: arr(WebhookDeliverySummary) }),
    replay: "safe",
    execute: async ({ inbox, event, repository, since, first }, _api, context) =>
      answered({
        deliveries: await chord(async (ctx) => {
          const access = await getThingWith(GitHubWebhooksInbox, inbox, "agentTools", ctx);
          return access.listDeliveries(
            {
              ...(event === undefined ? {} : { event }),
              ...(repository === undefined ? {} : { repository }),
              ...(since === undefined ? {} : { since }),
              ...(first === undefined ? {} : { first }),
            },
            ctx,
          );
        }, context),
      }),
  });
}

function getDeliveryTool() {
  return defineTool({
    name: "get-delivery",
    description: `Fetches a single recorded GitHub webhook delivery including its raw JSON payload and handler outcomes (${INBOX_FROM}).`,
    parameters: obj({
      inbox: InboxParam,
      id: described(str({ min: 1, max: 128 }), "Internal delivery ID returned by list-deliveries."),
    }),
    structuredOutputSchema: WebhookDeliveryDetail,
    replay: "safe",
    execute: async ({ inbox, id }, _api, context) =>
      answered(
        await chord(async (ctx) => {
          const access = await getThingWith(GitHubWebhooksInbox, inbox, "agentTools", ctx);
          return access.getDelivery({ id }, ctx);
        }, context),
      ),
  });
}
