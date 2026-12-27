import type { RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import type { Gate } from "../auth/gate.ts";
import { networkOf } from "./addresses.ts";
import { Problem } from "./errors.ts";

function perMinute(
  gate: Gate,
  limit: number,
  skip: (method: string) => boolean = () => false,
): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => networkOf(gate.client(req).address),
    skip: ({ method }) => skip(method),
    handler: (_req, _res, next) =>
      next(
        new Problem("too_many_requests", "Too many requests. Wait a minute"),
      ),
  });
}

/** Only stops a script that runs wild. People behind one proxy share it. */
export const looseLimit = (gate: Gate) => perMinute(gate, 3000);

/** For sign in, links and hosts, where somebody could guess or fill the memory. */
export const strictLimit = (gate: Gate) =>
  perMinute(gate, 60, (method) => method === "GET");

/** For what starts machines or fills the disk. */
export const heavyLimit = (gate: Gate) => perMinute(gate, 120);
