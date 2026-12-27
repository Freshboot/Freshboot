import { z } from "zod";
import {
  HostJoin,
  NewHostJoin,
  NewHostJoinResult,
  PageQuery,
  pageOf,
} from "../../../types/api.ts";
import { Id, Time } from "../../../types/common.ts";
import { Problem } from "../../http/errors.ts";
import { pageOfList } from "../../http/paging.ts";
import { defineRoute, type Route } from "../../http/route.ts";
import type { Services } from "../../services.ts";
import { isLoopback, joinCommand, lookAtCertificate } from "../join-command.ts";

const Secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const target = ({ id, name }: { id: string; name: string }) => ({
  type: "host",
  id,
  name,
});

export function joinRoutes(services: Services): Route[] {
  const { audit, config, hostSessions, joins, settings } = services;
  return [
    defineRoute({
      method: "GET",
      path: "/api/v1/host-joins",
      tag: "Hosts",
      summary: "Hosts that may join and did not yet",
      query: PageQuery,
      response: pageOf(HostJoin),
      handle: ({ query }) => pageOfList(joins.list(), query),
    }),
    defineRoute({
      method: "POST",
      path: "/api/v1/host-joins",
      tag: "Hosts",
      summary: "Makes a command that adds a host",
      description:
        "Run it on the other server within an hour. It works once. The host is in the list of hosts, with the id of this answer, as soon as it joined.",
      body: NewHostJoin,
      response: NewHostJoinResult,
      handle: async ({ body, caller, client }) => {
        const own = `${client.https ? "https" : "http"}://${client.host}`;
        const asked = body.server ?? settings.get("server.publicUrl") ?? own;
        const checked = NewHostJoin.shape.server.safeParse(asked);
        if (!checked.success || !URL.canParse(asked)) {
          throw new Problem(
            "bad_request",
            "Say in server where the host reaches this server, like https://freshboot.example.com",
          );
        }
        const server = new URL(asked).origin;
        const plain = server.startsWith("http:") && !isLoopback(server);
        if (plain && !body.allowHttp) {
          throw new Problem(
            "bad_request",
            "Over plain HTTP others on the way can read everything and take over the host. Use HTTPS, or set allowHttp if the way is private",
          );
        }
        const certificate = await lookAtCertificate(server);
        const join = joins.create(body.name, server);
        audit.write(
          { caller, client },
          {
            action: "host.join_created",
            target: target(join),
            details: { server, certificate: certificate.certificate },
          },
        );
        return {
          ...join,
          ...certificate,
          ...joinCommand(
            config.image,
            server,
            join.code,
            certificate.fingerprint,
          ),
        };
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/api/v1/host-joins/:id",
      tag: "Hosts",
      summary: "Makes a join code useless",
      params: z.object({ id: Id }),
      handle: ({ params, caller, client }) => {
        const join = joins.cancel(params.id);
        audit.write(
          { caller, client },
          { action: "host.join_deleted", target: target(join) },
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/host/v1/join",
      tag: "For hosts",
      summary: "A new host shows its join code and its public key",
      body: z.object({ code: Secret, publicKey: Secret }),
      response: z.object({ host: Id }),
      handle: ({ body: { code, publicKey }, caller, client }) => {
        const write = (
          about: { id: string; name: string },
          ok: boolean,
          details = {},
        ) =>
          audit.write(
            { caller, client },
            { action: "host.joined", target: target(about), ok, details },
          );
        try {
          const { host, isNew } = joins.use(code, publicKey, client.address);
          if (isNew) write(host, true);
          return { host: host.id };
        } catch (error) {
          const known = joins.hostOf(code);
          if (known && error instanceof Problem) {
            write(known, false, { reason: error.message });
          }
          throw error;
        }
      },
    }),
    defineRoute({
      method: "POST",
      path: "/host/v1/challenge",
      tag: "For hosts",
      summary: "Something new for a host to sign",
      body: z.object({ host: Id }),
      response: z.object({ challenge: z.string() }),
      handle: ({ body }) => ({ challenge: hostSessions.challenge(body.host) }),
    }),
    defineRoute({
      method: "POST",
      path: "/host/v1/session",
      tag: "For hosts",
      summary: "Gives a host its token for the next hour",
      description:
        'The signature is Ed25519 over the lines "freshboot host v1", the id of the host and the challenge, in base64url.',
      body: z.object({
        host: Id,
        challenge: Secret,
        signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
      }),
      response: z.object({ token: z.string(), expiresAt: Time }),
      handle: ({ body: { host, challenge, signature } }) =>
        hostSessions.start(host, challenge, signature),
    }),
  ];
}
