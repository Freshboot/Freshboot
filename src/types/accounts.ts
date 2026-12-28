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
  /** When one of its browsers was here last. */
  lastSeenAt: Time.nullable(),
  /** It has a password. Without one only single sign on works. */
  password: z.boolean(),
  /** Signing in needs a code too. */
  secondStep: z.boolean(),
});
export type User = z.infer<typeof User>;

/** What the role may do, so nobody picks what is refused later. */
export const Limits = z.object({
  /** Machines at once. */
  perPerson: z.int(),
  /** The longest a machine can be open. */
  maxMinutes: z.int(),
  /** Null means every size. */
  maxMemoryMb: z.int().nullable(),
  windows: z.boolean(),
  /** Adding apps from links. */
  links: z.boolean(),
  /** Sharing with people who have no account. */
  shareOutside: z.boolean(),
});
export type Limits = z.infer<typeof Limits>;

export const Me = z.object({
  user: User,
  /** What this request may do. An API key can have less than its owner. */
  role: Role,
  /** "dev" is the account everyone has in development mode. */
  via: z.enum(["session", "key", "dev"]),
  limits: Limits,
});
export type Me = z.infer<typeof Me>;

export const AuthState = z.object({
  /** There is no account yet, the first one becomes admin. */
  setup: z.boolean(),
  /** Null when signed out. */
  me: Me.nullable(),
  /**
   * This browser showed a password or came back from single sign on, and still
   * needs a code, or has to set up codes first.
   */
  waiting: z.enum(["code", "set_up"]).nullable(),
  /** People can sign in with a password. */
  passwords: z.boolean(),
  /** Ways to sign in at another server. */
  sso: z.array(z.object({ id: Id, name: z.string() })),
});
export type AuthState = z.infer<typeof AuthState>;

export const SignIn = z.object({
  username: z.string().min(1).max(100),
  password: Password,
});

/** With the last two nobody is signed in yet. */
export const SignInResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("signed_in"), user: User }),
  /** Send a code to /auth/second-step. */
  z.object({ status: z.literal("code_needed") }),
  /** An admin wants codes for this role. Begin with /auth/second-step/begin. */
  z.object({ status: z.literal("set_up_needed") }),
]);
export type SignInResult = z.infer<typeof SignInResult>;

/** From the app on the phone, or one of the backup codes. */
const SecondStepCode = z.string().trim().min(6).max(20);
export const SecondStep = z.object({ code: SecondStepCode });

/** What an authenticator app needs. Nothing is on until a code came back. */
export const NewSecondStep = z.object({
  secret: z.string(),
  /** The same as an address for a QR code. */
  address: z.string(),
  /** Send it back with the first code. */
  ticket: z.string(),
});
export type NewSecondStep = z.infer<typeof NewSecondStep>;
export const FirstCode = z.object({
  ticket: z.string().max(1000),
  code: SecondStepCode,
});
/** They work once each and are only in this answer. */
export const BackupCodes = z.object({ codes: z.array(z.string()) });
export const FirstCodeResult = BackupCodes.extend({ user: User });
export const MySecondStep = z.object({
  on: z.boolean(),
  /** The role needs it, so it can't be turned off. */
  needed: z.boolean(),
  backupCodesLeft: z.int(),
});

/** The password again, for changes a stolen session must not make. */
export const Confirm = z.object({ password: Password.optional() });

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

/** What somebody has that can stay when the account goes. */
export const UserThings = z.object({ apps: z.int(), tests: z.int() });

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

/** A tool, like the command line tool, asks to be signed in. */
export const NewToolLogin = z.object({
  /** The name of the computer it runs on. A person reads it to decide. */
  computer: z
    .string()
    .trim()
    .regex(/^[^\p{Cc}\p{Cf}]{1,64}$/u),
  /** The most its key may do. Missing means what the person may. */
  role: Role.optional(),
});
export type NewToolLogin = z.output<typeof NewToolLogin>;

export const ToolLoginStarted = z.object({
  /** Short, for the person to compare. */
  code: z.string(),
  /** Only the tool has it, to get the key. */
  secret: z.string(),
  expiresAt: Time,
  intervalSeconds: z.int(),
});
export type ToolLoginStarted = z.infer<typeof ToolLoginStarted>;

/** What a person is asked to approve. */
export const ToolLoginRequest = z.object({
  code: z.string(),
  computer: z.string(),
  /** What the key may do. */
  role: Role,
  /** Where the request came from. */
  address: z.string(),
  createdAt: Time,
  expiresAt: Time,
});
export type ToolLoginRequest = z.infer<typeof ToolLoginRequest>;

export const ToolLoginAnswer = z.object({
  approve: z.boolean(),
  /** How long the key counts. Null means until somebody deletes it. */
  days: z
    .union([z.literal(30), z.literal(90), z.literal(365)])
    .nullable()
    .default(90),
});
export type ToolLoginAnswer = z.infer<typeof ToolLoginAnswer>;

export const ToolKey = z.object({
  state: z.enum(["waiting", "approved", "denied"]),
  /** The API key, only when approved. */
  key: z.string().nullable(),
});
export type ToolKey = z.infer<typeof ToolKey>;

export const CreatedApiKey = z.object({
  key: ApiKey,
  /** The key itself. It is shown only in this answer. */
  secret: z.string(),
});
