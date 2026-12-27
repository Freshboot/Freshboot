/** What an admin can ask of one system on one host. */
import { send } from "@/lib/api";
import type { BuildSource } from "./windows-source";

export const systemPath = (system: string) => `/systems/${system}`;

const onHost = (host: string, system: string) =>
  `/hosts/${host}/systems/${system}`;

export const startBuild = (
  host: string,
  system: string,
  body: { accepted?: string[]; refresh?: boolean; source?: BuildSource },
) => send("POST", `${onHost(host, system)}/build`, body);

export const cancelBuild = (host: string, system: string) =>
  send("POST", `${onHost(host, system)}/cancel`);

export const deleteSystem = (host: string, system: string) =>
  send("DELETE", onHost(host, system));

export const logPath = (host: string, system: string, from: number) =>
  `${onHost(host, system)}/log?from=${from}`;
