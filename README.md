# Webhooks

Multi-source typed webhook and event platform for Pi Roam.

## Architecture

- **`WebhookSource` interface (`igouss.webhooks.source`):** Shared Pi Roam Thing interface for every webhook source (per-source Pi Secrets vault credentials, delivery log, live `received` Chord events, subscriber visibility, and replay).
- **`WebhookSources` registry:** Source plugins (such as `igouss.github`) contribute a `WebhookSourceAdapter` to mount `/x/igouss.webhooks/ingest/<source>` with source-specific signature verification and schema-validated event parsing.
- **`WebhookSubscribers` registry + `onWebhookEvent`:** Consumer plugins subscribe using strongly-typed `WebhookEventType` tokens — never raw event strings or untyped JSON casts.
- **`CustomWebhookSource` (`igouss.webhooks.custom`):** Built-in ad-hoc source kind for spinning up additional sources from Global Settings.

## Subscribing to Typed Events

```ts
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { onWebhookEvent, WebhookSubscribers } from "igouss-webhooks/contract.server";
import { GitHubPullRequestEvent } from "igouss-github/contract";
import { myPlugin } from "./plugin.ts";

export default defineFacet((host) => {
  contribute(host, myPlugin.id("hooks"), (self) => {
    self.contribute(WebhookSubscribers, [
      onWebhookEvent(GitHubPullRequestEvent, {
        name: myPlugin.id("pr-opened"),
        match: (pr) => pr.action === "opened",
        handle: async ({ payload, deliveryId }, ctx) => {
          console.log(deliveryId, payload.repository.fullName, payload.pullRequest.title);
        },
      }),
    ]);
  });
});
```

## Development

```sh
npm install --ignore-scripts
npm run check
npm test
```
