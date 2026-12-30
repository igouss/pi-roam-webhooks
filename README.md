# GitHub Webhooks

Receives verified GitHub webhook events at `/x/igouss.webhooks/ingest` and exposes them as a hot-reloadable Pi Roam capability for other plugins, Settings UI, and agents.

## How Other Plugins Subscribe

Add `igouss-webhooks` as a dependency (or peer/type dependency) and contribute one or more handlers to `GitHubWebhookHandlers` in your server facet:

```ts
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { GitHubWebhookHandlers } from "igouss-webhooks/contract.server";
import { myPlugin } from "./plugin.ts";

export default defineFacet((host) => {
  contribute(host, myPlugin.id("github-hooks"), (self) => {
    self.contribute(GitHubWebhookHandlers, [
      {
        name: myPlugin.id("on-pull-request"),
        events: ["pull_request"],
        repositories: ["igouss/*"],
        handle: async (event, ctx) => {
          console.log(event.repository, event.action, event.payload);
        },
      },
    ]);
  });
});
```

- **Hot-reload safe:** Chord recomposes `GitHubWebhookHandlers` automatically when subscribing plugins apply changes.
- **Fault isolated:** Each handler runs independently after HTTP `202` is returned; outcomes and errors are recorded on the delivery and visible in **Settings → GitHub Webhooks** with one-click **Replay**.
- **Infra-agnostic authentication:** Accepts either `Authorization: Bearer <token>` (e.g. forwarded by a verified edge proxy) or native GitHub `X-Hub-Signature-256` HMAC-SHA256. Credentials are stored in Pi Roam's encrypted Secrets vault (or optionally via `PI_ROAM_GITHUB_WEBHOOKS_TOKEN[_FILE]` / `PI_ROAM_GITHUB_WEBHOOKS_SECRET[_FILE]`).

## Development

```sh
npm install --ignore-scripts
npm run check
npm test
```
