/** Shapes of accounts, sign in, API keys and invites. */
import { z } from "zod";
import { Id, Time } from "./common.ts";

/** Each role can do what the ones before it can. */
export const roles = ["viewer", "member", "admin"] as const;
export const Role = z.enum(roles);
export type Role = z.infer<typeof Role>;

export const Username = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/,
    "Use 2 to 32 letters, digits, dots, dashes or underscores",
  );
const Email = z.email().max(254);

export const MIN_PASSWORD = 10;
/** A new password. The server checks more than the length. */
const NewPassword = z.string().min(MIN_PASSWORD).max(256);
/** One that is checked against the stored one. */
const Password = z.string().min(1).max(256);
const LinkToken = z.string().min(1).max(100);

export const User = z.object({
  id: Id,
  username: z.string(),
  email: z.string().nullable(),
  role: Role,
  /** A disabled account can't sign in and its API keys don't work. */
  disabled: z.boolean(),
  createdAt: Time,
  lastSignInAt: Time.nullable(),
});
export type User = z.infer<typeof User>;

export const Me = z.object({
  user: User,
  /** What this request may do. An API key can have less than its owner. */
  role: Role,
  /** "dev" is the account everyone has in development mode. */
  via: z.enum(["session", "key", "dev"]),
});
export type Me = z.infer<typeof Me>;

export const AuthState = z.object({
  /** There is no account yet, the first one becomes admin. */
  setup: z.boolean(),
  /** Null when signed out. */
  me: Me.nullable(),
});

export const SignIn = z.object({
  username: z.string().min(1).max(100),
  password: Password,
});

/** More kinds can follow, like one that asks for a second step. */
export const SignInResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("signed_in"), user: User }),
]);

export const NewAccount = z.object({
  username: Username,
  email: Email.nullable().default(null),
  password: NewPassword,
});
export type NewAccount = z.output<typeof NewAccount>;

export const NewUser = NewAccount.extend({ role: Role });

export const UserChange = z.strictObject({
  username: Username.optional(),
  email: Email.nullable().optional(),
  role: Role.optional(),
  disabled: z.boolean().optional(),
});
export type UserChange = z.output<typeof UserChange>;

export const MyChange = UserChange.pick({ email: true });

export const PasswordChange = z.object({
  current: Password,
  password: NewPassword,
});

export const LinkCheck = z.object({ token: LinkToken });
/** What a one time link is for, so the page can say it before it is used. */
export const LinkInfo = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("invite"), role: Role, expiresAt: Time }),
  z.object({
    kind: z.literal("reset"),
    username: z.string(),
    expiresAt: Time,
  }),
]);
export type LinkInfo = z.infer<typeof LinkInfo>;

export const AcceptInvite = NewAccount.extend({ token: LinkToken });
export const ResetPassword = z.object({
  token: LinkToken,
  password: NewPassword,
});

/** A link that works once. It is shown only in this answer. */
export const OneTimeLink = z.object({
  /** The whole address when the server knows its own, else only the path. */
  link: z.string(),
  expiresAt: Time,
});

export const Invite = z.object({
  id: Id,
  role: Role,
  createdBy: z.string().nullable(),
  createdAt: Time,
  expiresAt: Time,
});
export type Invite = z.infer<typeof Invite>;

export const NewInvite = z.object({
  role: Role,
  expiresInDays: z.int().min(1).max(30).default(7),
});
export const CreatedInvite = OneTimeLink.extend({ invite: Invite });

export const Session = z.object({
  id: Id,
  createdAt: Time,
  lastSeenAt: Time,
  /** When it ends even if it is used until then. */
  endsAt: Time,
  address: z.string(),
  userAgent: z.string(),
  /** The one this request came with. */
  current: z.boolean(),
});
export type Session = z.infer<typeof Session>;

export const ApiKey = z.object({
  id: Id,
  userId: Id,
  name: z.string(),
  role: Role,
  /** Empty means from everywhere. */
  addresses: z.array(z.string()),
  createdAt: Time,
  expiresAt: Time.nullable(),
  lastUsedAt: Time.nullable(),
});
export type ApiKey = z.infer<typeof ApiKey>;

export const NewApiKey = z.object({
  name: z.string().trim().min(1).max(100),
  role: Role,
  expiresAt: Time.nullable().default(null),
  /** Single addresses or ranges like 10.0.0.0/8. */
  addresses: z.array(z.string().max(100)).max(50).default([]),
});
export type NewApiKey = z.output<typeof NewApiKey>;

export const CreatedApiKey = z.object({
  key: ApiKey,
  /** The key itself. It is shown only in this answer. */
  secret: z.string(),
});
