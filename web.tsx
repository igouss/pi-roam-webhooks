import { agentTool, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudSyncIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { thingMention } from "@earendil-works/pi-roam/v1/web/mentions";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { GitHubWebhooksInbox } from "./contract.ts";
import { GitHubWebhooksSettings, SETTINGS_READ } from "./inbox-settings.tsx";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
  thingPage(self, GitHubWebhooksInbox, {
    title: messages.message("inboxTitle"),
    icon: CloudSyncIcon,
    views: [],
    configuration: true,
    settings: { component: GitHubWebhooksSettings, read: SETTINGS_READ },
  });
  thingMention(self, GitHubWebhooksInbox, {
    title: messages.message("inboxTitle"),
    icon: CloudSyncIcon,
  });
  toolCard(self, agentTool(GitHubWebhooksInbox.name, "status"), {
    describe: () => ({
      kind: "read",
      verb: messages.message("cardStatus"),
    }),
  });
  toolCard(self, agentTool(GitHubWebhooksInbox.name, "list-deliveries"), {
    describe: () => ({
      kind: "read",
      verb: messages.message("cardListDeliveries"),
    }),
  });
  toolCard(self, agentTool(GitHubWebhooksInbox.name, "get-delivery"), {
    describe: () => ({
      kind: "read",
      verb: messages.message("cardGetDelivery"),
    }),
  });
  self.contribute(Translations, messages.translations);
});
