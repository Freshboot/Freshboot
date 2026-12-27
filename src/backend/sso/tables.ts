import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Role } from "../../types/accounts.ts";
import type { SsoProviderInput } from "../../types/sso.ts";

export const ssoProviders = sqliteTable("sso_providers", {
  id: text().primaryKey(),
  name: text().notNull(),
  issuer: text().notNull(),
  clientId: text("client_id").notNull(),
  /** Sealed. */
  clientSecret: text("client_secret"),
  scopes: text().notNull(),
  enabled: integer({ mode: "boolean" }).notNull(),
  createAccounts: integer("create_accounts", { mode: "boolean" }).notNull(),
  defaultRole: text("default_role").$type<Role>().notNull(),
  emailDomains: text("email_domains", { mode: "json" })
    .$type<string[]>()
    .notNull(),
  groupsClaim: text("groups_claim").notNull(),
  roleGroups: text("role_groups", { mode: "json" })
    .$type<SsoProviderInput["roleGroups"]>()
    .notNull(),
  createdAt: text("created_at").notNull(),
});
export type SsoProviderRow = typeof ssoProviders.$inferSelect;

export const ssoAccounts = sqliteTable("sso_accounts", {
  providerId: text("provider_id").notNull(),
  subject: text().notNull(),
  userId: text("user_id").notNull(),
  name: text().notNull(),
  linkedAt: text("linked_at").notNull(),
  lastSignInAt: text("last_sign_in_at"),
});
