/**
 * What to paste into each AI agent so it can use this server over MCP, in the
 * format its own docs give.
 */

export const agentClients = [
  "claude",
  "codex",
  "cursor",
  "vscode",
  "other",
] as const;
export type AgentClient = (typeof agentClients)[number];

/** Over the network with a key, or through `freshboot mcp` on that computer. */
export const agentWays = ["web", "tool"] as const;
export type AgentWay = (typeof agentWays)[number];

export interface AgentSetup {
  /** A command to run, or else the text of a config file. */
  run: boolean;
  text: string;
  /** The config file the text goes in, when the client has a fixed one. */
  file?: string;
}

const FILES: Partial<Record<AgentClient, string>> = {
  codex: "~/.codex/config.toml",
  cursor: "~/.cursor/mcp.json",
  vscode: "~/.copilot/mcp-config.json",
};

export function agentSetup(
  client: AgentClient,
  way: AgentWay,
  origin: string,
  key: string,
): AgentSetup {
  const url = `${origin}/mcp`;
  const authorization = `Bearer ${key}`;
  if (client === "claude") {
    return {
      run: true,
      text:
        way === "web"
          ? `claude mcp add --scope user --transport http freshboot ${url} --header "Authorization: ${authorization}"`
          : "claude mcp add --scope user freshboot -- freshboot mcp",
    };
  }
  if (client === "codex") {
    const lines =
      way === "web"
        ? [
            `url = "${url}"`,
            `http_headers = { "Authorization" = "${authorization}" }`,
          ]
        : [`command = "freshboot"`, `args = ["mcp"]`];
    return {
      run: false,
      file: FILES.codex,
      text: ["[mcp_servers.freshboot]", ...lines].join("\n"),
    };
  }
  const server = {
    // Cursor tells a web server by its url alone.
    ...(!(client === "cursor" && way === "web") && {
      type: way === "web" ? "http" : "stdio",
    }),
    ...(way === "web"
      ? { url, headers: { Authorization: authorization } }
      : { command: "freshboot", args: ["mcp"] }),
    ...(client === "vscode" && { tools: ["*"] }),
  };
  return {
    run: false,
    file: FILES[client],
    text: JSON.stringify({ mcpServers: { freshboot: server } }, null, 2),
  };
}
