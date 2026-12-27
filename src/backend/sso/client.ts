/** Everything that talks to a provider. */
import * as oidc from "openid-client";
import type { SsoProviderInput, SsoTest } from "../../types/sso.ts";
import { safeRequest, type FetchRules } from "../http/safe-fetch.ts";

const TIMEOUT_MS = 10_000;
const MAX_ANSWER = 1024 * 1024;
/** How far the clocks may be apart. */
const CLOCK_SECONDS = 30;

/**
 * An admin types the address of a provider, and those often have a private
 * one. What is never fetched, like the metadata of a cloud, stays shut.
 */
const rules: FetchRules = {
  allow: [
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "::1/128",
    "fc00::/7",
  ],
  own: [],
};

const send: oidc.CustomFetch = async (address, { method, headers, body }) => {
  const answer = await safeRequest(
    new URL(address),
    {
      method,
      headers: { "Accept-Encoding": "identity", ...headers },
      ...(body != null && { body: String(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
    rules,
  );
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of answer as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_ANSWER) throw new Error("The answer is too large");
    parts.push(part);
  }
  const status = answer.statusCode ?? 502;
  const sent = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value !== undefined) sent.set(name, [value].flat().join(", "));
  }
  const empty = size === 0 || status === 204 || status === 304;
  return new Response(empty ? null : Buffer.concat(parts), {
    status,
    headers: sent,
  });
};

export type Client = Pick<SsoProviderInput, "issuer" | "clientId"> & {
  secret: string | null;
};

/** Reads what the provider says about itself. */
export async function connect({
  issuer,
  clientId,
  secret,
}: Client): Promise<oidc.Configuration> {
  const auth: oidc.ClientAuth = (server, client, body, headers) => {
    const known = server.token_endpoint_auth_methods_supported;
    const way =
      secret === null
        ? oidc.None()
        : known?.includes("client_secret_post")
          ? oidc.ClientSecretPost(secret)
          : oidc.ClientSecretBasic(secret);
    return way(server, client, body, headers);
  };
  const url = new URL(issuer);
  const config = await oidc.discovery(
    url,
    clientId,
    { [oidc.clockTolerance]: CLOCK_SECONDS },
    auth,
    {
      [oidc.customFetch]: send,
      timeout: TIMEOUT_MS / 1000,
      execute: [
        oidc.enableNonRepudiationChecks,
        // Only when the admin typed http, and the page warns about it.
        ...(url.protocol === "http:" ? [oidc.allowInsecureRequests] : []),
      ],
    },
  );
  return config;
}

interface Asked {
  redirect: string;
  scopes: string;
  state: string;
  nonce: string;
  verifier: string;
}

/** Where the browser goes to sign in. */
export async function addressToSignIn(
  config: oidc.Configuration,
  { redirect, scopes, state, nonce, verifier }: Asked,
): Promise<URL> {
  // Without openid it would be no sign in at all.
  const wanted = new Set(["openid", ...scopes.split(/\s+/).filter(Boolean)]);
  return oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirect,
    scope: [...wanted].join(" "),
    state,
    nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
}

/** Trades the code for what the provider knows about the person. */
export async function claimsFor(
  config: oidc.Configuration,
  came: URL,
  { state, nonce, verifier }: Pick<Asked, "state" | "nonce" | "verifier">,
): Promise<{ subject: string; claims: Record<string, unknown>[] }> {
  const tokens = await oidc.authorizationCodeGrant(config, came, {
    expectedState: state,
    expectedNonce: nonce,
    pkceCodeVerifier: verifier,
    idTokenExpected: true,
  });
  const token = tokens.claims();
  if (!token) throw new Error("The provider sent no ID token");
  const claims: Record<string, unknown>[] = [token];
  if (config.serverMetadata().userinfo_endpoint !== undefined) {
    claims.push(
      await oidc.fetchUserInfo(config, tokens.access_token, token.sub),
    );
  }
  return { subject: token.sub, claims };
}

/** The first text in a chain of errors that says something. */
export function describe(error: unknown): string {
  const words: string[] = [];
  let at: unknown = error;
  while (at instanceof Error && words.length < 3) {
    const { error: code, error_description: more } = at as {
      error?: unknown;
      error_description?: unknown;
    };
    for (const text of [at.message, code, more]) {
      if (typeof text === "string" && text && !words.includes(text)) {
        words.push(text);
      }
    }
    at = at.cause;
  }
  return words.join(" | ").slice(0, 500) || "Unknown error";
}

/** The clocks are too far apart, or null when it is something else. */
export const isAboutTime = (error: unknown): boolean =>
  (error as { code?: unknown }).code === "OAUTH_JWT_TIMESTAMP_CHECK_FAILED" ||
  (error instanceof Error &&
    error.cause !== undefined &&
    isAboutTime(error.cause));

const oauthCode = (error: unknown) => (error as { error?: unknown }).error;

/** Tries all that can be tried without a person who signs in. */
export async function testClient(
  client: Client,
  { redirect, scopes }: Pick<Asked, "redirect" | "scopes">,
): Promise<SsoTest> {
  const checks: SsoTest["checks"] = [];
  const say = (
    check: SsoTest["checks"][number]["check"],
    result: SsoTest["checks"][number]["result"],
    message: string,
  ) => checks.push({ check, result, message });

  let config: oidc.Configuration;
  try {
    config = await connect(client);
  } catch (error) {
    say("address", "failed", await whyNoProvider(client.issuer, error));
    return { checks };
  }
  const server = config.serverMetadata();
  say("address", "ok", `${server.issuer} answers`);

  let date: string | null;
  try {
    const answer = await ask(server.jwks_uri ?? "");
    date = answer.headers.get("Date");
    const { keys } = (await answer.json()) as { keys?: unknown };
    if (!Array.isArray(keys) || keys.length === 0) throw new Error("no keys");
    say("keys", "ok", "The keys that sign its tokens are there");
  } catch (error) {
    say("keys", "failed", `Its keys can't be read: ${describe(error)}`);
    return { checks };
  }
  const off = date ? Math.round((Date.parse(date) - Date.now()) / 1000) : NaN;
  if (Number.isNaN(off)) say("clock", "unknown", "It does not say its time");
  else if (Math.abs(off) > CLOCK_SECONDS) {
    say(
      "clock",
      "failed",
      `Its clock and the one of this server are ${Math.abs(off)} seconds apart. Set both by a time server`,
    );
  } else say("clock", "ok", "Both clocks fit");

  const secrets = {
    state: oidc.randomState(),
    nonce: oidc.randomNonce(),
    verifier: oidc.randomPKCECodeVerifier(),
  };
  try {
    await oidc.genericGrantRequest(config, "authorization_code", {
      code: "a-code-that-can-not-be-right",
      redirect_uri: redirect,
      code_verifier: secrets.verifier,
    });
    say("client", "unknown", "It took a code that was made up");
  } catch (error) {
    const code = oauthCode(error);
    if (code === "invalid_grant") {
      say("client", "ok", "It knows the client id and the secret");
    } else if (code === "invalid_client" || code === "unauthorized_client") {
      say(
        "client",
        "failed",
        `The client id or the secret is wrong, or the client may not use the standard flow. It says: ${describe(error)}`,
      );
    } else say("client", "unknown", `It says: ${describe(error)}`);
  }

  const address = await addressToSignIn(config, {
    redirect,
    scopes,
    ...secrets,
  });
  try {
    const answer = await ask(address.href);
    const to = answer.headers.get("Location");
    const next = to === null ? null : new URL(to, address);
    const problem = next?.href.startsWith(redirect)
      ? next.searchParams.get("error")
      : null;
    if (answer.status >= 400) {
      say(
        "redirect",
        "failed",
        `It refuses the sign in with ${answer.status}. Most of the time the redirect address is not saved there exactly as it is shown here`,
      );
    } else if (problem !== null) {
      const more = next?.searchParams.get("error_description") ?? "";
      say(
        "redirect",
        "failed",
        `It refuses the sign in: ${problem} ${more}`.trim().slice(0, 500),
      );
    } else {
      say(
        "redirect",
        "unknown",
        "It shows its sign in page. Sign in once to be sure that it comes back",
      );
    }
  } catch (error) {
    say("redirect", "failed", describe(error));
  }
  return { checks };
}

const ask = (address: string) =>
  send(address, {
    method: "GET",
    headers: { accept: "*/*" },
    body: undefined,
    redirect: "manual",
  });

/** Usual mistakes with the address, in words that help. */
async function whyNoProvider(issuer: string, error: unknown): Promise<string> {
  const well = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  try {
    const answer = await ask(well);
    if (answer.status !== 200) {
      return `There is no provider at this address: ${well} answers with ${answer.status}`;
    }
    const { issuer: own } = (await answer.json()) as { issuer?: unknown };
    if (typeof own === "string" && own !== issuer) {
      return `The provider calls itself ${own.slice(0, 300)}. Use exactly that as the address`;
    }
  } catch (second) {
    return describe(second);
  }
  return describe(error);
}
