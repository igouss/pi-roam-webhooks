import { type Access, plugin as webPlugin } from "@earendil-works/pi-roam/v1/web";
import type {
  RegisteredSubscriberInfo,
  WebhookDeliverySummary,
  WebhookSource,
  WebhookSourceSettings,
} from "./contract.ts";
import { webhooksPlugin } from "./plugin.ts";

/** Web plugin handle for `igouss.webhooks` component tokens. */
export const webhooksWeb = webPlugin(webhooksPlugin.name);

/** Standard read list for any `WebhookSource` Settings component. */
export const WEBHOOK_SOURCE_SETTINGS_READ = [
  "settings",
  "subscribers",
  "deliveries",
  "lastDeliveryAt",
] as const;

/** Manage capability handle shared by every `WebhookSource` implementor. */
export type WebhookSourceManageHandle = Access<typeof WebhookSource.contract, "manage">;

/** Props for the reusable `WebhookSourceSettingsView` used by any `WebhookSource` Thing kind. */
export interface WebhookSourceSettingsViewProps {
  readonly settings: WebhookSourceSettings;
  readonly subscribers: readonly RegisteredSubscriberInfo[];
  readonly deliveries: readonly WebhookDeliverySummary[];
  readonly lastDeliveryAt: number | null;
  readonly manage: WebhookSourceManageHandle | undefined;
  readonly readOnly: boolean;
}

/**
 * Component token for the Global Settings UI shared by any `WebhookSource` implementor
 * (`CustomWebhookSource`, `GitHubWebhookSource`, ...).
 * Implemented by `igouss.webhooks` via Pi Roam's `Components` registry so consumer plugins
 * pick up live hot-reloads and overrides without bundling the view implementation.
 */
export const WebhookSourceSettingsView =
  webhooksWeb.component<WebhookSourceSettingsViewProps>("source-settings");
