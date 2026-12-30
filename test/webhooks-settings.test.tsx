import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { Settings } from "@earendil-works/pi-roam/v1/web";
import { assertNoPageErrors } from "@igouss/pi-roam-kit/testing/page";
import { CustomWebhookSource } from "../contract.ts";

it("renders CustomWebhookSource settings for the owner and saves vault credentials", async () => {
  const page = await componentPage({ as: "owner" });
  const sourceId = await page.make(CustomWebhookSource, {
    name: "Alerts",
    input: { slug: "alerts" },
  });
  page.render(<Settings target={{ kind: "thing", workspace: page.team, thing: sourceId }} />);

  await page.screen.findByText("/x/igouss.webhooks/ingest/alerts");
  await page.screen.findByText(
    "Not configured (ingests refused until a Bearer token or signing secret is set)",
  );

  const bearerInput = (await page.screen.findByLabelText(
    "Bearer token (for edge proxy / hook-gate forwarding)",
  )) as HTMLInputElement;
  await page.user.click(bearerInput);
  await page.user.type(bearerInput, "secret-bearer-token");

  const saveBtn = await page.screen.findByRole("button", { name: "Save settings" });
  await page.user.click(saveBtn);
  await page.screen.findByText("Settings saved.");
  await page.screen.findByText("Configured");
  assertNoPageErrors(page);
});

it("hides configuration form for a non-owner Admin while keeping status and tables visible", async () => {
  const page = await componentPage({ as: "admin" });
  const sourceId = await page.make(CustomWebhookSource, {
    name: "Stripe",
    input: { slug: "stripe" },
  });
  page.render(<Settings target={{ kind: "thing", workspace: page.team, thing: sourceId }} />);

  await page.screen.findByText("/x/igouss.webhooks/ingest/stripe");
  await page.screen.findByText("No plugins are currently subscribed to events from this source.");
  await page.screen.findByText("No webhook deliveries received for this source yet.");
  assert.equal(
    page.screen.queryByRole("button", { name: "Save settings" }),
    null,
    "non-owner Admin must not see Save settings button",
  );
  assertNoPageErrors(page);
});
