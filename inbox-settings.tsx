import { Button, Field, Input, Notice, Stack, Table, Text } from "@earendil-works/elanor-react";
import {
  type Access,
  ErrorLine,
  RowHeading,
  RowList,
  type ThingSettingsProps,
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
import type { GitHubWebhooksInbox, HandlerOutcome, WebhookSettings } from "./contract.ts";
import { messages } from "./messages.ts";

export const SETTINGS_READ = ["settings", "handlers", "deliveries", "lastDeliveryAt"] as const;

type Managed = Access<typeof GitHubWebhooksInbox.contract, "manage">;

interface ConfigDraft {
  readonly enabled: boolean;
  readonly maxDeliveries: string;
  readonly bearerTokenInput: string;
  readonly clearBearerToken: boolean;
  readonly webhookSecretInput: string;
  readonly clearWebhookSecret: boolean;
}

function draftFromSettings(settings: WebhookSettings): ConfigDraft {
  return {
    enabled: settings.enabled,
    maxDeliveries: String(settings.maxDeliveries),
    bearerTokenInput: "",
    clearBearerToken: false,
    webhookSecretInput: "",
    clearWebhookSecret: false,
  };
}

function summarizeOutcomes(outcomes: readonly HandlerOutcome[]): string {
  if (outcomes.length === 0) {
    return "—";
  }
  const okCount = outcomes.filter((item) => item.ok).length;
  return `${okCount}/${outcomes.length} ok`;
}

/** Global Settings UI for `igouss.github-webhooks` (`GitHubWebhooksInbox`). */
export function GitHubWebhooksSettings({
  held,
  readOnly,
}: ThingSettingsProps<typeof GitHubWebhooksInbox, typeof SETTINGS_READ>) {
  const { t } = useMessages(messages);
  const manage: Managed | undefined = held.can.manage;
  const { settings, handlers, deliveries, lastDeliveryAt } = held.data;
  const isOwner = useIsOwner(readOnly);
  const { shown, isDirty, saved, updateDraft, markSaved } = useSettingsDraft(
    settings,
    draftFromSettings,
  );
  const saveAction = useSafeAction(manage);
  const replayAction = useSafeAction(manage);
  const [replayNotice, setReplayNotice] = useState<string>();

  const hasAuth = settings.hasBearerToken || settings.hasWebhookSecret;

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
              webhookSecret: secretUpdateOf(shown.webhookSecretInput, shown.clearWebhookSecret),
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
        setReplayNotice(t("replayedNotice", result.id, result.matchedHandlers));
      },
    );
  };

  return (
    <Stack align="stretch" gap="medium">
      <Stack align="stretch" gap="xSmall">
        <RowHeading>{t("statusHeading")}</RowHeading>
        <RowList>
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
            cleared={shown.clearWebhookSecret}
            clearLabel={t("clearSecret")}
            description={t("webhookSecretHint")}
            disabled={saveAction.pending}
            hasStored={settings.hasWebhookSecret}
            label={t("webhookSecretLabel")}
            notSetLabel={t("secretNotSet")}
            onChange={(webhookSecretInput) =>
              updateDraft({ webhookSecretInput, clearWebhookSecret: false })
            }
            onClear={() => updateDraft({ webhookSecretInput: "", clearWebhookSecret: true })}
            storedLabel={t("secretStored")}
            value={shown.webhookSecretInput}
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
        emptyText={t("handlersEmpty")}
        heading={t("handlersHeading")}
        isEmpty={handlers.length === 0}
      >
        <Table.Head>
          <Table.Row>
            <Table.HeaderCell>{t("handlerNameCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("handlerEventsCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("handlerReposCol")}</Table.HeaderCell>
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {handlers.map((item) => (
            <Table.Row key={item.name}>
              <Table.Cell>
                <Text>{item.name}</Text>
              </Table.Cell>
              <Table.Cell>
                <Text>{item.events.length === 0 ? t("allFilter") : item.events.join(", ")}</Text>
              </Table.Cell>
              <Table.Cell>
                <Text>
                  {item.repositories.length === 0 ? t("allFilter") : item.repositories.join(", ")}
                </Text>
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
            <Table.HeaderCell>{t("repoCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("receivedCol")}</Table.HeaderCell>
            <Table.HeaderCell>{t("handlersCol")}</Table.HeaderCell>
            {manage ? <Table.HeaderCell>{t("actionCol")}</Table.HeaderCell> : null}
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {deliveries.slice(0, 25).map((item) => (
            <Table.Row key={item.id}>
              <Table.Cell>
                <Text>{item.action === null ? item.event : `${item.event}.${item.action}`}</Text>
              </Table.Cell>
              <Table.Cell>
                <Text>{item.repository || "—"}</Text>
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
