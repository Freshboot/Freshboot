import http from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { onTestFinished } from "vitest";

/** Who signs in at the provider next, and what it says about them. */
export interface Someone {
  sub: string;
  [claim: string]: unknown;
}

const SECRET = "client secret of the test";

/** A small OpenID Connect provider that a test can make lie. */
export async function testProvider() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...(await exportJWK(publicKey)), kid: "one", alg: "RS256" };
  const codes = new Map<
    string,
    { person: Someone; nonce: string; challenge: string; redirect: string }
  >();
  const state = {
    person: { sub: "1" } as Someone,
    /** Claims that only userinfo has. */
    extra: {} as Record<string, unknown>,
    /** Added to the time in tokens. */
    clock: 0,
    /** Put into the ID token instead of what is right. */
    wrong: {} as Record<string, unknown>,
    issuer: "",
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", base);
      const json = (value: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      let body = "";
      for await (const part of req) body += part;
      const form = new URLSearchParams(body);
      switch (url.pathname) {
        case "/.well-known/openid-configuration":
          return json({
            issuer: state.issuer || base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            userinfo_endpoint: `${base}/userinfo`,
            jwks_uri: `${base}/keys`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          });
        case "/keys":
          return json({ keys: [key] });
        case "/authorize": {
          const redirect = url.searchParams.get("redirect_uri") ?? "";
          if (!redirect.endsWith("/callback")) return json({}, 400);
          const code = randomUUID();
          codes.set(code, {
            person: state.person,
            nonce: url.searchParams.get("nonce") ?? "",
            challenge: url.searchParams.get("code_challenge") ?? "",
            redirect,
          });
          const back = new URL(redirect);
          back.searchParams.set("code", code);
          back.searchParams.set("state", url.searchParams.get("state") ?? "");
          res.writeHead(302, { Location: back.href });
          return res.end();
        }
        case "/token": {
          if (form.get("client_secret") !== SECRET) {
            return json({ error: "invalid_client" }, 401);
          }
          const code = form.get("code") ?? "";
          const kept = codes.get(code);
          codes.delete(code);
          const proof = createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url");
          if (
            kept?.challenge !== proof ||
            kept.redirect !== form.get("redirect_uri")
          ) {
            return json({ error: "invalid_grant" }, 400);
          }
          const now = Math.floor(Date.now() / 1000) + state.clock;
          const token = await new SignJWT({
            iss: base,
            aud: "freshboot",
            ...kept.person,
            nonce: kept.nonce,
            ...state.wrong,
          })
            .setProtectedHeader({ alg: "RS256", kid: "one" })
            .setIssuedAt(now)
            .setExpirationTime(now + 60)
            .sign(privateKey);
          return json({
            access_token: kept.person.sub,
            token_type: "Bearer",
            id_token: token,
          });
        }
        case "/userinfo":
          return json({
            sub: req.headers.authorization?.split(" ")[1],
            ...state.extra,
          });
        default:
          return json({}, 404);
      }
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  const settings = {
    name: "Test login",
    issuer: base,
    clientId: "freshboot",
    clientSecret: SECRET,
  };
  return { base, state, settings };
}

/** Goes to the provider and gives the address it sends the browser back to. */
export async function visit(address: string): Promise<URL> {
  const answer = await fetch(address, { redirect: "manual" });
  return new URL(answer.headers.get("Location") ?? "");
}
