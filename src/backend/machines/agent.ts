import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Set while an AI agent acts for a person through MCP, so the timeline can say
 * so for whatever it does.
 */
export const actingAgent = new AsyncLocalStorage<{
  userId: string;
  /** The name of its API key. */
  name: string;
  /** The machines whose timeline got an entry that names it. */
  noted: Set<string>;
}>();
