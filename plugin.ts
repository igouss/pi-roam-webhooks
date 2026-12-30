import { plugin } from "@earendil-works/pi-roam/v1";

/** Single source of truth for all `igouss.webhooks` plugin names, IDs, and routes. */
export const webhooksPlugin = plugin("igouss.webhooks");

/** Base cross-site HTTP ingress path (`/x/igouss.webhooks/ingest`). */
export const INGEST_BASE = webhooksPlugin.route("ingest");

/** Full ingress route pattern accepting any registered webhook source slug. */
export const INGEST_ROUTE = webhooksPlugin.route("ingest/:source");
