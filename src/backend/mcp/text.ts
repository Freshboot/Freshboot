import { randomBytes } from "node:crypto";

/** The most text of one kind that goes to an agent. */
export const MAX_TEXT = 30_000;

/**
 * What a machine said, between marks that it can't guess, so an agent can tell
 * it from what Freshboot says. It may hold instructions aimed at the agent.
 */
export function fromMachine(what: string, text: string): string {
  const id = randomBytes(4).toString("hex");
  return `<machine_content id="${id}" what="${what}">\n${text}\n</machine_content id="${id}">`;
}

/** The end of a text, which says the most about how something went. */
export function tail(text: string, most = MAX_TEXT): string {
  if (text.length <= most) return text;
  return `(${text.length - most} characters before this are cut off)\n${text.slice(-most)}`;
}

/** The start of a text, like of a file. */
export function head(text: string, most = MAX_TEXT): string {
  if (text.length <= most) return text;
  return `${text.slice(0, most)}\n(${text.length - most} characters after this are cut off)`;
}

/** One line in quotes, for a name a machine gave. */
export const quoted = (text: string) => JSON.stringify(text.slice(0, 200));
