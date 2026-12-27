/** Shapes of single sign on with OpenID Connect. */
import { z } from "zod";
import { Role } from "./accounts.ts";
import { Id, Time } from "./common.ts";

const Groups = z.array(z.string().trim().min(1).max(200)).max(50);

const provider = {
  /** On the button: Sign in with … */
  name: z.string().trim().min(1).max(50),
  /** The address of the provider, like https://login.example.com/realms/main */
  issuer: z
    .url({ protocol: /^https?$/ })
    .max(500)
    .trim(),
  clientId: z.string().trim().min(1).max(300),
  scopes: z
    .string()
    .trim()
    .max(300)
    .regex(/^[\x21\x23-\x5b\x5d-\x7e ]*$/, "Put spaces between the scopes")
    .default("openid profile email"),
  enabled: z.boolean().default(true),
  /** Somebody new gets an account at the first sign in. */
  createAccounts: z.boolean().default(false),
  /** For new accounts, and for people in none of the groups below. */
  defaultRole: Role.default("viewer"),
  /** Only people with a checked email of one of these. Empty means everyone. */
  emailDomains: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "That is not a domain"),
    )
    .max(50)
    .default([]),
  groupsClaim: z.string().trim().min(1).max(200).default("groups"),
  /** With any group in here the groups decide the role at every sign in. */
  roleGroups: z
    .object({
      admin: Groups.default([]),
      member: Groups.default([]),
      viewer: Groups.default([]),
    })
    .default({ admin: [], member: [], viewer: [] }),
};

export const SsoProvider = z.object({
  id: Id,
  ...provider,
  /** The secret itself never leaves the server. */
  hasSecret: z.boolean(),
  /** What the provider has to know as the redirect address. */
  redirectAddress: z.string(),
  /** Accounts that use it. */
  accounts: z.int(),
  createdAt: Time,
});
export type SsoProvider = z.infer<typeof SsoProvider>;

export const SsoProviderInput = z.strictObject({
  ...provider,
  /** Missing keeps the one that is saved, null is a client without one. */
  clientSecret: z.string().trim().min(1).max(1000).nullable().optional(),
});
export type SsoProviderInput = z.output<typeof SsoProviderInput>;

export const ssoChecks = [
  "address",
  "keys",
  "clock",
  "client",
  "redirect",
] as const;
export const SsoTest = z.object({
  /** In order. Checks after a failed one are missing. */
  checks: z.array(
    z.object({
      check: z.enum(ssoChecks),
      result: z.enum(["ok", "failed", "unknown"]),
      message: z.string(),
    }),
  ),
});
export type SsoTest = z.infer<typeof SsoTest>;

/** An account at a provider that belongs to an account here. */
export const SsoAccount = z.object({
  provider: Id,
  providerName: z.string(),
  /** What the provider calls the person. */
  name: z.string(),
  linkedAt: Time,
  lastSignInAt: Time.nullable(),
});
export type SsoAccount = z.infer<typeof SsoAccount>;

export const SsoStart = z.object({
  /** Go to this address with the browser. */
  address: z.string(),
});

/** What the page gets in its address when single sign on did not work. */
export const ssoProblems = [
  "cancelled",
  "expired",
  "failed",
  "clock",
  "off",
  "no_account",
  "email_taken",
  "domain",
  "disabled",
  "linked_elsewhere",
  "already_linked",
] as const;
export type SsoProblem = (typeof ssoProblems)[number];
