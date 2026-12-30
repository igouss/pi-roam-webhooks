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
  CustomWebhookSource,
  CustomWebhookSourceId,
  RegisteredSubscriberInfo,
  WebhookDeliveryDetail,
  WebhookDeliverySummary,
  WebhookSourceSettings,
} from "./contract.ts";

const SOURCE_FROM = `\`source\` from ${agentTool(Workspace.name, "things")}({ kind: "${agentKind(CustomWebhookSource.name)}" })`;

const SourceParam = described(CustomWebhookSourceId, `The custom webhook source: ${SOURCE_FROM}.`);

export default defineFacet((_host, self) => {
  thingTools(self, CustomWebhookSource, {
    description:
      "Custom Webhooks: inspect webhook source status, subscribed plugins, and recent deliveries (never exposes stored secrets).",
    tools: () => [statusTool(), listDeliveriesTool(), getDeliveryTool()],
  });
});

function statusTool() {
  return defineTool({
    name: "status",
    description: `Reads non-secret webhook source settings, subscribed plugins, and last delivery timestamp (${SOURCE_FROM}).`,
    parameters: obj({ source: SourceParam }),
    structuredOutputSchema: obj({
      settings: WebhookSourceSettings,
      subscribers: arr(RegisteredSubscriberInfo),
      lastDeliveryAt: union([int({ min: 0 }), nul()]),
      deliveryCount: int({ min: 0 }),
    }),
    replay: "safe",
    execute: async ({ source }, _api, context) =>
      answered(
        await chord(async (ctx) => {
          const access = await getThingWith(CustomWebhookSource, source, "agentTools", ctx);
          return {
            settings: access.settings.value,
            subscribers: access.subscribers.value,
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
    description: `Lists recent received webhook deliveries for this custom source (${SOURCE_FROM}).`,
    parameters: obj({
      source: SourceParam,
      eventId: opt(described(str({ min: 1, max: 200 }), "Filter by typed event ID.")),
      subject: opt(described(str({ min: 1, max: 256 }), "Filter by event subject.")),
      since: opt(described(int({ min: 0 }), "Only include deliveries at or after this epoch ms.")),
      first: opt(
        described(int({ min: 1, max: 200 }), "Maximum deliveries to return (default 50)."),
      ),
    }),
    structuredOutputSchema: obj({ deliveries: arr(WebhookDeliverySummary) }),
    replay: "safe",
    execute: async ({ source, eventId, subject, since, first }, _api, context) =>
      answered({
        deliveries: await chord(async (ctx) => {
          const access = await getThingWith(CustomWebhookSource, source, "agentTools", ctx);
          return access.listDeliveries(
            {
              ...(eventId === undefined ? {} : { eventId }),
              ...(subject === undefined ? {} : { subject }),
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
    description: `Fetches a single recorded webhook delivery with its payload and subscriber outcomes (${SOURCE_FROM}).`,
    parameters: obj({
      source: SourceParam,
      id: described(str({ min: 1, max: 128 }), "Internal delivery ID returned by list-deliveries."),
    }),
    structuredOutputSchema: WebhookDeliveryDetail,
    replay: "safe",
    execute: async ({ source, id }, _api, context) =>
      answered(
        await chord(async (ctx) => {
          const access = await getThingWith(CustomWebhookSource, source, "agentTools", ctx);
          return access.getDelivery({ id }, ctx);
        }, context),
      ),
  });
}
