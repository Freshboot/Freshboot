import { describe, expect, test } from "vitest";
import { matchesTag } from "../../follow/glob.ts";
import { webhookBody } from "../../follow/notify.ts";

const event = {
  event: "new_build",
  text: "Tool <@everyone>: new build 1.0 & more",
  url: "https://lab.example/apps/a_1",
};

describe("webhooks", () => {
  test("take the form of the receiver", () => {
    expect(JSON.parse(webhookBody("json", event).body)).toEqual(event);
    expect(JSON.parse(webhookBody("discord", event).body)).toEqual({
      content: `${event.text}\n${event.url}`,
      allowed_mentions: { parse: [] },
    });
    expect(JSON.parse(webhookBody("slack", event).body).text).toContain(
      "&lt;@everyone&gt;: new build 1.0 &amp; more",
    );
    expect(webhookBody("ntfy", event)).toMatchObject({
      body: event.text,
      headers: { Title: "Freshboot", Click: event.url },
    });
  });
});

test("a tag pattern takes * and ?", () => {
  expect(matchesTag("", "v1.0")).toBe(true);
  expect(matchesTag("v*", "v1.0")).toBe(true);
  expect(matchesTag("v?.*-server", "v1.2.3-server")).toBe(true);
  expect(matchesTag("v*", "nightly")).toBe(false);
  expect(matchesTag("v1.?", "v1.10")).toBe(false);
  expect(matchesTag("a.b", "axb")).toBe(false);
});
