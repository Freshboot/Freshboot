import { describe, expect, it } from "vitest";
import {
  agentClients,
  agentSetup,
  agentWays,
} from "../../settings/agent-setup.ts";

const origin = "https://freshboot.example.com";

describe("agent setup", () => {
  it("gives each client its own format", () => {
    expect(agentSetup("claude", "web", origin, "KEY")).toEqual({
      run: true,
      text: `claude mcp add --scope user --transport http freshboot ${origin}/mcp --header "Authorization: Bearer KEY"`,
    });
    expect(agentSetup("codex", "web", origin, "KEY").text).toBe(
      `[mcp_servers.freshboot]\nurl = "${origin}/mcp"\nhttp_headers = { "Authorization" = "Bearer KEY" }`,
    );
    const parsed = (client: "cursor" | "vscode" | "other") =>
      JSON.parse(agentSetup(client, "web", origin, "KEY").text).mcpServers
        .freshboot;
    const server = {
      url: `${origin}/mcp`,
      headers: { Authorization: "Bearer KEY" },
    };
    expect(parsed("cursor")).toEqual(server);
    expect(parsed("vscode")).toEqual({
      type: "http",
      ...server,
      tools: ["*"],
    });
    expect(parsed("other")).toEqual({ type: "http", ...server });
  });

  it("needs no key or address through the freshboot tool", () => {
    for (const client of agentClients) {
      const { text } = agentSetup(client, "tool", origin, "KEY");
      expect(text).not.toContain("KEY");
      expect(text).not.toContain(origin);
      expect(text).toContain("mcp");
    }
    for (const way of agentWays) {
      expect(agentSetup("other", way, origin, "KEY").run).toBe(false);
    }
  });
});
