import { person } from "./machines.ts";
import type { TestServer } from "./server.ts";

/** What comes after the # of a link. */
export const tokenOf = (link: string) => link.split("#")[1] ?? "";

/** A new browser that opens a link, signed in when it gets headers. */
export async function openLink(
  server: TestServer,
  link: string,
  {
    password,
    headers = {},
  }: { password?: string; headers?: Record<string, string> } = {},
) {
  const answer = await server.ask("POST /share-sessions", {
    headers,
    body: { token: tokenOf(link), ...(password !== undefined && { password }) },
  });
  if (answer.status !== 200) {
    throw new Error(`the link did not open: ${JSON.stringify(answer.body)}`);
  }
  const share: string = answer.body.id;
  const cookies = [headers.Cookie, answer.cookie].filter(Boolean).join("; ");
  const guest = person(server, { ...headers, Cookie: cookies });
  return {
    ...guest,
    share,
    /** The routes of this link. */
    of: (route: string, body?: unknown) =>
      guest.ask(route.replace(" ", ` /shared/${share}`), body),
  };
}
