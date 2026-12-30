import { Field, Input } from "@earendil-works/elanor-react";
import { agentTool, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  CloudSyncIcon,
  Components,
  componentOf,
  type MakeProps,
  RowList,
  type ThingSettingsProps,
  thingPage,
  useMakeState,
  useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { thingMention } from "@earendil-works/pi-roam/v1/web/mentions";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { CustomWebhookSource, type CustomWebhookSourceInput } from "./contract.ts";
import { WEBHOOK_SOURCE_SETTINGS_READ, WebhookSourceSettingsView } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { WebhookSourceSettingsViewImpl } from "./source-settings-view.tsx";

const SLUG_RE = /^[a-z][a-z0-9-]{1,47}$/;

function CustomSourceMake({ onState }: MakeProps<CustomWebhookSourceInput>) {
  const { t } = useMessages(messages);
  const [slug, setSlug] = useState("");
  const clean = slug.trim().toLowerCase();

  useMakeState(
    onState,
    () =>
      SLUG_RE.test(clean)
        ? { kind: "ready", input: { slug: clean }, name: clean }
        : { kind: "missing", line: t("makeSlugMissing") },
    [clean, t],
  );

  return (
    <RowList>
      <Field.Root>
        <Field.Label>{t("makeSlugLabel")}</Field.Label>
        <Input onValueChange={setSlug} placeholder="stripe" type="text" value={slug} />
        <Field.Description>{t("makeSlugHint")}</Field.Description>
      </Field.Root>
    </RowList>
  );
}

function CustomSourceSettings({
  held,
  readOnly,
}: ThingSettingsProps<typeof CustomWebhookSource, typeof WEBHOOK_SOURCE_SETTINGS_READ>) {
  return (
    <WebhookSourceSettingsView
      deliveries={held.data.deliveries}
      lastDeliveryAt={held.data.lastDeliveryAt}
      manage={held.can.manage}
      readOnly={readOnly}
      settings={held.data.settings}
      subscribers={held.data.subscribers}
    />
  );
}

export default defineFacet((_host, self) => {
  self.contribute(Components, [
    componentOf(WebhookSourceSettingsView, WebhookSourceSettingsViewImpl),
  ]);
  thingPage(self, CustomWebhookSource, {
    title: messages.message("customSourceTitle"),
    icon: CloudSyncIcon,
    views: [],
    configuration: true,
    make: { component: CustomSourceMake },
    settings: { component: CustomSourceSettings, read: WEBHOOK_SOURCE_SETTINGS_READ },
  });
  thingMention(self, CustomWebhookSource, {
    title: messages.message("customSourceTitle"),
    icon: CloudSyncIcon,
  });
  toolCard(self, agentTool(CustomWebhookSource.name, "status"), {
    describe: () => ({
      kind: "read",
      verb: messages.message("cardStatus"),
    }),
  });
  toolCard(self, agentTool(CustomWebhookSource.name, "list-deliveries"), {
    describe: () => ({
      kind: "read",
      verb: messages.message("cardListDeliveries"),
    }),
  });
  toolCard(self, agentTool(CustomWebhookSource.name, "get-delivery"), {
    describe: () => ({
      kind: "read",
      verb: messages.message("cardGetDelivery"),
    }),
  });
  self.contribute(Translations, messages.translations);
});
