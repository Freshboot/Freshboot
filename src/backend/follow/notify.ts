/**
 * Tells about new builds and their tests: a notice in the app and webhooks of
 * the server and of the app.
 */
import { desc, eq, inArray, isNull, or } from "drizzle-orm";
import type {
  Notice,
  NoticeData,
  NoticeKind,
  Webhook,
  WebhookFormat,
} from "../../types/follow.ts";
import type { Apps } from "../apps/apps.ts";
import { apps as appTable, type AppRow } from "../apps/tables.ts";
import type { UserCaller } from "../auth/caller.ts";
import { can } from "../auth/permissions.ts";
import { newId } from "../crypto/tokens.ts";
import type { Vault } from "../crypto/vault.ts";
import type { Db } from "../db/database.ts";
import type { EventBus } from "../events/bus.ts";
import { Problem } from "../http/errors.ts";
import { readLink, safeSend } from "../http/safe-fetch.ts";
import { log } from "../log.ts";
import type { NetworkRules } from "../machines/network.ts";
import type { Settings } from "../settings/settings.ts";
import { notices, webhooks } from "./tables.ts";

/** What a notice says outside the app, where nothing is translated. */
const SENTENCES: Record<NoticeKind, (data: NoticeData) => string> = {
  new_build: (d) => `${d.app}: new build ${d.version}`,
  test_ready: (d) => `${d.app} ${d.version}: the test "${d.test}" is ready`,
  test_failed: (d) =>
    `${d.app} ${d.version}: the test "${d.test}" failed. ${d.reason ?? ""}`,
  test_not_started: (d) =>
    `${d.app} ${d.version}: no test could be opened. ${d.reason ?? ""}`,
  download_failed: (d) =>
    `${d.app} ${d.version}: the files could not be downloaded. ${d.reason ?? ""}`,
  release_changed: (d) =>
    `${d.app} ${d.version} changed after a test used it, so it is build ${d.number} now`,
  follow_failing: (d) =>
    `${d.app}: checking for new releases does not work. ${d.reason ?? ""}`,
  system_built: (d) => `${d.system} is ready on ${d.host}`,
};

/** The kinds that also go to webhooks. */
const HOOKED: NoticeKind[] = [
  "new_build",
  "test_ready",
  "test_failed",
  "test_not_started",
];
/** Only so many notices of an app are kept. */
const KEPT = 50;
const TRIES = 3;

export interface Message {
  app: AppRow;
  kind: NoticeKind;
  data: Omit<NoticeData, "app">;
  /** Where to look, like /tests/t_1. */
  path: string;
  build?: string;
  test?: string;
}

interface Body {
  body: string;
  headers: Record<string, string>;
}

const json = (value: unknown): Body => ({
  body: JSON.stringify(value),
  headers: { "Content-Type": "application/json" },
});

/** The request each kind of receiver wants. */
export function webhookBody(
  format: WebhookFormat,
  event: {
    event: string;
    text: string;
    url: string | null;
    [key: string]: unknown;
  },
): Body {
  const { text, url } = event;
  const lines = url ? `${text}\n${url}` : text;
  switch (format) {
    case "discord":
      // A release name must not ping everyone.
      return json({
        content: lines.slice(0, 2000),
        allowed_mentions: { parse: [] },
      });
    case "slack":
      return json({
        text: lines
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;"),
      });
    case "ntfy":
      return {
        body: text,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          Title: "Freshboot",
          ...(url && { Click: url }),
        },
      };
    default:
      return json(event);
  }
}

interface Parts {
  db: Db;
  apps: Apps;
  vault: Vault;
  settings: Settings;
  network: NetworkRules;
  events: EventBus;
}

export class Notifier {
  /** Waits between tries of a webhook. Tests make it short. */
  retryMs = 30_000;
  private readonly parts: Parts;
  private readonly sending = new Set<Promise<void>>();
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
  }

  /** Keeps a notice in the app. Only so many of an app, or of the server. */
  private keep(
    appId: string | null,
    ownerId: string | null,
    { kind, data, path }: { kind: NoticeKind; data: NoticeData; path: string },
  ): void {
    const { db, events } = this.parts;
    db.insert(notices)
      .values({
        id: newId("n"),
        appId,
        kind,
        data,
        path,
        createdAt: new Date().toISOString(),
      })
      .run();
    const old = db
      .select({ id: notices.id })
      .from(notices)
      .where(appId === null ? isNull(notices.appId) : eq(notices.appId, appId))
      .orderBy(desc(notices.createdAt))
      .all()
      .slice(KEPT)
      .map(({ id }) => id);
    if (old.length > 0) {
      db.delete(notices).where(inArray(notices.id, old)).run();
    }
    events.publish("notices.changed", {}, (to) => this.isFor(to, ownerId));
  }

  /** A system was built, which admins want to hear. */
  systemBuilt(system: { id: string; name: string }, host: string): void {
    this.keep(null, null, {
      kind: "system_built",
      data: { system: system.name, host },
      path: `/systems/${system.id}`,
    });
  }

  tell({ app, kind, data, path, build, test }: Message): void {
    const { db, settings } = this.parts;
    const all = { ...data, app: app.name };
    this.keep(app.id, app.ownerId, { kind, data: all, path });
    if (!HOOKED.includes(kind)) return;
    const base = settings.get("server.publicUrl");
    const event = {
      event: kind,
      text: SENTENCES[kind](all).trim(),
      url: base ? `${base}${path}` : null,
      app: { id: app.id, name: app.name },
      build: build ?? null,
      version: data.version ?? null,
      test: test ?? null,
      time: new Date().toISOString(),
    };
    const hooks = db
      .select()
      .from(webhooks)
      .where(or(eq(webhooks.scope, "server"), eq(webhooks.appId, app.id)))
      .all();
    for (const hook of hooks) {
      const sent = this.send(hook.scope, event).finally(() =>
        this.sending.delete(sent),
      );
      this.sending.add(sent);
    }
  }

  private async send(
    scope: string,
    event: Parameters<typeof webhookBody>[1],
  ): Promise<void> {
    const { db, vault, settings, network } = this.parts;
    for (let attempt = 1; attempt <= TRIES && !this.closed; attempt++) {
      const hook = db
        .select()
        .from(webhooks)
        .where(eq(webhooks.scope, scope))
        .get();
      if (!hook) return;
      let error: string | null = null;
      try {
        const url = new URL(vault.open(`webhook:${scope}`, hook.url));
        const status = await safeSend(url, webhookBody(hook.format, event), {
          allow: settings.get("links.allow"),
          own: network.own(),
        });
        if (status < 200 || status > 299) error = `It answers ${status}`;
      } catch (thrown) {
        error =
          thrown instanceof Problem ? thrown.message : "It could not be sent";
      }
      if (this.closed) return;
      db.update(webhooks)
        .set({ error, sentAt: new Date().toISOString() })
        .where(eq(webhooks.scope, scope))
        .run();
      if (error === null) return;
      log.warn("a webhook was not delivered", { scope, attempt, error });
      if (attempt < TRIES) {
        await new Promise((resolve) =>
          setTimeout(resolve, this.retryMs * attempt).unref(),
        );
      }
    }
  }

  /** Waits for what is on its way. For tests. */
  async settled(): Promise<void> {
    await Promise.all(this.sending);
  }

  webhookOf(scope: string): Webhook | null {
    const { db, vault } = this.parts;
    const hook = db
      .select()
      .from(webhooks)
      .where(eq(webhooks.scope, scope))
      .get();
    if (!hook) return null;
    const url = new URL(vault.open(`webhook:${scope}`, hook.url));
    return {
      format: hook.format,
      host: url.host,
      sentAt: hook.sentAt,
      error: hook.error,
    };
  }

  /** `scope` is "server" or the id of an app. */
  setWebhook(scope: string, link: string, format: WebhookFormat): void {
    const { db, vault } = this.parts;
    const url = vault.seal(`webhook:${scope}`, readLink(link).href);
    const values = {
      format,
      url,
      error: null,
      sentAt: null,
      appId: scope === "server" ? null : scope,
    };
    db.insert(webhooks)
      .values({ scope, ...values })
      .onConflictDoUpdate({ target: webhooks.scope, set: values })
      .run();
  }

  removeWebhook(scope: string): void {
    this.parts.db.delete(webhooks).where(eq(webhooks.scope, scope)).run();
  }

  /** Notices go to the owner of the app, without one to the admins. */
  private isFor(
    caller: Parameters<typeof can>[0],
    ownerId: string | null,
  ): boolean {
    if (caller.kind !== "user") return false;
    return ownerId === null ? can(caller, "admin") : caller.id === ownerId;
  }

  list(caller: UserCaller): Notice[] {
    const mine = eq(appTable.ownerId, caller.id);
    return (
      this.parts.db
        .select({ notice: notices })
        .from(notices)
        // Without an app it has no owner either, so admins get it.
        .leftJoin(appTable, eq(appTable.id, notices.appId))
        .where(can(caller, "admin") ? or(mine, isNull(appTable.ownerId)) : mine)
        .orderBy(desc(notices.createdAt))
        .limit(KEPT)
        .all()
        .map(({ notice }) => ({
          id: notice.id,
          kind: notice.kind,
          data: notice.data,
          path: notice.path,
          at: notice.createdAt,
        }))
    );
  }

  dismiss(id: string, caller: UserCaller): void {
    const { db, apps, events } = this.parts;
    const row = db.select().from(notices).where(eq(notices.id, id)).get();
    const app = row?.appId ? apps.find(row.appId) : undefined;
    const ownerId = app?.ownerId ?? null;
    if (!row || (row.appId && !app) || !this.isFor(caller, ownerId)) {
      throw new Problem("not_found", "There is no such notice");
    }
    db.delete(notices).where(eq(notices.id, id)).run();
    events.publish("notices.changed", {}, (to) => this.isFor(to, ownerId));
  }

  close(): void {
    this.closed = true;
  }
}
