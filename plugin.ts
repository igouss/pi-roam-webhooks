import { plugin } from "@earendil-works/pi-roam/v1";

/** Single source of truth for all `igouss.webhooks` plugin names, IDs, and routes. */
export const webhooksPlugin = plugin("igouss.webhooks");

/** Cross-site HTTP ingress path served at `/x/igouss.webhooks/ingest`. */
export const INGEST_PATH = webhooksPlugin.route("ingest");
