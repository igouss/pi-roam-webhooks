import type { Ctx, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import {
  parseEnvBool,
  parseEnvIntRange,
  readEnvSecret as readKitEnvSecret,
} from "@igouss/pi-roam-kit/server/config";
import { type SecretEntryMeta, SecretStoreThing } from "igouss-secrets/contract";
import { SecretStore } from "igouss-secrets/contract.server";
import type { WebhookSecretSlot } from "./contract.server.ts";

export { SecretStore, SecretStoreThing };

function envPrefixFor(source: string): string {
  const normalized = source.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return `PI_ROAM_WEBHOOKS_${normalized}`;
}

/** Reads an optional per-source declarative env secret (`PI_ROAM_WEBHOOKS_<SOURCE>_TOKEN[_FILE]` / `SECRET[_FILE]`). */
export function readEnvSourceSecret(source: string, slot: WebhookSecretSlot): string | undefined {
  const prefix = envPrefixFor(source);
  if (slot === "bearerToken") {
    return readKitEnvSecret({
      fileVar: `${prefix}_TOKEN_FILE`,
      inlineVar: `${prefix}_TOKEN`,
    });
  }
  return readKitEnvSecret({
    fileVar: `${prefix}_SECRET_FILE`,
    inlineVar: `${prefix}_SECRET`,
  });
}

/** Reads default enabled/maxDeliveries policy from per-source env vars. */
export function envSourceDefaults(source: string): {
  readonly enabled: boolean;
  readonly maxDeliveries: number;
} {
  const prefix = envPrefixFor(source);
  return {
    enabled: parseEnvBool(`${prefix}_ENABLED`, true),
    maxDeliveries: parseEnvIntRange(`${prefix}_MAX_DELIVERIES`, 10, 500, 100),
  };
}

/** Builds the canonical `igouss.secrets` key for a webhook source secret slot. */
export function secretStoreKeyFor(publicSource: string, slot: WebhookSecretSlot): string {
  const clean = publicSource.trim().toLowerCase();
  return slot === "bearerToken" ? `webhooks/${clean}-token` : `webhooks/${clean}-secret`;
}

/** Checks whether a webhook source secret is present in the mirrored `SecretStore` inventory. */
export function hasStoreSecret(
  entries: readonly SecretEntryMeta[],
  publicSource: string,
  slot: WebhookSecretSlot,
): boolean {
  const key = secretStoreKeyFor(publicSource, slot);
  return entries.some(
    (entry) => (entry.namespace === "system" || entry.namespace === "pi-roam") && entry.key === key,
  );
}

/** Reads a webhook secret from `igouss.secrets` (`system` first, then `pi-roam`) when available. */
export async function readSecretFromStore(
  hasSecretsPlugin: boolean,
  publicSource: string,
  slot: WebhookSecretSlot,
  ctx: Ctx<PiRoamPrincipal>,
): Promise<string | undefined> {
  if (!hasSecretsPlugin) {
    return undefined;
  }
  const storeKey = secretStoreKeyFor(publicSource, slot);
  try {
    const secretStore = await ctx.get(SecretStore, {});
    for (const namespace of ["system", "pi-roam"] as const) {
      const value = await secretStore.get({ namespace, key: storeKey }, ctx).catch(() => null);
      if (value !== null && value.length > 0) {
        return value;
      }
    }
  } catch {
    // SecretStore not available; fall back to local vault/env.
  }
  return undefined;
}
