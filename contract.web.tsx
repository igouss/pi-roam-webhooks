import { Button, Field, Input, Notice, Stack, Table, Text } from "@earendil-works/elanor-react";
import {
  type Access,
  ErrorLine,
  RowHeading,
  RowList,
  useMessages,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { formatEpoch, parseIntRange, secretUpdateOf } from "@igouss/pi-roam-kit/form";
import {
  CopyableValueRow,
  SectionTable,
  SwitchRow,
  useIsOwner,
  useSafeAction,
  useSettingsDraft,
  VaultSecretField,
} from "@igouss/pi-roam-kit/web";
import { useState } from "react";
import type {
  RegisteredSubscriberInfo,
  SubscriberOutcome,
  WebhookDeliverySummary,
  WebhookSource,
  WebhookSourceSettings,
} from "./contract.ts";
import { messages } from "./messages.ts";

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

interface ConfigDraft {
  readonly enabled: boolean;
  readonly maxDeliveries: string;
  readonly bearerTokenInput: string;
  readonly clearBearerToken: boolean;
  readonly signingSecretInput: string;
  readonly clearSigningSecret: boolean;
}

function draftFromSettings(settings: WebhookSourceSettings): ConfigDraft {
  return {
    enabled: settings.enabled,
    maxDeliveries: String(settings.maxDeliveries),
    bearerTokenInput: "",
    clearBearerToken: false,
    signingSecretInput: "",
    clearSigningSecret: false,
  };
}

function summarizeOutcomes(outcomes: readonly SubscriberOutcome[]): string {
  if (outcomes.length === 0) {
    return "—";
  }
  const okCount = outcomes.filter((item) => item.ok).length;
  return `${okCount}/${outcomes.length} ok`;
}

/** Reusable Global Settings UI for any `WebhookSource` implementor (`CustomWebhookSource`, `GitHubWebhookSource`, ...). */
export function WebhookSourceSettingsView({
  settings,
  subscribers,
  deliveries,
  lastDeliveryAt,
  manage,
  readOnly,
}: WebhookSourceSettingsViewProps) {
  const { t } = useMessages(messages);
  const isOwner = useIsOwner(readOnly);
  const { shown, isDirty, saved, updateDraft, markSaved } = useSettingsDraft(
    settings,
    draftFromSettings,
  );
  const saveAction = useSafeAction(manage);
  const replayAction = useSafeAction(manage);
  const [replayNotice, setReplayNotice] = useState<string>();

  const hasAuth = settings.hasBearerToken || settings.hasSigningSecret;

  const handleSave = () => {
    if (!(manage && isOwner)) {
      return;
    }
    const parsedMax = parseIntRange(shown.maxDeliveries, 10, 500);
    const maxDeliveries = parsedMax.ok ? parsedMax.value : settings.maxDeliveries;
    saveAction.invoke(
      (ctx) =>
        manage.configure(
          {
            settings: {
              enabled: shown.enabled,
              maxDeliveries,
              bearerToken: secretUpdateOf(shown.bearerTokenInput, shown.clearBearerToken),
              signingSecret: secretUpdateOf(shown.signingSecretInput, shown.clearSigningSecret),
            },
          },
          ctx,
        ),
      () => {
        markSaved();
      },
    );
  };

  const handleReplay = (id: string) => {
    if (!manage) {
      return;
    }
    setReplayNotice(undefined);
    replayAction.invoke(
      (ctx) => manage.replay({ id }, ctx),
      (result) => {
        setReplayNotice(t("replayedNotice", result.id, result.matchedSubscribers));
      },
    );
  };

  return (
    <Stack align="stretch" gap="medium">
      <Stack align="stretch" gap="xSmall">
        <RowHeading>{t("statusHeading")}</RowHeading>
        <RowList>
          <ValueRow description={settings.source} label={t("sourceLabel")} />
          <CopyableValueRow
            copiedLabel={t("copiedLabel")}
            copyLabel={t("copyLabel")}
            label={t("ingestPathLabel")}
            value={settings.ingestPath}
          />
          <ValueRow
            description={hasAuth ? t("authConfigured") : t("authMissing")}
            label={t("authStatusLabel")}
          />
          <ValueRow description={String(deliveries.length)} label={t("deliveryCountLabel")} />
          <ValueRow
            description={formatEpoch(lastDeliveryAt, t("never"))}
            label={t("lastDeliveryLabel")}
          />
        </RowList>
      </Stack>

      {manage && isOwner ? (
        <Stack align="stretch" gap="small">
          <RowHeading>{t("configHeading")}</RowHeading>
          <SwitchRow
            checked={shown.enabled}
            disabled={saveAction.pending}
            label={t("enabledLabel")}
            onCheckedChange={(enabled) => updateDraft({ enabled })}
          />
          <Field.Root>
            <Field.Label>{t("maxDeliveriesLabel")}</Field.Label>
            <Input
              disabled={saveAction.pending}
              onValueChange={(maxDeliveries) => updateDraft({ maxDeliveries })}
              type="text"
              value={shown.maxDeliveries}
            />
          </Field.Root>

          <RowHeading>{t("secretsHeading")}</RowHeading>
          <VaultSecretField
            cleared={shown.clearBearerToken}
            clearLabel={t("clearSecret")}
            description={t("bearerTokenHint")}
            disabled={saveAction.pending}
            hasStored={settings.hasBearerToken}
            label={t("bearerTokenLabel")}
            notSetLabel={t("secretNotSet")}
            onChange={(bearerTokenInput) =>
              updateDraft({ bearerTokenInput, clearBearerToken: false })
            }
            onClear={() => updateDraft({ bearerTokenInput: "", clearBearerToken: true })}
            storedLabel={t("secretStored")}
            value={shown.bearerTokenInput}
          />
          <VaultSecretField
            cleared={shown.clearSigningSecret}
            clearLabel={t("clearSecret")}
            description={t("signingSecretHint")}
            disabled={saveAction.pending}
            hasStored={settings.hasSigningSecret}
            label={t("signingSecretLabel")}
            notSetLabel={t("secretNotSet")}
            onChange={(signingSecretInput) =>
              updateDraft({ signingSecretInput, clearSigningSecret: false })
            }
            onClear={() => updateDraft({ signingSecretInput: "", clearSigningSecret: true })}
            storedLabel={t("secretStored")}
            value={shown.signingSecretInput}
          />

          <Stack align="center" direction="row" gap="small">
            <Button
              disabled={!isDirty || saveAction.pending}
              hierarchy="primary"
              onClick={handleSave}
            >
              {t("saveButton")}
            </Button>
          </Stack>
          {saved ? (
            <Notice.Root live semantic="information">
              <Notice.Icon />
              <Notice.Title>{t("savedNotice")}</Notice.Title>
            </Notice.Root>
          ) : null}
          {saveAction.error ? <ErrorLine text={saveAction.error} /> : null}
        </Stack>
      ) : null}

      <SectionTable
        emptyText={t("subscribersEmpty")}
        heading={t("subscribersHeading")}
        isEmpty={subscribers.length === 0}
      >
        <Table.Head>
          <Table.Row>
            <Table.HeaderCell>{t("subscriberNameCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("subscriberEventCol")}</Table.HeaderCell>
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {subscribers.map((item) => (
            <Table.Row key={item.name}>
              <Table.Cell>
                <Text>{item.name}</Text>
              </Table.Cell>
              <Table.Cell>
                <Text>{item.eventId === null ? t("allEvents") : item.eventLabel}</Text>
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </SectionTable>

      <SectionTable
        emptyText={t("deliveriesEmpty")}
        heading={t("deliveriesHeading")}
        isEmpty={deliveries.length === 0}
      >
        <Table.Head>
          <Table.Row>
            <Table.HeaderCell>{t("eventCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("subjectCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("receivedCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("handlersCol")}</Table.HeaderCell>
            {manage ? <Table.HeaderCell>{t("actionCol")}</Table.HeaderCell> : null}
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {deliveries.slice(0, 25).map((item) => (
            <Table.Row key={item.id}>
              <Table.Cell>
                <Text>
                  {item.action === null ? item.eventLabel : `${item.eventLabel} (${item.action})`}
                </Text>
              </Table.Cell>
              <Table.Cell>
                <Text>{item.subject || "—"}</Text>
              </Table.Cell>
              <Table.Cell>
                <Text>{formatEpoch(item.receivedAt, t("never"))}</Text>
              </Table.Cell>
              <Table.Cell>
                <Text>{summarizeOutcomes(item.outcomes)}</Text>
              </Table.Cell>
              {manage ? (
                <Table.Cell>
                  <Button
                    disabled={replayAction.pending}
                    hierarchy="tertiary"
                    onClick={() => handleReplay(item.id)}
                  >
                    {t("replayButton")}
                  </Button>
                </Table.Cell>
              ) : null}
            </Table.Row>
          ))}
        </Table.Body>
      </SectionTable>

      {replayNotice ? (
        <Notice.Root live semantic="information">
          <Notice.Icon />
          <Notice.Title>{replayNotice}</Notice.Title>
        </Notice.Root>
      ) : null}
      {replayAction.error ? <ErrorLine text={replayAction.error} /> : null}
    </Stack>
  );
}
